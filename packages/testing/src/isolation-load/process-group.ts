import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerArgv, runnerEnv } from "../dual-replica.js";
import type {
  Argument,
  ChildMessage,
  Method,
  RemoteError,
  Result,
  StartResult,
  WorkerStart,
} from "./process-protocol.js";

const ENTRY = fileURLToPath(
  new URL(`./process-entry${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
const START_MS = 120_000;
const REQUEST_MS = 65_000;
const STOP_MS = 15_000;

// Correlate the reply with the parent-owned worker and pending request. The
// harness CLI prints error.stack, so include the context in the message itself.
export function replyError(role: WorkerStart["role"], method: Method, error: RemoteError): Error {
  const context = [`role=${role}`, `method=${method}`];
  if (error.code === "refused" || (error.channelClose && error.code))
    context.push(`code=${error.code}`);
  if (error.channelClose) context.push(`channelClose=${error.channelClose}`);
  return Object.assign(new Error(`${error.message} [${context.join(" ")}]`), {
    name: error.name,
    ...(error.code && { code: error.code }),
    ...(error.channelClose && { channelClose: error.channelClose }),
    role,
    method,
  });
}

interface Pending {
  method: Method;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export interface LoadWorker<T extends WorkerStart = WorkerStart> {
  pid: number;
  ready: StartResult<T>;
  request<M extends Method>(method: M, argument: Argument<M>): Promise<Result<M>>;
  close(): Promise<void>;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => child.once("close", () => resolve()));
}

/** All Node workers are owned by a single run, and a dead worker cancels that run. */
/** A worker's environment: the replica role alone gets the run's CA, and nothing else does. */
export function workerEnv(
  role: WorkerStart["role"],
  env: NodeJS.ProcessEnv,
  replicaCaFile: string | undefined,
): NodeJS.ProcessEnv {
  const { NODE_EXTRA_CA_CERTS: _inherited, ...rest } = env;
  return role === "replica" && replicaCaFile !== undefined
    ? { ...rest, NODE_EXTRA_CA_CERTS: replicaCaFile }
    : rest;
}

export class LoadProcessGroup {
  /**
   * `replicaCaFile`: a scale run's CA, added to the replica processes' trust through
   * NODE_EXTRA_CA_CERTS (their Valkey is `rediss://` with it); no other worker gets it.
   */
  constructor(
    private readonly ownGroups = false,
    private readonly replicaCaFile?: string,
  ) {}
  private readonly abort = new AbortController();
  private readonly workers = new Set<() => Promise<void>>();
  private readonly pending = new Set<(error: Error) => void>();
  readonly signal: AbortSignal = this.abort.signal;
  readonly failed = new Promise<Error>((resolve) =>
    this.signal.addEventListener("abort", () => resolve(this.signal.reason as Error), {
      once: true,
    }),
  );

  cancel() {
    this.fail(new Error("Scale coordinator disconnected"));
  }

  private fail(error: Error) {
    if (this.signal.aborted) return;
    this.abort.abort(error);
    for (const reject of this.pending) reject(error);
    void this.close();
  }

  async start<T extends WorkerStart>(
    label: string,
    outDir: string,
    config: T,
  ): Promise<LoadWorker<T>> {
    this.signal.throwIfAborted();
    const directory = join(outDir, "logs");
    await mkdir(directory, { recursive: true });
    const logPath = join(directory, `${label}.log`);
    const log = openSync(logPath, "a");
    const detached = this.ownGroups && process.platform !== "win32";
    let child: ChildProcess;
    try {
      this.signal.throwIfAborted();
      child = spawn(process.execPath, runnerArgv(ENTRY, config.role === "replica"), {
        detached,
        env: workerEnv(config.role, runnerEnv(ENTRY), this.replicaCaFile),
        stdio: ["ignore", log, log, "ipc"],
      });
    } finally {
      closeSync(log);
    }

    let sequence = 0;
    let stopping = false;
    let closing: Promise<void> | undefined;
    const closed = exited(child);
    const requests = new Map<number, Pending>();
    const failure = (detail: string) =>
      new Error(`${label} (PID ${child.pid ?? "unavailable"}) ${detail}. See ${logPath}`);
    const rejectPending = (error: Error) => {
      for (const task of requests.values()) {
        clearTimeout(task.timer);
        task.reject(error);
      }
      requests.clear();
    };
    this.pending.add(rejectPending);

    const stop = () => {
      closing ??= (async () => {
        stopping = true;
        if (child.exitCode === null && child.signalCode === null) {
          if (child.connected) child.send({ id: 0, method: "stop" }, () => {});
          const deadline = setTimeout(() => {
            // Only a live child started as a session leader owns this PGID.
            if (child.exitCode !== null || child.signalCode !== null) return;
            if (detached && child.pid && child.pid > 1) {
              try {
                process.kill(-child.pid, "SIGKILL");
                return;
              } catch {
                /* Fall back to the owned child. */
              }
            }
            child.kill("SIGKILL");
          }, STOP_MS);
          try {
            await closed;
          } finally {
            clearTimeout(deadline);
          }
        }
        await closed;
        this.pending.delete(rejectPending);
        this.workers.delete(stop);
      })();
      return closing;
    };
    this.workers.add(stop);

    let ready: StartResult<T>;
    try {
      ready = await new Promise<StartResult<T>>((resolve, reject) => {
        const timeout = setTimeout(() => this.fail(failure("did not become ready")), START_MS);
        const onAbort = () => failStart(this.signal.reason as Error);
        const clearStart = () => {
          clearTimeout(timeout);
          this.signal.removeEventListener("abort", onAbort);
        };
        const failStart = (error: Error) => {
          clearStart();
          reject(error);
        };
        const failPeer = (detail: string) => {
          const error = failure(detail);
          if (!stopping) this.fail(error);
          rejectPending(error);
          failStart(error);
        };
        if (this.signal.aborted) onAbort();
        else this.signal.addEventListener("abort", onAbort, { once: true });
        child.on("message", (message: ChildMessage) => {
          if (message.type === "ready") {
            clearStart();
            resolve(message.result as StartResult<T>);
          } else if (message.type === "failed") {
            failPeer(`failed: ${message.error.message}`);
          } else if (message.type === "reply") {
            const request = requests.get(message.id);
            if (!request) return;
            requests.delete(message.id);
            clearTimeout(request.timer);
            if ("error" in message)
              request.reject(replyError(config.role, request.method, message.error));
            else request.resolve(message.result);
          }
        });
        child.on("error", (error) => failPeer(error.message));
        child.once("disconnect", () => {
          if (!stopping) failPeer("disconnected unexpectedly");
        });
        child.once("exit", (code, signal) => failPeer(`exited with ${signal ?? code}`));
        if (!stopping) {
          if (detached && child.pid) {
            try {
              writeFileSync(join(directory, `${label}-${child.pid}.pgid`), `${child.pid}\n`, {
                mode: 0o600,
              });
            } catch {
              failPeer("could not record the process group");
              return;
            }
          }
          child.send({ config }, (error) => {
            if (error) failPeer(error.message);
          });
        }
      });
    } catch (error) {
      await stop();
      throw error;
    }
    const pid = child.pid;
    if (pid === undefined) {
      await stop();
      throw failure("has no process ID");
    }
    return {
      pid,
      ready,
      request: <M extends Method>(method: M, argument: Argument<M>) => {
        if (this.signal.aborted) return Promise.reject(this.signal.reason);
        if (stopping || !child.connected) {
          const error = failure("is not connected");
          if (!stopping) this.fail(error);
          return Promise.reject(error);
        }
        return new Promise<Result<M>>((resolve, reject) => {
          const id = ++sequence;
          const rejectTransport = (detail: string) => this.fail(failure(`${method} ${detail}`));
          const timer = setTimeout(() => rejectTransport("timed out"), REQUEST_MS);
          requests.set(id, {
            method,
            resolve: (value) => resolve(value as Result<M>),
            reject,
            timer,
          });
          child.send({ id, method, argument }, (error) => {
            if (error) rejectTransport(error.message);
          });
        });
      },
      close: stop,
    };
  }

  async close(): Promise<void> {
    await Promise.all([...this.workers].map((stop) => stop()));
  }
}
