import type { ChildProcess } from "node:child_process";
import type { phaseClock } from "../exec-timing.js";
import type { OutputCap } from "../shared.js";
import type { MacWorkerRequest, TrustedLaunchIdentity, WorkerEventMessage } from "./types.js";

export interface OutputHandlerState {
  getRegistered: () => TrustedLaunchIdentity | undefined;
  getLaunchedAt: () => number | undefined;
  onCommandClosed: () => void;
  abort: () => void;
}

export interface WorkerOutputHandler {
  onMessage: (message: unknown) => void;
  waitPending: () => Promise<void>;
  getFault: () => unknown;
}

/** Routes runtime IPC output, diagnostics, control, and tree-tracking events from a worker. */
export function createWorkerOutputHandler(
  worker: ChildProcess,
  request: MacWorkerRequest,
  cap: OutputCap,
  clock: ReturnType<typeof phaseClock>,
  state: OutputHandlerState,
): WorkerOutputHandler {
  let outputPending: Promise<void> | undefined;
  let outputFault: unknown;
  let firstOutput: number | undefined;

  const pushUnmanaged = (stream: "stdout" | "stderr", bytes: Buffer) => {
    cap.push(stream, bytes);
    if (!request.onOutput) return;
    outputPending = (outputPending ?? Promise.resolve())
      .then(() => {
        if (!outputFault) return request.onOutput?.(bytes, stream);
      })
      .catch((error) => {
        outputFault = error ?? Error("Command output collection failed");
        state.abort();
      });
  };

  const pushManaged = (seq: number, bytes: Buffer) => {
    const ack = (ok: boolean) => {
      if (worker.connected) worker.send({ type: "output-ack", seq, ok });
    };
    if (outputPending || bytes.length > 65536 || outputFault) {
      outputFault = Error("Managed output credit violation");
      ack(false);
      return;
    }
    cap.push("stdout", bytes);
    outputPending = Promise.resolve()
      .then(() => request.onOutput?.(bytes, "stdout"))
      .then(
        () => ack(true),
        (error) => {
          outputFault = error;
          ack(false);
        },
      )
      .finally(() => {
        outputPending = undefined;
      });
  };

  const onMessage = (message: unknown) => {
    const item = message as WorkerEventMessage;
    const registered = state.getRegistered();
    if (item.event === "tracked" && registered) {
      registered.tracked = [...new Set([...(registered.tracked ?? []), ...item.pids])];
      if (!item.complete) registered.incompleteTree = true;
      request.onTreeObserved?.();
      return;
    }
    if (item.event === "output-flow") {
      request.onOutputFlow?.(item);
      return;
    }
    if (item.event === "cancelled" || item.event === "process-exit") {
      if (item.event === "process-exit") {
        state.onCommandClosed();
        const launchedAt = state.getLaunchedAt();
        if (launchedAt !== undefined) clock.set("run", performance.now() - launchedAt);
      }
      request.onControl?.(item.event);
      return;
    }
    if (item.event === "diagnostic") {
      request.onDiagnostic?.(item.text);
      return;
    }
    if (item.event !== "output") return;
    const launchedAt = state.getLaunchedAt();
    if (launchedAt !== undefined && firstOutput === undefined) {
      firstOutput = performance.now() - launchedAt;
      clock.set("firstOutput", firstOutput);
    }
    const bytes = Buffer.from(item.data, "base64");
    if (!request.managedOutput) {
      pushUnmanaged(item.stream, bytes);
      return;
    }
    pushManaged(item.seq, bytes);
  };

  return {
    onMessage,
    waitPending: async () => {
      await outputPending;
    },
    getFault: () => outputFault,
  };
}
