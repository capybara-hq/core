import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES,
  type LocalSessionReadReady,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
  matchesLocalSessionReadReply,
  parseLocalSessionReadRequest,
} from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";

type Reply = Exclude<LocalSessionReadReply, LocalSessionReadReady>;
type Result = Extract<Reply, { kind: "result" }>;
type Owner = Pick<LocalSessionReadRequest, "orgId" | "accountId" | "deviceId">;
type Wire = Owner & {
  cap: number;
  ended: AbortSignal;
  lost: AbortSignal;
  write(text: string): boolean;
};
type Source = {
  ready: LocalSessionReadReady;
  current(): Promise<boolean>;
  live(): boolean;
};

// Trusted gateway caller only. The caller must consume the database permit
// before dispatch and repeat all binding and grant checks before returning.
export interface ReadPermit {
  signal: AbortSignal;
  transitMs: number;
  remaining(): number;
  confirm(signal: AbortSignal): Promise<boolean>;
  check(): boolean;
}

type Slot = {
  treeId: string;
  cancel(): void;
  accept?: ((reply: Reply) => boolean) | undefined;
};

function admitted(r: LocalSessionReadRequest, wire: Wire, ready: LocalSessionReadReady) {
  return (
    r.kind === "read" &&
    r.deviceId === wire.deviceId &&
    r.orgId === wire.orgId &&
    r.accountId === wire.accountId &&
    r.launchId === ready.launchId &&
    r.digest === ready.digest &&
    r.placementId === ready.placementId &&
    r.readConnectionId === ready.readConnectionId
  );
}

export function readBudget(
  request: Pick<LocalSessionReadRequest, "expiresAt" | "remainingMs">,
  start: number,
  wall: number,
  parent: () => number,
) {
  // Projection and queueing can stall between sampling a parent clock and
  // starting a child. Never replenish the shared budget at that boundary.
  return () => {
    const limit = parent();
    if (!Number.isSafeInteger(limit) || limit <= 0) return 0;
    const now = Date.now();
    const elapsed = performance.now() - start;
    const delta = now - wall;
    if (elapsed < 0 || delta < 0 || Math.abs(elapsed - delta) > 50) return 0;
    return Math.floor(
      Math.min(limit, request.expiresAt - now, request.remainingMs - Math.max(delta, elapsed)),
    );
  };
}

// Bounded socket state, never a registry of authority. Between exchanges
// retain the request and revision only, never the observation or a work item.
export class SessionReadExchange {
  private readonly active = new Map<string, Slot>();
  private readonly recent = new Map<string, { until: number; late: boolean }>();
  constructor(private readonly wire: Wire) {}

  reset() {
    for (const entry of this.active.values()) entry.cancel();
  }

  receive(reply: Reply) {
    const slot = this.active.get(reply.requestId);
    if (slot) {
      if (slot.accept?.(reply)) return true;
      slot.cancel();
      return false;
    }
    const past = this.recent.get(reply.requestId);
    if (!past?.late || past.until <= performance.now()) return false;
    past.late = false;
    return true;
  }

  private available(r: LocalSessionReadRequest) {
    for (const [key, value] of this.recent)
      if (value.until <= performance.now()) this.recent.delete(key);
    return (
      this.active.size < 4 &&
      this.recent.size + this.active.size < 256 &&
      !this.recent.has(r.requestId) &&
      !this.active.has(r.requestId) &&
      !Array.from(this.active.values()).some((s) => s.treeId === r.treeId)
    );
  }

  async read(source: Source, input: LocalSessionReadRequest, permit: ReadPermit) {
    const start = performance.now();
    const wall = Date.now();
    const request = parseLocalSessionReadRequest(input);
    const { signal, transitMs } = permit;
    if (
      !request ||
      !admitted(request, this.wire, source.ready) ||
      !this.available(request) ||
      signal.aborted ||
      this.wire.ended.aborted ||
      this.wire.lost.aborted ||
      !source.live() ||
      !Number.isSafeInteger(transitMs) ||
      transitMs <= 0
    )
      return;
    const remaining = readBudget(request, start, wall, permit.remaining.bind(permit));
    if (remaining() <= transitMs) return;
    const life = linkSignals([signal, this.wire.ended, this.wire.lost]);
    const slot: Slot = { treeId: request.treeId, cancel: () => life.abort() };
    this.active.set(request.requestId, slot);
    life.signal.addEventListener(
      "abort",
      () => {
        this.active.delete(request.requestId);
        this.recent.set(request.requestId, {
          until: performance.now() + 30000,
          late: !!slot.accept,
        });
        slot.accept = undefined;
      },
      { once: true },
    );
    life.deadline(remaining());
    const active = () => !life.signal.aborted && remaining() > 0 && source.live();
    // The final synchronous check itself may cancel the caller or rotate the lane.
    const live = () => active() && permit.check() === true && active();
    const validate = async () =>
      live() &&
      (await untilAborted(source.current(), life.signal)) &&
      live() &&
      (await untilAborted(permit.confirm(life.signal), life.signal)) === true &&
      live();
    const exchange = async (frame: LocalSessionReadRequest) => {
      try {
        if (!(await validate()) || !live()) return;
        const remainingMs = remaining() - transitMs;
        if (remainingMs <= 0) return;
        const text = JSON.stringify({
          type: "local-session-read",
          body: { ...frame, remainingMs },
        });
        if (Buffer.byteLength(text) > Math.min(this.wire.cap, LOCAL_SESSION_READ_MAX_FRAME_BYTES))
          return;
        if (!live() || remaining() <= remainingMs) return;
        const response = new Promise<Reply>((resolve) => {
          slot.accept = (reply) => {
            if (!matchesLocalSessionReadReply(frame, reply)) return false;
            slot.accept = undefined;
            resolve(reply);
            return true;
          };
        });
        if (!this.wire.write(text)) return;
        const reply = await untilAborted(response, life.signal);
        if ((await validate()) && live()) return reply;
      } catch {
        // A failed transport or authority check has no diagnostic payload.
      }
    };
    const result = await exchange(request);
    if (result?.kind !== "result" || life.signal.aborted) {
      slot.cancel();
      return;
    }
    const check = finalCheck(result.revision, request, exchange, life.signal, slot.cancel);
    return { result, check };
  }
}

// A separate closure keeps the observation out of the pending check.
function finalCheck(
  revision: Result["revision"],
  request: LocalSessionReadRequest,
  exchange: (frame: LocalSessionReadRequest) => Promise<Reply | undefined>,
  signal: AbortSignal,
  cancel: () => void,
) {
  let used = false;
  if (revision === null) cancel();
  return async () => {
    if (used || signal.aborted || revision === null) return false;
    used = true;
    try {
      const reply = await exchange({ ...request, kind: "check", revision });
      return !signal.aborted && reply?.kind === "checked" && reply.current;
    } finally {
      cancel();
    }
  };
}
