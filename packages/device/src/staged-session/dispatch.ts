import type { DialInKernelFrame } from "@capybara-hq/plugin-sdk";
import {
  type DeviceResponse,
  type KernelRequest,
  parseDeviceFrame,
} from "@capybara-hq/plugin-sdk/device-protocol";
import type WebSocket from "ws";
import { currentBootId } from "../boot-id.js";
import type { DeliveryProofs, ReceiptTiming } from "../deadlines.js";
import type { DebtKeys } from "../debt-keys.js";
import type { MacOperationBackend } from "../exec/mac-operation-backend.js";
import { type StagedOwner, serveOperationV10 } from "../server-ops.js";
import { isServiceOpBody, type ServiceOpAnswer, serveServiceOp } from "../services/ops.js";
import type { ServiceSupervisor } from "../services/supervisor.js";
import type { ServiceUploads } from "../services/uploads.js";
import { serveMachineControl } from "./controls.js";
import {
  CONTROLS,
  LAUNCHES,
  REDUCTIONS,
  REFUSED_WHILE_DRAINING,
  type StagedMachineControl,
  type StagedSessionState,
} from "./state.js";

export type ReadyState = { connectionId: string; maxFrameBytes: number; binary: boolean };

export interface HandshakeState {
  ready: ReadyState | undefined;
  challenged: boolean;
  verified: boolean;
}

export interface SessionDispatchContext {
  socket: WebSocket;
  state: StagedSessionState;
  handshake: HandshakeState;
  backend: MacOperationBackend;
  owner: StagedOwner;
  machine: StagedMachineControl | undefined;
  services: ServiceSupervisor | undefined;
  proofs: DeliveryProofs;
  debt: ReturnType<DebtKeys["open"]> | undefined;
  bootId: string | undefined;
  launches: AbortController;
  uploads: ServiceUploads;
  limit: () => number;
  send: (value: unknown) => void;
  fail: (error: unknown) => void;
  wire: (res: DeviceResponse) => { type: "res"; id: string; body: unknown };
  fit: (res: DeviceResponse) => DeviceResponse;
  deliverHere: (res: DeviceResponse) => void;
  deliver: (res: DeviceResponse) => void;
  refuse: (id: string, kind: "denied" | "error", message: string) => void;
}

export function handleDebtSettle(
  envelope: Extract<DialInKernelFrame, { type: "debt.settle" }>,
  ctx: SessionDispatchContext,
): void {
  const { handshake, debt, backend, services, state, socket, send, limit, fail } = ctx;
  if (handshake.ready || handshake.challenged) throw Error("Unexpected enrollment settlement");
  const { attempt, machineId } = envelope;
  const no = { type: "debt.settled", attempt, machineId, ok: false } as const;
  if (!debt) {
    send(no);
    return;
  }
  void debt
    .settle(envelope, async (id, work) => {
      const tags = work.some((w) => "tag" in w)
        ? await backend.lifecycle.debtExits(id).catch(() => new Set<string>())
        : new Set<string>();
      if (handshake.ready || state.discarded || socket.readyState !== socket.OPEN) return [];
      return work.filter((w) => {
        try {
          return "tag" in w ? tags.has(w.tag) : services?.debtExit(id, w) === true;
        } catch {
          return false;
        }
      });
    })
    .then((receipt) => {
      if (!handshake.ready && !state.discarded && socket.readyState === socket.OPEN)
        send(Buffer.byteLength(JSON.stringify(receipt)) <= limit() ? receipt : no);
    })
    .catch(fail);
}

export function handleLegacySettle(
  envelope: Extract<DialInKernelFrame, { type: "settle" }>,
  ctx: SessionDispatchContext,
): void {
  const { handshake, state, owner, bootId, socket, send, fail } = ctx;
  if (handshake.ready || handshake.challenged || state.admitted || state.current)
    throw Error("Unexpected settlement");
  handshake.challenged = true;
  const { fence, challenge } = envelope;
  if (state.settling) throw Error("Settlement already in progress");
  state.settling = Promise.resolve()
    .then(async () => {
      if (state.discarded || state.admitted || state.running.size || !owner.settle) return false;
      if (!bootId || bootId !== currentBootId()) return false as const;
      return owner.settle(envelope);
    })
    .catch(() => false as const);
  const task = state.settling;
  void task
    .then((result) => {
      if (state.settling === task) delete state.settling;
      if (state.discarded || state.admitted || socket.readyState !== socket.OPEN) return;
      handshake.verified = !!result;
      send({
        type: "settled",
        fence,
        challenge,
        ...(result ? { ok: true, ...result } : { ok: false }),
      });
    })
    .catch(fail);
}

export function activeReductions(state: StagedSessionState) {
  return [...state.running.values()].filter(({ op }) => REDUCTIONS.has(op));
}

async function waitForReductionsBeforeAnswer(
  state: StagedSessionState,
  signal: AbortSignal,
): Promise<void> {
  let controls = activeReductions(state);
  while (controls.length && !signal.aborted && !state.draining && !state.exiting) {
    let cancel!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([cancelled, Promise.all(controls.map((c) => c.done))]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    controls = activeReductions(state);
  }
}

function dispatchServiceOp(
  envelope: Extract<DialInKernelFrame, { type: "req" }>,
  ctx: SessionDispatchContext,
  opts: {
    signedAnswer: boolean;
    launch: boolean;
    timing: ReceiptTiming | undefined;
    requestOp: string | undefined;
  },
): void {
  const {
    state,
    socket,
    handshake,
    launches,
    uploads,
    services,
    refuse,
    send,
    wire,
    deliver,
    deliverHere,
    fail,
  } = ctx;
  const id = envelope.id;
  if (state.running.has(id)) {
    refuse(id, "error", "Duplicate request; use a fresh request id");
    return;
  }
  const ctl = new AbortController();
  const timer = setTimeout(
    () => ctl.abort(new Error("Request deadline elapsed; retry the request")),
    envelope.deadlineMs,
  );
  // always answered, an elapsed deadline as a typed error: a request's own wait ends
  // before the deadline (clamped), so the kernel hears why instead of nothing
  const dispatch = async (): Promise<ServiceOpAnswer> => {
    // A signed answer can resume a turn. Keep it on this socket behind
    // outstanding stops, bounded by the original RPC deadline. A stop
    // admitted during the wait also has to finish before dispatch.
    if (opts.signedAnswer) {
      const signal = AbortSignal.any([ctl.signal, launches.signal]);
      await waitForReductionsBeforeAnswer(state, signal);
      const currentSocket = socket.readyState === socket.OPEN && state.current === deliverHere;
      if (signal.aborted || !currentSocket || state.draining || state.exiting)
        return {
          ok: false,
          error: {
            // Only the original live connection can certify non-delivery.
            kind: currentSocket ? "answer_not_sent" : "denied",
            message: "The answer was cancelled before dispatch.",
          },
        };
    }
    return serveServiceOp(services, envelope.body, ctl.signal, {
      uploads,
      ...(opts.timing && { timing: opts.timing }),
      ...(opts.launch && { launchSignal: launches.signal }),
      deadlineMs: envelope.deadlineMs,
    });
  };
  const done = dispatch()
    .then((answer) => {
      if (opts.requestOp === "service.network" || opts.requestOp === "service.upload") {
        // An ack for an old socket can never certify the replacement connection.
        if (state.current === deliverHere && handshake.ready && socket.readyState === socket.OPEN)
          send(wire({ type: "res", id, ...answer } as DeviceResponse));
        return;
      }
      deliver({ type: "res", id, ...answer } as DeviceResponse);
    })
    .catch(fail)
    .finally(() => {
      clearTimeout(timer);
      state.running.delete(id);
    });
  state.running.set(id, { op: (envelope.body as { op: string }).op, ctl, done });
}

function dispatchDeviceOp(
  envelope: Extract<DialInKernelFrame, { type: "req" }>,
  ctx: SessionDispatchContext,
): void {
  const { state, backend, owner, machine, services, launches, refuse, deliver, fit, fail } = ctx;
  // a body this protocol does not define (a removed or unknown operation, an unscoped read)
  // is a protocol error like a malformed envelope: the socket closes with 4400
  const body = parseDeviceFrame(envelope.body, "req");
  const frame: KernelRequest = {
    type: "req",
    id: envelope.id,
    op: body.op,
    args: body.args,
    deadlineMs: envelope.deadlineMs,
  };
  // per-request problems get a typed answer; the socket and its other requests carry on
  if (state.running.has(frame.id)) {
    refuse(frame.id, "error", "Duplicate request; use a fresh request id");
    return;
  }
  if (state.draining && REFUSED_WHILE_DRAINING.has(frame.op)) {
    refuse(frame.id, "denied", "The device is draining; retry after it reconnects");
    return;
  }
  const ctl = new AbortController();
  let overdue = false;
  const timer = setTimeout(() => {
    ctl.abort(new Error("Request deadline elapsed; retry the request"));
    // answered now, whatever the work does with its signal: the kernel hears that the
    // deadline passed instead of waiting in silence
    overdue = true;
    deliver({
      type: "res",
      id: frame.id,
      ok: false,
      error: {
        kind: "unknown",
        message: `The machine did not finish ${frame.op} within its deadline of ${Math.ceil(frame.deadlineMs / 1000)} s; its outcome is unknown, check the device and retry`,
      },
    });
  }, frame.deadlineMs);
  const done = (
    CONTROLS.has(frame.op)
      ? serveMachineControl(machine, frame, ctl.signal)
      : serveOperationV10(backend, frame, ctl.signal, owner, services, launches.signal)
  )
    .then((res) => {
      if (overdue || ctl.signal.aborted) return;
      // Only the durable acknowledgments are required. A full batch can fit
      // inbound yet exceed the negotiated limit when live tags appear twice.
      if (frame.op === "kill" && res.ok && !fit(res).ok) {
        const { stopped } = res.result as { stopped: string[] };
        deliver({ ...res, result: { killed: [], stopped } });
        return;
      }
      deliver(res);
    })
    // work that fails after its overdue answer went out has nothing left to tell
    .catch((error: unknown) => {
      if (!overdue) fail(error);
    })
    .finally(() => {
      clearTimeout(timer);
      state.running.delete(frame.id);
    });
  state.running.set(frame.id, { op: frame.op, ctl, done });
}

export function handleRequestEnvelope(
  envelope: Extract<DialInKernelFrame, { type: "req" }>,
  ctx: SessionDispatchContext,
): void {
  const { state, launches, proofs, refuse } = ctx;
  const request = envelope.body as {
    op?: string;
    admission?: { action?: { kind?: unknown } };
  } | null;
  const signedAnswer =
    request?.op === "service.request" && request.admission?.action?.kind === "answer";
  // Signed answers need the original socket's proof of non-delivery during exit.
  if (state.exiting && request?.op === "service.request" && !signedAnswer) {
    refuse(envelope.id, "denied", "The device is shutting down");
    return;
  }
  // Only tree admissions need the launch fence. Ordinary requests can still
  // answer or stop an existing session while new work is blocked.
  const launch = Boolean(
    request?.op &&
      (LAUNCHES.has(request.op) ||
        (request.op === "service.request" && request.admission !== undefined)),
  );
  if (
    launch &&
    !signedAnswer &&
    (state.draining || launches.signal.aborted || activeReductions(state).length > 0)
  ) {
    refuse(
      envelope.id,
      "denied",
      "The device is draining or reconciling controls. Retry when ready.",
    );
    return;
  }
  let timing: ReceiptTiming | undefined;
  if (request?.op === "service.network") {
    try {
      timing = proofs.consume(envelope.id, envelope.transportBoundMs);
    } catch {
      refuse(envelope.id, "denied", "Missing or stale delivery proof");
      return;
    }
  }
  // a device service body (`service.*`, the device-local provider's): answered like an
  // operation, with a typed error for a malformed one
  if (isServiceOpBody(envelope.body)) {
    dispatchServiceOp(envelope, ctx, {
      signedAnswer,
      launch,
      timing,
      requestOp: request?.op,
    });
    return;
  }
  dispatchDeviceOp(envelope, ctx);
}
