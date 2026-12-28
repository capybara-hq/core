import { StringDecoder } from "node:string_decoder";
import {
  type ExecResult,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../../boot-id.js";
import { appendCommandTail } from "../command-tail.js";
import { discardLinuxReceipt } from "../linux-orphans.js";
import { SandboxRuntimeError } from "../operation-types.js";
import {
  type MacWorkerHandle,
  type MacWorkerRequest,
  startMacOperationWorker,
} from "../operation-worker.js";
import { ManagedOutputSpool } from "../output-spool.js";
import { expireRetained, persist } from "./journal.js";
import { settleOrphans } from "./orphans.js";
import { collectorFault } from "./output.js";
import type { SupervisorState } from "./state.js";
import { type Entry, exitOf, JournalCommitUncertainError, type Live } from "./types.js";

function admitOperation(
  state: SupervisorState,
  request: MacWorkerRequest,
  hash: string,
  retainUntilMs: number,
  signal: AbortSignal,
): Promise<{ entry: Entry; fresh: boolean }> {
  return state.serial(() => {
    signal.throwIfAborted();
    request.launchSignal?.throwIfAborted();
    expireRetained(state);
    const id = request.tag;
    if (state.history.has(id)) throw new SandboxOperationOutcomeUnknownError("Command already ran");
    const previous = state.validate(id);
    if (previous) {
      if (previous.revoked) throw new SandboxScopeDeniedError("Operation was revoked");
      if (previous.hash !== hash)
        throw new SandboxScopeDeniedError("Operation input hash mismatch");
      return { entry: previous, fresh: false };
    }
    // Admission may have raced a pruning commit while waiting for the owner.
    state.checkWatermark(id);
    // a draining device admits nothing new; retries of admitted ids above stay recoverable
    if (state.draining)
      throw new SandboxRuntimeError(
        "The device is draining; retry the operation after it reconnects",
      );
    const deadline = request.admitBeforeMs;
    if (deadline <= state.now()) throw new SandboxScopeDeniedError("Operation admission expired");
    if (state.entries.size >= 10000) throw new Error("Operation journal capacity exhausted");
    const machineId = state.options.machineId?.();
    const bootId = currentBootId()?.toLowerCase();
    const entry: Entry = {
      ...(machineId && { machineId }),
      ...(machineId && bootId && { bootId }),
      tag: id,
      ...(request.rules.outsideSandbox && { outside: true }),
      ...(request.outsideBinding && { outsideBinding: request.outsideBinding }),
      admitBeforeMs: deadline,
      hash,
      retainUntilMs,
      state: "consumed",
      revoked: false,
    };
    state.entries.set(id, entry);
    persist(state);
    return { entry, fresh: true };
  });
}

function createTailAppender(
  state: SupervisorState,
  entry: Entry,
  background: boolean,
  maxOutputBytes: number,
  controller: AbortController,
): (stream: "stdout" | "stderr", text: string) => void {
  // Retain a UTF-8 prefix in arrival order. The managed artifact still receives
  // the full byte stream even past maxOutputBytes.
  let remaining = maxOutputBytes;
  return (stream: "stdout" | "stderr", text: string) => {
    if (!background || !text || entry.truncated || entry.tailFailed) return;
    const size = Buffer.byteLength(text);
    if (size > remaining) {
      entry.truncated = true;
      const bytes = Buffer.from(text);
      while (remaining > 0 && ((bytes[remaining] as number) & 0xc0) === 0x80) remaining--;
      text = bytes.subarray(0, remaining).toString();
    }
    if (!text) return;
    remaining -= Buffer.byteLength(text);
    try {
      entry.tailBytes = appendCommandTail(
        state.tailFile(entry.tag),
        entry.tailBytes ?? 0,
        stream,
        text,
      );
    } catch (error) {
      if (entry.output) throw error;
      // A native tail has no separate collector. Cancel its exact worker while
      // retaining ownership until completion, even on the decoder's final flush.
      entry.tailFailed = true;
      controller.abort(error);
    }
  };
}

function buildWorkerRequest(
  state: SupervisorState,
  entry: Entry,
  live: Live,
  request: MacWorkerRequest,
  decoders: { stdout: StringDecoder; stderr: StringDecoder },
  appendTail: (stream: "stdout" | "stderr", text: string) => void,
): MacWorkerRequest {
  return {
    ...request,
    ...(process.platform === "linux" ? { linuxReceiptPrefix: state.receiptPrefix } : {}),
    beforeLaunch: async () => {
      await request.beforeLaunch();
      await state.serial(() => {
        request.launchSignal?.throwIfAborted();
        if (entry.revoked || live.controller.signal.aborted)
          throw new SandboxScopeDeniedError("Operation revoked before launch");
        // not a scope refusal: the device was too slow to start it in time, nothing ran
        // (a plain error reaches the deployment as the machine's definite failure)
        if (entry.admitBeforeMs <= state.now())
          throw new Error(
            "The device was too busy to start this operation before its admission expired, so nothing ran; retry the call",
          );
      });
    },
    onTreeObserved: () => {
      // Signal delivery stays independent of journal IO. Keep the observed
      // descendants for retries even if the worker subsequently disconnects.
      void state
        .serial(() => {
          if (entry.identity && entry.state !== "completed") persist(state);
        })
        .catch(() => {});
    },
    onLaunch: async (identity) => {
      await state.serial(() => {
        if (entry.revoked) throw new SandboxScopeDeniedError("Operation revoked during launch");
        // the spawner's reading next to the spawn; a worker that reads none gets this later
        // one (wall clock, not `now`): a late time can only make a live leader unprovable
        entry.identity =
          identity.launchedAtMs === undefined
            ? { ...identity, launchedAtMs: Date.now() }
            : identity;
        entry.state = "running";
        persist(state);
      });
      await request.onLaunch(identity);
      request.launchSignal?.throwIfAborted();
      if (entry.revoked) throw Error("Revoked before release");
    },
    onOutput: async (b, stream = "stdout") => {
      const spool = state.spools.get(entry.tag);
      if (spool) {
        if (entry.output?.state === "uncertain")
          throw new JournalCommitUncertainError("Managed output commit remains unknown");
        if (entry.output?.state === "fault") throw Error("Managed output collection has failed");
        live.checkpointTail = () => appendTail(stream, decoders[stream].write(b));
        try {
          await spool.append(b, new AbortController().signal);
        } catch (error) {
          collectorFault(state, entry, live, error);
          throw error;
        } finally {
          delete live.checkpointTail;
        }
      } else appendTail(stream, decoders[stream].write(b));
      await request.onOutput?.(b, stream);
    },
  };
}

async function handleWorkerSucceeded(
  state: SupervisorState,
  entry: Entry,
  live: Live,
  value: ExecResult,
  decoders: { stdout: StringDecoder; stderr: StringDecoder },
  appendTail: (stream: "stdout" | "stderr", text: string) => void,
  resolve: (v: ExecResult) => void,
): Promise<void> {
  appendTail("stdout", decoders.stdout.end());
  appendTail("stderr", decoders.stderr.end());
  const spool = state.spools.get(entry.tag);
  if (spool && entry.output?.state !== "fault" && entry.output?.state !== "uncertain") {
    try {
      await spool.flush();
    } catch {
      collectorFault(state, entry, live);
    }
  }
  await state.serial(() => {
    if (entry.output?.state === "fault" || entry.output?.state === "uncertain") return;
    const oldOutput = entry.output;
    if (oldOutput)
      entry.output = {
        ...oldOutput,
        state: "complete",
        interruptedCancellation: false,
      };
    entry.state = "completed";
    // Foreground output goes directly to its original caller. Status and stop
    // need only the exit, merge and network report, even for a 16 MiB capture.
    entry.result = {
      ...value,
      ...(entry.tailFailed ? { exitCode: null } : {}),
      stdout: "",
      stderr: "",
    };
    if (
      entry.stop?.outcome === "cancel-pending" &&
      !state.cancellations.has(entry.tag) &&
      value &&
      "exitCode" in value
    )
      entry.stop = { outcome: "already-exited", ...exitOf(value) };
    try {
      persist(state);
      if (entry.identity) discardLinuxReceipt(state.receiptPrefix, entry.identity);
    } catch (error) {
      if (oldOutput) entry.output = oldOutput;
      if (entry.output) collectorFault(state, entry, live, error);
      throw error;
    }
  });
  resolve(value);
}

async function handleWorkerFailed(
  state: SupervisorState,
  entry: Entry,
  live: Live,
  error: unknown,
  decoders: { stdout: StringDecoder; stderr: StringDecoder },
  appendTail: (stream: "stdout" | "stderr", text: string) => void,
  reject: (e: unknown) => void,
): Promise<void> {
  if (entry.output) collectorFault(state, entry, live, error);
  appendTail("stdout", decoders.stdout.end());
  appendTail("stderr", decoders.stderr.end());
  // The fault path schedules background persistence after failure credit and
  // cancellation dispatch. A prompt worker rejection must not reintroduce IO here.
  if (!entry.output)
    await state.serial(() => {
      entry.state = "unknown";
      persist(state);
    });
  reject(error);
}

function attachWorkerCompletion(
  state: SupervisorState,
  entry: Entry,
  live: Live,
  worker: MacWorkerHandle,
  signal: AbortSignal,
  abort: () => void,
  decoders: { stdout: StringDecoder; stderr: StringDecoder },
  appendTail: (stream: "stdout" | "stderr", text: string) => void,
  resolve: (v: ExecResult) => void,
  reject: (e: unknown) => void,
): Promise<void> {
  return worker.completion
    .then(
      (value) => handleWorkerSucceeded(state, entry, live, value, decoders, appendTail, resolve),
      (error) => handleWorkerFailed(state, entry, live, error, decoders, appendTail, reject),
    )
    .finally(async () => {
      const spool = state.spools.get(entry.tag);
      state.spools.delete(entry.tag);
      await spool?.close();
      signal.removeEventListener("abort", abort);
      state.live.delete(entry.tag);
      state.liveEnded(entry.tag);
      state.notifyOwned();
      // a worker that failed after its launch leaves the entry unknown with its identity
      if (entry.state !== "completed" && entry.identity) void settleOrphans(state);
    })
    .catch((error) => {
      if (entry.output) collectorFault(state, entry, live, error);
      entry.state = "unknown";
      delete entry.result;
      reject(
        new SandboxOperationOutcomeUnknownError("Cannot persist the consumed operation outcome", {
          cause: error,
        }),
      );
    });
}

async function handleLaunchError(
  state: SupervisorState,
  entry: Entry,
  live: Live,
  signal: AbortSignal,
  abort: () => void,
  released: boolean,
  error: unknown,
  reject: (e: unknown) => void,
): Promise<never> {
  signal.removeEventListener("abort", abort);
  live.controller.abort(error);
  await live.worker?.cancel("Launch failed").catch(() => {});
  await state.serial(() => {
    // Cancellation can commit completion and discard the Linux receipt before returning.
    if (state.settledEntry(entry)) return;
    entry.state = "unknown";
    // A released command already has a durable identity and recovers as unknown.
    // A second write could mask the start-time error if the journal is blocked.
    if (!released) persist(state);
  });
  reject(error);
  // Readiness can fail before worker teardown and its last journal write.
  // Once installed, the completion finalizer alone releases ownership.
  if (!live.finished) {
    state.live.delete(entry.tag);
    state.liveEnded(entry.tag);
    state.notifyOwned();
    if (entry.identity) void settleOrphans(state);
  }
  throw error;
}

function launchOperation(
  state: SupervisorState,
  entry: Entry,
  request: MacWorkerRequest,
  signal: AbortSignal,
  background: boolean,
): Promise<MacWorkerHandle> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let resolve!: (v: ExecResult) => void;
  let reject!: (e: unknown) => void;
  const completion = new Promise<ExecResult>((a, b) => {
    resolve = a;
    reject = b;
  });
  void completion.catch(() => {});
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const appendTail = createTailAppender(
    state,
    entry,
    background,
    request.args.maxOutputBytes,
    controller,
  );
  const live: Live = { controller, completion };
  state.live.set(entry.tag, live);
  state.options.onLiveChanged?.(true);
  const promise = (async () => {
    let released = false;
    try {
      const worker = await (state.options.start ?? startMacOperationWorker)(
        buildWorkerRequest(state, entry, live, request, decoders, appendTail),
        controller.signal,
      );
      live.worker = worker;
      if (entry.output?.state === "fault" || entry.output?.state === "uncertain")
        collectorFault(state, entry, live);
      live.finished = attachWorkerCompletion(
        state,
        entry,
        live,
        worker,
        signal,
        abort,
        decoders,
        appendTail,
        resolve,
        reject,
      );
      await worker.ready;
      released = true;
      if (background) {
        signal.removeEventListener("abort", abort);
        // Only worker readiness confirms that the command got past its gate.
        await state.serial(() => {
          entry.startedAt = new Date(state.now()).toISOString();
          try {
            persist(state);
          } catch (error) {
            delete entry.startedAt;
            throw new SandboxOperationOutcomeUnknownError(
              "Cannot persist the released background command's start time",
              { cause: error },
            );
          }
        });
      }
      return worker;
    } catch (error) {
      return await handleLaunchError(state, entry, live, signal, abort, released, error, reject);
    }
  })();
  return promise;
}

export async function executeOperation(
  state: SupervisorState,
  request: MacWorkerRequest,
  hash: string,
  signal: AbortSignal,
): Promise<ExecResult> {
  const { entry, fresh } = await admitOperation(
    state,
    request,
    hash,
    Math.max(request.admitBeforeMs, state.now() + 60000),
    signal,
  );
  if (!fresh) {
    throw new SandboxOperationOutcomeUnknownError("Consumed operation outcome is unknown");
  }
  const launching = launchOperation(state, entry, request, signal, false);
  const live = state.live.get(entry.tag);
  await launching;
  if (!live) throw new SandboxOperationOutcomeUnknownError("Consumed operation outcome is unknown");
  return live.completion;
}

async function createManagedSpool(
  state: SupervisorState,
  entry: Entry,
  managedOutput: NonNullable<MacWorkerRequest["managedOutput"]>,
): Promise<ManagedOutputSpool> {
  return ManagedOutputSpool.create({
    privateRoot: state.outputDir,
    ...managedOutput,
    tag: entry.tag,
    helpers: state.helpers,
    barrier: state.options.outputBarrier,
    publish: (locator) =>
      state.serial(() => {
        const previous = entry.output;
        const length = entry.tailBytes;
        const truncated = entry.truncated;
        entry.output = {
          locator,
          state: previous?.state ?? "collecting",
          interruptedCancellation: true,
        };
        try {
          state.live.get(entry.tag)?.checkpointTail?.();
          persist(state);
        } catch (error) {
          // Nothing from a failed append may reach an in-process reader.
          if (length === undefined) delete entry.tailBytes;
          else entry.tailBytes = length;
          if (!truncated) delete entry.truncated;
          if (previous) entry.output = previous;
          else delete entry.output;
          throw error;
        }
      }),
  });
}

export async function startBackgroundOperation(
  state: SupervisorState,
  request: MacWorkerRequest,
  hash: string,
  retainUntilMs: number,
  signal: AbortSignal,
): Promise<string> {
  if (!Number.isSafeInteger(retainUntilMs) || retainUntilMs <= state.now())
    throw new SandboxScopeDeniedError("Background retention must be in the future");
  const { entry, fresh } = await admitOperation(state, request, hash, retainUntilMs, signal);
  if (fresh) {
    entry.background = true;
    try {
      await request.beforeLaunch();
      signal.throwIfAborted();
      if (entry.revoked) throw new SandboxScopeDeniedError("Command revoked before start");
      if (request.managedOutput) {
        const spool = await createManagedSpool(state, entry, request.managedOutput);
        state.spools.set(entry.tag, spool);
        // An exact stop can settle while the artifact helper opens its files.
        // Acknowledged cancellation must never dispatch a later worker.
        signal.throwIfAborted();
        if (entry.revoked) throw new SandboxScopeDeniedError("Command revoked during output setup");
      }
      await launchOperation(state, entry, request, signal, true);
    } catch (error) {
      await state.spools.get(entry.tag)?.close();
      state.spools.delete(entry.tag);
      if (entry.state === "consumed") {
        // Artifact setup failed before launch. The tag is spent but no worker is owed.
        await state.serial(() => {
          entry.state = "unknown";
          entry.stop = { outcome: "stopped" };
          if (entry.output) entry.output.interruptedCancellation = false;
          persist(state);
        });
      }
      throw error;
    }
  } else if (!entry.startedAt)
    throw new SandboxOperationOutcomeUnknownError("Consumed background start outcome is unknown");
  return entry.tag;
}
