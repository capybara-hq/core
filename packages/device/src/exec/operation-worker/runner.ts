import type { ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ExecResult } from "@capybara-hq/plugin-sdk";
import { attachExecTimings, phaseClock } from "../exec-timing.js";
import type { CommandOverlay } from "../linux-overlay.js";
import { verifyMacCompletion } from "../mac-orphans.js";
import { SandboxRuntimeError } from "../operation-types.js";
import {
  askAllFor,
  emptyGitSequencers,
  networkReport,
  privateHostSpec,
} from "../runtime-config.js";
import { acquireSealedRuntime, type SealedRuntime, stagePrivateSource } from "../runtime-source.js";
import { OutputCap } from "../shared.js";
import {
  createCancellationAttempt,
  escalatedEnvironment,
  JAVA_PROXY_AGENT_JAR,
  mergeFields,
  outsideWithdrawal,
} from "./helpers.js";
import {
  forkWorker,
  spareKey,
  stopWorker,
  WORKER_STOP_GRACE_MS,
  workerAlive,
  workerMessage,
} from "./ipc.js";
import { createWorkerOutputHandler } from "./output-handler.js";
import {
  type BuiltSandboxConfig,
  buildCommandScript,
  buildSandboxConfig,
  prepareSandboxPaths,
} from "./sandbox-config.js";
import { takeSpareWorker, warmSpareWorker } from "./spare.js";
import type { MacWorkerHandle, MacWorkerRequest, TrustedLaunchIdentity } from "./types.js";

interface WorkerRunState {
  runtime: ChildProcess | undefined;
  cancelled: boolean;
  finished: boolean;
  cancellationFailure: unknown;
  registered: TrustedLaunchIdentity | undefined;
  execStarted: boolean;
  commandReleased: boolean;
  execCompleted: boolean;
  // the command's leader was seen to end (its process-exit or its completion): its process group
  // may be empty and its pgid free for reuse from then on
  commandClosed: boolean;
  cancellation: Promise<void> | undefined;
  controller: AbortController;
  sealed: SealedRuntime | undefined;
  // the places a sandboxed command may write, for the clean-up after it ended
  writable: readonly string[];
  // Linux: the command's write roots as overlays, merged when it ends
  overlay: CommandOverlay | undefined;
  outcome: ExecResult | undefined;
  // a sandboxed command leaves a spare worker for the next one once it ended
  spareFor: { cwd: string | undefined } | undefined;
  launchedAt: number | undefined;
}

function validateWorkerRequest(request: MacWorkerRequest, signal: AbortSignal): void {
  signal.throwIfAborted();
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new SandboxRuntimeError("Operation workers are unavailable on this platform");
  if (
    process.platform === "linux" &&
    request.rules.outsideSandbox !== true &&
    !(Number.isSafeInteger(request.linuxNetnsPid) && (request.linuxNetnsPid as number) > 1)
  )
    throw new SandboxRuntimeError(
      "A sandboxed command on Linux needs the connection's network namespace",
    );
}

function sendInit(worker: ChildProcess, init: Record<string, unknown>) {
  // a failed send (a closed channel) fails the init at once instead of waiting for an answer
  const ready = workerMessage(worker, "ready");
  const sent = new Promise<never>((_, reject) =>
    worker.send(init, (e) => {
      if (e) reject(e);
    }),
  );
  void ready.catch(() => {});
  void sent.catch(() => {});
  return Promise.race([ready, sent]);
}

async function initializeWorker(
  state: WorkerRunState,
  source: string,
  cwd: string | undefined,
  reused: ChildProcess | undefined,
  init: Record<string, unknown>,
  request: MacWorkerRequest,
  clock: ReturnType<typeof phaseClock>,
): Promise<Record<string, unknown>> {
  let reusedWorker = reused;
  // a spare that ended after its take (before or during this command's init): the command
  // forks its own; nothing of it ran there (a spare that is alive and refused the init fails
  // the command)
  const replaceDeadSpare = () => {
    state.controller.signal.throwIfAborted();
    reusedWorker = undefined;
    delete clock.timings.reused;
    const fresh = forkWorker(source, cwd);
    fresh.on("error", (e) => request.onDiagnostic?.(`Operation worker channel: ${e.message}`));
    state.runtime = fresh;
    return fresh;
  };
  const worker = state.runtime as ChildProcess;
  if (reusedWorker && !workerAlive(worker)) replaceDeadSpare();
  try {
    return await sendInit(state.runtime as ChildProcess, init);
  } catch (error) {
    if (!reusedWorker || workerAlive(state.runtime as ChildProcess)) throw error;
    return await sendInit(replaceDeadSpare(), init);
  }
}

function parseLaunchIdentity(identity: Record<string, unknown>): TrustedLaunchIdentity {
  return {
    pid: Number(identity.pid),
    token: String(identity.token),
    ...(identity.session
      ? { session: identity.session as NonNullable<TrustedLaunchIdentity["session"]> }
      : {}),
    // the worker's own clock reading next to its spawn (the same machine's wall clock)
    ...(Number.isSafeInteger(identity.launchedAtMs)
      ? { launchedAtMs: Number(identity.launchedAtMs) }
      : {}),
  };
}

async function executePreparedCommand(
  state: WorkerRunState,
  worker: ChildProcess,
  script: string,
  outerEnv: NodeJS.ProcessEnv,
  full: boolean,
  request: MacWorkerRequest,
  clock: ReturnType<typeof phaseClock>,
  readyResolve: () => void,
  abort: () => void,
): Promise<ExecResult> {
  const args = request.args;
  const cap = new OutputCap(args.maxOutputBytes);
  const launched = workerMessage(worker, "launched");
  const started = workerMessage(worker, "started");
  void started.catch(() => {});
  const completed = workerMessage(worker, "completed").then(async (result) => {
    if (process.platform === "darwin" && state.commandReleased) {
      if (!state.registered) throw Error("Missing Darwin launch identity");
      await verifyMacCompletion(state.registered, result.forced === true);
    }
    return result;
  });
  void launched.catch(() => {});
  void completed.catch(() => {});
  const output = createWorkerOutputHandler(worker, request, cap, clock, {
    getRegistered: () => state.registered,
    getLaunchedAt: () => state.launchedAt,
    onCommandClosed: () => {
      state.commandClosed = true;
    },
    abort,
  });
  worker.on("message", output.onMessage);
  state.execStarted = true;
  // what changes on the machine from now on is not the command's; a background command's
  // writes reach the machine while it runs
  state.overlay?.start();
  if (request.background || request.managedOutput) state.overlay?.startPeriodic();
  request.launchSignal?.throwIfAborted();
  worker.send({
    type: "prepare",
    ...(request.outsideBinding && {
      withdrawal: outsideWithdrawal(request.stateDir, request.outsideBinding),
    }),
    linuxReceiptPrefix: request.linuxReceiptPrefix,
    script,
    cwd: args.cwd,
    env: full ? escalatedEnvironment(process.env, undefined) : outerEnv,
    timeoutMs: args.timeoutMs,
    managed: request.managedOutput !== undefined,
  });
  try {
    const identity = await launched;
    clock.mark("launch");
    state.launchedAt = performance.now();
    state.registered = parseLaunchIdentity(identity);
    // The supervisor commits this identity before a command can run. The worker
    // cannot turn a delayed prepare message into a command on its own.
    await request.onLaunch(state.registered);
    state.controller.signal.throwIfAborted();
    if (request.beforeExecuteSend) await request.beforeExecuteSend();
    state.controller.signal.throwIfAborted();
    request.launchSignal?.throwIfAborted();
    state.commandReleased = true;
    worker.send({
      type: "execute",
      token: state.registered.token,
      extraEnv: full ? (args.env ?? {}) : {},
    });
    // A prepare response only identifies the gate. The command shell itself
    // confirms release on a separate pipe before evaluating the command.
    const confirmation = await Promise.race([started, completed.then(() => undefined)]);
    if (confirmation?.token !== state.registered.token) {
      if (!confirmation) state.execCompleted = true;
      throw new SandboxRuntimeError("Command start was not confirmed before the gate closed");
    }
    readyResolve();
    const result = await completed;
    clock.skip();
    state.commandClosed = true;
    await output.waitPending();
    state.execCompleted = true;
    const outputFault = output.getFault();
    if (outputFault || result.outputFailed)
      throw outputFault ?? Error("Managed output stream failed");
    // the private hosts the operation's proxy refused (asks) and admitted (privateAccess)
    const network = full ? undefined : networkReport(result.network);
    // the command and everything it started are gone: its writes are merged
    const overlayReport = await state.overlay?.finish();
    if (state.overlay) clock.mark("merge");
    state.outcome = {
      exitCode: result.killed || result.timedOut ? null : (result.code as number | null),
      stdout: cap.text("stdout"),
      stderr: cap.text("stderr"),
      truncated: cap.truncated,
      timedOut: result.timedOut === true,
      ...(network ? { network } : {}),
      ...mergeFields(overlayReport),
    };
    clock.skip();
    return state.outcome;
  } finally {
    worker.off("message", output.onMessage);
  }
}

async function teardownWorker(
  state: WorkerRunState,
  full: boolean,
  request: MacWorkerRequest,
  clock: ReturnType<typeof phaseClock>,
  signal: AbortSignal,
  abort: () => void,
  workerSource: string,
): Promise<void> {
  state.finished = true;
  state.sealed?.release();
  signal.removeEventListener("abort", abort);
  if (state.runtime) {
    const worker = state.runtime;
    const exited = () => worker.exitCode !== null || worker.signalCode !== null;
    if (worker.connected) {
      if (state.registered && state.execCompleted) {
        const released = workerMessage(worker, "released");
        worker.send({ type: "release", ...state.registered }, () => {});
        // a worker that exits before answering has released nothing more to release
        await released.catch(() => undefined);
      }
      // the command's group is killed on the late path only while it may still hold
      // processes: once its leader ended, the supervisor's exit handler signalled the group
      // and the pgid may already name another process's group
      await stopWorker(
        worker,
        request.onDiagnostic,
        WORKER_STOP_GRACE_MS,
        state.commandClosed || state.registered?.session ? undefined : state.registered?.pid,
      );
    } else if (!exited()) worker.kill("SIGTERM");
  }
  // a command that failed or was stopped on the way: what it wrote is still merged
  if (state.overlay) {
    if (state.execStarted) await state.overlay.finish();
    await state.overlay.dispose();
  }
  // the sandbox keeps git from removing `.git/sequencer`: once the command is gone, the
  // trusted process removes it where empty
  if (!full && state.execStarted)
    await emptyGitSequencers(state.writable).catch((error) =>
      request.onDiagnostic?.(`Removing empty git sequencer directories: ${error}`),
    );
  if (state.outcome) {
    clock.mark("teardown");
    attachExecTimings(state.outcome, clock.finish());
  }
  if (state.spareFor)
    warmSpareWorker(
      workerSource,
      request.runtimeHash,
      request.stateDir,
      state.spareFor.cwd,
      request.spareWorker ?? (() => true),
    );
}

function buildCancelAttempt(
  state: WorkerRunState,
  abort: () => void,
  cancelExec: (graceMs: number) => void,
  completion: Promise<ExecResult>,
): (graceMs: number) => Promise<void> {
  return createCancellationAttempt(async (graceMs) => {
    // A collector can still own a failed worker after its IPC has closed. Retry
    // against the saved tree rather than accepting the previous stream close.
    if (
      process.platform === "darwin" &&
      state.commandReleased &&
      !state.execCompleted &&
      state.finished &&
      state.registered &&
      state.commandClosed
    ) {
      await verifyMacCompletion(state.registered, false);
      return;
    }
    if (
      !state.execCompleted &&
      ((state.execStarted && !state.runtime?.connected) ||
        (state.commandReleased && state.finished))
    )
      throw new Error("Private supervisor lost; owned cancellation remains pending");
    if (state.finished) return;
    state.cancellationFailure = undefined;
    if (state.execStarted) {
      state.cancelled = true;
      state.controller.abort("Owned cancellation");
      cancelExec(graceMs);
    } else {
      state.cancelled = false;
      abort();
    }
    await state.cancellation;
    if (state.cancellationFailure) throw state.cancellationFailure;
    await completion.catch(() => {});
    // A cancel response only confirms signal dispatch. A lost IPC channel
    // before completion still requires independent proof of session exit.
    if (state.commandReleased && !state.execCompleted)
      throw new Error("Private supervisor lost; owned cancellation remains pending");
  });
}

async function runWorkerSession(
  state: WorkerRunState,
  full: boolean,
  request: MacWorkerRequest,
  clock: ReturnType<typeof phaseClock>,
  workerSource: string,
  readyResolve: () => void,
  abort: () => void,
): Promise<ExecResult> {
  // Sandboxed workers import only the sealed private copy of the verified runtime closure.
  // Anything else is refused before spawning.
  if (!full) state.sealed = await acquireSealedRuntime(request.runtimeHash);
  const runtimeEntry = state.sealed?.entry ?? "";
  // sandboxed JVMs load the staged agent, named explicitly so the runtime never looks for a
  // global install of it
  const javaAgent = state.sealed?.stagedFile(JAVA_PROXY_AGENT_JAR);
  const paths = await prepareSandboxPaths(request, full);
  const source = await stagePrivateSource(request.stateDir, "mac-worker.mjs", workerSource);
  // Linux: the runtime adds write denies for the files of its working directory; an empty
  // private one names nothing a command could write
  const cwd = process.platform === "linux" ? join(request.stateDir, "worker-cwd") : undefined;
  if (cwd) await mkdir(cwd, { recursive: true, mode: 0o700 });
  // a sandboxed command takes the spare worker that already imported this runtime, if any
  const reused =
    !full && state.sealed
      ? await takeSpareWorker(spareKey(source, state.sealed.entry, cwd), state.controller.signal)
      : undefined;
  state.controller.signal.throwIfAborted();
  if (reused) {
    reused.ref();
    (reused as unknown as { channel?: { ref(): void } }).channel?.ref();
    clock.timings.reused = true;
  }
  clock.mark("prepare");
  state.runtime = reused ?? forkWorker(source, cwd);
  // A send to a worker that has just exited fails asynchronously (EPIPE, a closed channel) as
  // an `error` event; without a listener it would take the whole device program down with
  // every other operation. The operation itself learns of the exit from `exit`.
  state.runtime.on("error", (error) =>
    request.onDiagnostic?.(`Operation worker channel: ${error.message}`),
  );
  let config: BuiltSandboxConfig["config"] | undefined;
  if (!full) {
    const built = await buildSandboxConfig(request, state.sealed, paths, javaAgent);
    config = built.config;
    state.writable = built.writable;
    state.overlay = built.overlay;
  }
  const init = {
    type: "init",
    full,
    runtime: runtimeEntry,
    config,
    askAll: askAllFor(request.rules),
    privateHosts: privateHostSpec(request.rules.privateHosts),
  };
  const initializedInfo = await initializeWorker(state, source, cwd, reused, init, request, clock);
  // only a worker that initialized leaves a spare behind (no churn on failing launches)
  if (!full) state.spareFor = { cwd };
  clock.mark("worker");
  const workerTimes = (initializedInfo.t ?? {}) as Record<string, number>;
  clock.set("import", Number(workerTimes.import));
  clock.set("initialize", Number(workerTimes.initialize));
  // the worker has imported the runtime: the copy may be pruned from now on
  state.sealed?.release();
  await request.onRuntimeReady?.({
    pid: state.runtime.pid as number,
    proxyUrl: String(initializedInfo.proxyUrl),
  });
  state.controller.signal.throwIfAborted();
  const { outerEnv, inner } = buildCommandScript(request, full, paths);
  const worker = state.runtime;
  const wrapped = workerMessage(worker, "wrapped");
  worker.send({ type: "wrap", script: inner });
  const wrappedInfo = await wrapped;
  const script = String(wrappedInfo.script);
  clock.mark("wrap");
  await request.beforeLaunch();
  state.controller.signal.throwIfAborted();
  return executePreparedCommand(
    state,
    worker,
    script,
    outerEnv,
    full,
    request,
    clock,
    readyResolve,
    abort,
  );
}

/** A separate process owns each immutable SRT manager; Full never enters that process. */
export async function runMacOperationWorker(
  request: MacWorkerRequest,
  signal: AbortSignal,
  workerSource: string,
): Promise<MacWorkerHandle> {
  validateWorkerRequest(request, signal);
  let readyResolve!: () => void;
  let readyReject!: (e: unknown) => void;
  const ready = new Promise<void>((a, b) => {
    readyResolve = a;
    readyReject = b;
  });
  void ready.catch(() => {});
  const state: WorkerRunState = {
    runtime: undefined,
    cancelled: false,
    finished: false,
    cancellationFailure: undefined,
    registered: undefined,
    execStarted: false,
    commandReleased: false,
    execCompleted: false,
    commandClosed: false,
    cancellation: undefined,
    controller: new AbortController(),
    sealed: undefined,
    writable: [],
    overlay: undefined,
    outcome: undefined,
    spareFor: undefined,
    launchedAt: undefined,
  };
  const cancelExec = (graceMs: number) => {
    const worker = state.runtime;
    if (!worker?.connected) return;
    state.cancellationFailure = undefined;
    state.cancellation = workerMessage(worker, "cancelled")
      .then((result) => {
        if (result.ok !== true) throw new Error(String(result.message));
      })
      .catch((error) => {
        state.cancellationFailure = error;
        throw error;
      });
    void state.cancellation.catch(() => {});
    worker.send({ type: "cancel", graceMs });
  };
  const abort = () => {
    if (state.finished || state.cancelled) return;
    state.cancelled = true;
    state.controller.abort(signal.reason);
    if (state.execStarted && state.runtime?.connected) cancelExec(0);
    else if (state.runtime) state.runtime.kill("SIGTERM");
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const full = request.rules.outsideSandbox === true;
  // the command's phase timings (debug and the command log), kept with its result
  const clock = phaseClock();
  const completion = (async (): Promise<ExecResult> => {
    try {
      return await runWorkerSession(state, full, request, clock, workerSource, readyResolve, abort);
    } catch (e) {
      readyReject(e);
      throw e;
    } finally {
      await teardownWorker(state, full, request, clock, signal, abort, workerSource);
    }
  })();
  void completion.catch(() => {});
  const cancelAttempt = buildCancelAttempt(state, abort, cancelExec, completion);
  return {
    ready,
    completion,
    cancel: async (_reason, graceMs = 0) => cancelAttempt(graceMs),
  };
}
