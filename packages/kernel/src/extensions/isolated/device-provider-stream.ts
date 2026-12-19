import type { DeviceStream } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { IsolatedCapacity } from "../../config/capacity-presets.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { type DeviceControls, readDeviceBody } from "./codecs/device-controls.js";
import { CODEC_CREDIT_BYTES } from "./codecs/framing.js";
import { codecValue } from "./codecs/index.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc-frame.js";

/**
 * How often an idle host-held stream rechecks its authority: the bound call (lease holder,
 * connection, instance) and the live grant. Half the 5 s grant epoch, so a stream never
 * outlives a revoked or changed grant by more than one epoch even when nobody reads or sends.
 */
export const DEVICE_STREAM_RECHECK_MS = 2_500;

/**
 * The longest life of a host-held stream, the unary call budget. openStream is refused when the
 * caller's deadline lies further out, until streams get their own binding (5.3a).
 */
export const DEVICE_STREAM_MAX_LIFETIME_MS = 60_000;

const handle = z.string().regex(/^[a-f0-9]{32}$/);
const ticket = <K extends string>(kind: K) => z.strictObject({ kind: z.literal(kind), handle });
export const deviceStreamTickets = z.strictObject({
  read: ticket("read"),
  send: ticket("send"),
  close: ticket("close"),
});
export type DeviceStreamTickets = z.infer<typeof deviceStreamTickets>;
const readReply = z.union([
  z.strictObject({ closed: z.literal(true) }),
  z.strictObject({
    body: z.strictObject({ handle, size: z.int().positive() }),
    read: ticket("read"),
  }),
]);
const sendReply = z.strictObject({ send: ticket("send") });

function refused(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * Replica-local counts of the streams the host holds after their open step released the child
 * slot, per extension quota (one per extension and replica). Without a child slot nothing else
 * bounds them, so they stay within what the lanes could hold as child streams: the standard
 * per-lane stream limit for the lane that opened them, and that limit times the lanes of one
 * org group for the org. Both come from `extensionHost.capacity`; no new limit.
 */
const counts = new WeakMap<object, { lanes: Map<string, number>; orgs: Map<string, number> }>();
function reserve(owner: object, kind: "lanes" | "orgs", key: string, limit: number) {
  let table = counts.get(owner);
  if (!table) {
    table = { lanes: new Map(), orgs: new Map() };
    counts.set(owner, table);
  }
  const map = table[kind];
  const used = map.get(key) ?? 0;
  if (used >= limit) throw new IsolatedRpcError("overloaded");
  map.set(key, used + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (map.get(key) ?? 1) - 1;
    if (left > 0) map.set(key, left);
    else map.delete(key);
  };
}
export function reserveOrgStream(owner: object, limits: IsolatedCapacity, orgId: string) {
  return reserve(owner, "orgs", orgId, limits.maxLanesPerGroup * limits.standardStreamsPerLane);
}
export function reserveLaneStream(owner: object, limits: IsolatedCapacity, lane: string) {
  return reserve(owner, "lanes", lane, limits.standardStreamsPerLane);
}
/** Test only: the held streams counted for an owner. */
export function heldDeviceStreams(owner: object) {
  const table = counts.get(owner);
  return {
    lanes: [...(table?.lanes.values() ?? [])].reduce((a, b) => a + b, 0),
    orgs: [...(table?.orgs.values() ?? [])].reduce((a, b) => a + b, 0),
  };
}

/**
 * One isolated openStream call. Each layer that would end the call (the bound call, the grant,
 * the codec invocation, the broker lifetime) hands its cleanup to {@link release}: it runs at
 * once unless an open stream holds it, then exactly once when that stream closes.
 */
export class DeviceStreamHold {
  stream: HostDeviceStream | undefined;
  private readonly cleanups: (() => void)[] = [];
  constructor(
    private readonly recheckMs = DEVICE_STREAM_RECHECK_MS,
    /** A bound stream's byte cap (both ways together); none for an unbound one. */
    private readonly maxBytes?: number,
  ) {}

  get attached(): boolean {
    return this.stream !== undefined;
  }

  /** The open step settled with the exact receipt: the host now owns the stream. */
  attach(tickets: unknown, controls: DeviceControls, lifetime: AbortSignal): HostDeviceStream {
    if (this.stream) refused();
    this.stream = new HostDeviceStream(
      deviceStreamTickets.parse(tickets),
      controls,
      lifetime,
      this.recheckMs,
      this.maxBytes,
      () => {
        for (const cleanup of this.cleanups.splice(0)) {
          try {
            cleanup();
          } catch {
            // Every other cleanup still runs; none may keep the stream's resources.
          }
        }
      },
    );
    return this.stream;
  }

  release(cleanup: () => void): void {
    if (this.stream && !this.stream.ended) this.cleanups.push(cleanup);
    else cleanup();
  }

  close(reason: string): void {
    this.stream?.close(reason);
  }
}

/**
 * The SDK stream over the invocation's read, send and close tickets. The child is not in the
 * data path: every message goes through the host's DeviceControls, which reauthorizes the
 * binding and the grant before and after each step. Nothing is persisted and the stream never
 * moves to another replica.
 */
export class HostDeviceStream implements DeviceStream {
  readonly closed: Promise<{ reason: string }>;
  readonly messages: AsyncIterable<Uint8Array>;
  private settle!: (value: { reason: string }) => void;
  private done = false;
  private read: DeviceStreamTickets["read"] | undefined;
  private write: DeviceStreamTickets["send"] | undefined;
  private reading: Promise<unknown> = Promise.resolve();
  /** Messages taken after the machine closed, handed out before the end. */
  private readonly tail: Uint8Array[] = [];
  private sending: Promise<unknown> = Promise.resolve();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly onAbort = () => this.close("cancelled");
  /** Bytes carried both ways, against {@link maxBytes}. */
  private carried = 0;

  constructor(
    tickets: DeviceStreamTickets,
    private readonly controls: DeviceControls,
    private readonly lifetime: AbortSignal,
    recheckMs: number,
    private readonly maxBytes: number | undefined,
    private readonly cleanup: () => void,
  ) {
    this.closed = new Promise((resolve) => {
      this.settle = resolve;
    });
    this.read = tickets.read;
    this.write = tickets.send;
    // A consumer that stops (break, a throw) closes the stream, as the gateway's stream does.
    const iterator: AsyncIterator<Uint8Array> = {
      next: async () => {
        const value = await this.next();
        return value ? { value, done: false } : { value: undefined, done: true };
      },
      return: async () => {
        this.close("consumer stopped");
        return { value: undefined, done: true };
      },
      throw: async (error?: unknown) => {
        this.close("consumer stopped");
        throw error;
      },
    };
    this.messages = { [Symbol.asyncIterator]: () => iterator };
    // A replica-local timer for a replica-local stream; cleared on close.
    const { orgId } = controls.invocation.laneScope();
    if (!orgId) refused();
    const revoked = () => this.close("revoked");
    this.timer = setInterval(() => {
      withOrgScope(orgId, () => this.controls.authorized(revoked)).catch(revoked);
    }, recheckMs);
    this.timer.unref();
    if (lifetime.aborted) this.close("cancelled");
    else lifetime.addEventListener("abort", this.onAbort, { once: true });
    controls.whenStreamEnded(() => this.machineEnded());
  }

  /**
   * The machine closed the stream. Its last messages are already on this replica (at most the
   * credit the gateway granted): take them, then close, so the slots, the grant and the codec
   * are released at once rather than on a later read or at the deadline.
   */
  private machineEnded(): void {
    if (this.done) return;
    const drain = this.reading.then(async () => {
      for (;;) {
        const message = await this.readOne();
        if (!message) break;
        this.tail.push(message);
      }
      this.close("closed");
    });
    this.reading = drain.catch(() => {});
  }

  get ended(): boolean {
    return this.done;
  }

  /** Each step runs in the stream's own org, whatever context the reader or sender is in. */
  private run(value: unknown): Promise<unknown> {
    const scope = this.controls.invocation.laneScope();
    if (scope.mode !== "org" || !scope.orgId) refused();
    return withOrgScope(scope.orgId, () => this.controls.dispatch(scope, value));
  }

  /** One message at a time, in order. Undefined once the stream is closed. */
  private next(): Promise<Uint8Array | undefined> {
    const pending = this.reading.then(() => this.tail.shift() ?? this.readOne());
    this.reading = pending.catch(() => {});
    return pending;
  }

  private async readOne(): Promise<Uint8Array | undefined> {
    const current = this.read;
    if (this.done || !current) return undefined;
    this.read = undefined;
    try {
      const reply = codecValue(readReply, await this.run(current));
      if ("closed" in reply) {
        this.close("closed");
        return undefined;
      }
      this.read = reply.read;
      const text = await readDeviceBody(reply.body, this.controls.binding.maxFrameBytes, (t) =>
        this.run(t),
      );
      if (typeof text !== "string") refused();
      const bytes = Buffer.from(text, "base64");
      if (bytes.toString("base64") !== text) refused();
      if (!this.carry(bytes.byteLength)) return undefined;
      return Uint8Array.from(bytes);
    } catch {
      this.close("failed");
      return undefined;
    }
  }

  send(message: Uint8Array): Promise<void> {
    if (!(message instanceof Uint8Array))
      return Promise.reject(new TypeError("A stream message is bytes"));
    if (message.byteLength > this.controls.binding.maxFrameBytes)
      return Promise.reject(new TypeError("The message exceeds the connection's frame size"));
    const copy = Uint8Array.from(message);
    const pending = this.sending.then(() => this.sendOne(copy));
    this.sending = pending.catch(() => {});
    return pending;
  }

  private async sendOne(message: Uint8Array): Promise<void> {
    if (this.done) throw new IsolatedRpcError("closed");
    if (!this.carry(message.byteLength)) throw new IsolatedRpcError("closed");
    try {
      let offset = 0;
      do {
        const part = message.subarray(offset, offset + CODEC_CREDIT_BYTES);
        offset += part.length;
        const current = this.write;
        if (!current) refused();
        this.write = undefined;
        const reply = codecValue(
          sendReply,
          await this.run(
            new RpcByteChunk(
              { kind: "send", handle: current.handle, final: offset >= message.length },
              part,
            ),
          ),
        );
        this.write = reply.send;
      } while (offset < message.length);
    } catch (error) {
      this.close("failed");
      throw error instanceof IsolatedRpcError ? error : new IsolatedRpcError("failed");
    }
  }

  /**
   * Counts `n` more bytes; past the cap the stream closes as `cap` (the viewer reconnects with a
   * new ticket, so the next stream is a fresh binding) and false is returned.
   */
  private carry(n: number): boolean {
    this.carried += n;
    if (this.maxBytes === undefined || this.carried <= this.maxBytes) return true;
    this.close("cap");
    return false;
  }

  /** Idempotent. Ends the invocation (which closes the machine stream) and every hold once. */
  close(reason = "closed"): void {
    if (this.done) return;
    this.done = true;
    this.read = undefined;
    this.write = undefined;
    clearInterval(this.timer);
    this.lifetime.removeEventListener("abort", this.onAbort);
    try {
      this.controls.invocation.close();
    } finally {
      this.cleanup();
      this.settle({ reason });
    }
  }
}
