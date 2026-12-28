import { type ChildProcess, fork } from "node:child_process";
import { SandboxRuntimeError } from "../operation-types.js";

/**
 * The longest a private supervisor may take to end after its `stop` before it is killed. Its
 * `stop` kills the owned process groups at once; only the sandbox runtime's teardown follows.
 */
export const WORKER_STOP_GRACE_MS = 5000;

export function workerMessage(
  child: ChildProcess,
  event: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // a worker that already exited never answers, and its `exit` will not fire again
    if (child.exitCode !== null || child.signalCode !== null) {
      reject(new SandboxRuntimeError("Immutable worker exited before private IPC readiness"));
      return;
    }
    const cleanup = () => {
      child.off("message", receive);
      child.off("exit", exit);
      child.off("error", error);
    };
    const receive = (m: unknown) => {
      const value = m as Record<string, unknown>;
      if (value.event === "error") {
        cleanup();
        reject(new SandboxRuntimeError(String(value.message)));
      } else if (value.event === event) {
        cleanup();
        resolve(value);
      }
    };
    const exit = () => {
      cleanup();
      reject(new SandboxRuntimeError("Immutable worker exited before private IPC readiness"));
    };
    const error = (e: Error) => {
      cleanup();
      reject(e);
    };
    child.on("message", receive);
    child.once("exit", exit);
    child.once("error", error);
  });
}

export const workerAlive = (child: ChildProcess) =>
  child.connected && child.exitCode === null && child.signalCode === null;

const workerEnv = () => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
});

export function forkWorker(source: string, cwd: string | undefined): ChildProcess {
  return fork(source, [], {
    ...(cwd ? { cwd } : {}),
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: workerEnv(),
  });
}

/** What a spare worker must match to serve a command: its source, runtime and directory. */
export const spareKey = (source: string, runtime: string, cwd: string | undefined) =>
  JSON.stringify([source, runtime, cwd ?? null]);

/**
 * Sends a private supervisor its `stop` and waits for it to exit; one still alive after `graceMs`
 * is killed. The sandbox runtime's teardown can wait forever: its proxy server's close waits for a
 * tunnelled connection whose remote never closes its half (a long poll behind a killed client).
 * A background task's operation, and with it the machine's answer to its stop, ends only once its
 * supervisor exited, so an unbounded wait here left a stopped task running in every view.
 *
 * `ownedGroup` is the command's process group (its detached leader's pid, as the supervisor
 * reported it at launch). The supervisor's own `stop` kills it first; when the supervisor is
 * killed late it may not have got that far (its owned-group walk still running, or refused), so
 * the group is killed here too: nothing it owned outlives it unsupervised.
 */
export async function stopWorker(
  worker: ChildProcess,
  onDiagnostic?: (text: string) => void,
  graceMs = WORKER_STOP_GRACE_MS,
  ownedGroup?: number,
): Promise<void> {
  const exited = () => worker.exitCode !== null || worker.signalCode !== null;
  // the worker may exit between the check and the send: never wait for an exit already seen
  const ended = new Promise<void>((r) => {
    if (exited()) r();
    else worker.once("exit", () => r());
  });
  if (worker.connected) worker.send({ type: "stop" }, () => {});
  let timer: NodeJS.Timeout | undefined;
  const late = await Promise.race([
    ended.then(() => false),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(true), graceMs);
    }),
  ]);
  clearTimeout(timer);
  if (!late) return;
  let group = "";
  if (ownedGroup !== undefined && Number.isSafeInteger(ownedGroup) && ownedGroup > 1) {
    try {
      process.kill(-ownedGroup, "SIGKILL");
      group = "; its command's process group was killed too";
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") group = `; killing its command's process group failed (${code})`;
    }
  }
  onDiagnostic?.(
    `The operation's supervisor did not end within ${Math.ceil(graceMs / 1000)} s of its stop; killed${group}`,
  );
  if (!exited()) worker.kill("SIGKILL");
  await ended;
}
