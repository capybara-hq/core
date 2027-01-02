import {
  type DialInMachineFrame,
  decodeDialInStreamData,
  decodeLocalObservationKernelFrame,
  decodeLocalObservationMachineFrame,
  LOCAL_OBSERVATION_TAG,
  offersLocalObservationV1,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { type DeviceHello, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import type WebSocket from "ws";
import type { DialInStreamBridge } from "./services/stream-bridge.js";

type Hello = Extract<DialInMachineFrame, { type: "hello" }>;
type Connection = { challenge(frame: Uint8Array): void; close(): void };
export interface StagedObservationBroker {
  connect(options: { maxBytes: number; trySend: (frame: Uint8Array) => boolean }): Connection;
}

const FEATURE = "localObservationV1";
const isTransportOffer = (feature: string) =>
  feature === FEATURE ||
  feature === "localSessionReadV1" ||
  feature === "localRestartV1" ||
  feature === "localRestartV1Placement";
const MAX_BYTES = 8192;
// A heartbeat and an early challenge can each carry up to eight fragments.
// Charge malformed input before decoding, independently of the broker's per-challenge limits.
const BURST = 16;

/** One optional, disposable lane. It never owns or closes the session socket. */
export class StagedObservation {
  private offered = false;
  private agreed = false;
  private closed = false;
  private connection?: Connection;
  private tokens = BURST;
  private updated = performance.now();

  constructor(
    private readonly socket: WebSocket,
    private readonly broker: StagedObservationBroker | undefined,
    private readonly current: () => boolean,
    signal: AbortSignal,
  ) {
    if (broker) signal.addEventListener("abort", () => this.close(), { once: true });
  }

  hello(frame: Hello & { body: DeviceHello }) {
    const cap = frame.transport.maxFrameBytes;
    // Transport offers cannot be inherited from a report or displace enrollment evidence.
    const features = frame.body.features;
    if (Array.isArray(features) && features.some(isTransportOffer))
      frame.body = {
        ...frame.body,
        features: features.filter((f: string) => !isTransportOffer(f)),
      };
    const origins = frame.program.debtOrigins;
    while (origins?.length && Buffer.byteLength(JSON.stringify(frame)) > cap) origins.pop();
    if (origins?.length === 0) delete frame.program.debtOrigins;
    parseDialInMachineFrame(JSON.stringify(frame), cap);
    parseDeviceFrame(frame.body, "hello");
    if (!this.broker || !Array.isArray(features)) return frame;
    const offer = {
      ...frame,
      body: { ...frame.body, features: [...(frame.body.features ?? []), FEATURE] },
    };
    if (
      !offersLocalObservationV1("device-local", offer) ||
      Buffer.byteLength(JSON.stringify(offer)) > cap
    )
      return frame;
    this.offered = true;
    return offer;
  }

  ready(accepted: boolean, cap: number) {
    if (!this.offered || !accepted || !this.broker) return;
    this.agreed = true;
    if (!this.active()) return;
    const maxBytes = Math.min(MAX_BYTES, cap);
    try {
      this.connection = this.broker.connect({
        maxBytes,
        trySend: (frame) => this.send(frame, maxBytes),
      });
      if (!this.active()) this.close();
    } catch {
      this.close();
    }
  }

  close() {
    this.closed = true;
    const connection = this.connection;
    delete this.connection;
    try {
      connection?.close();
    } catch {
      /* The durable channel must still finish shutdown. */
    }
  }

  private active() {
    return !this.closed && this.current() && this.socket.readyState === this.socket.OPEN;
  }

  private send(frame: Uint8Array, cap: number) {
    if (!this.active() || frame.byteLength > cap || this.socket.bufferedAmount >= cap) return false;
    try {
      const message = decodeLocalObservationMachineFrame(frame, cap);
      // Reports yield to any queued traffic. Only fixed-size registration and
      // retirement may follow a small backlog (including reconnect replies).
      if (message.type === "report" && this.socket.bufferedAmount > 0) return false;
      this.socket.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private admit() {
    const now = performance.now();
    this.tokens = Math.min(BURST, this.tokens + (now - this.updated) / 1000);
    this.updated = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }

  binary(
    data: WebSocket.RawData,
    cap: number,
    streamData: boolean,
    streams: Pick<DialInStreamBridge, "onData">,
  ) {
    const tag = Array.isArray(data) ? data.find((part) => part.length)?.[0] : payload(data)[0];
    const length = Array.isArray(data)
      ? data.reduce((sum, part) => sum + part.length, 0)
      : data.byteLength;
    if (this.agreed && tag === LOCAL_OBSERVATION_TAG) {
      if (!this.connection || !this.active() || !this.admit() || length > Math.min(cap, MAX_BYTES))
        return;
      try {
        const bytes = payload(data);
        decodeLocalObservationKernelFrame(bytes, cap);
        this.connection.challenge(bytes);
      } catch {
        // A rejected observation cannot terminate an ordinary operation or stream.
      }
      return;
    }
    if (!streamData) throw new Error("Use JSON text frames");
    if (length > cap) throw new Error("Frame exceeds the negotiated capacity");
    const m = decodeDialInStreamData(payload(data));
    streams.onData(m.streamId, m.data);
  }
}

function payload(data: WebSocket.RawData): Uint8Array {
  const raw = Array.isArray(data) ? Buffer.concat(data) : data;
  if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return new Uint8Array(raw);
}
