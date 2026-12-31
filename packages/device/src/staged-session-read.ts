import {
  type DialInKernelFrame,
  type DialInMachineFrame,
  LOCAL_SESSION_READ_MAX_FRAME_BYTES,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
  type MachineConsent,
  offersLocalSessionReadV1,
} from "@capybara-hq/plugin-sdk";
import type { DeviceHello } from "@capybara-hq/plugin-sdk/device-protocol";
import type WebSocket from "ws";
import type { DebtKeys } from "./debt-keys.js";
import type { LocalSessionReadBroker } from "./services/session-read-broker.js";

type Enrollment = NonNullable<ReturnType<DebtKeys["open"]>>["readEnrollment"];
type Hello = Extract<DialInMachineFrame, { type: "hello" }>;
type Ready = Extract<DialInKernelFrame, { type: "ready" }>;
export interface SessionReadOptions {
  broker: LocalSessionReadBroker;
  transitMs: number;
  consent(): MachineConsent;
}

/** One negotiated socket only. No ordinary RPC, reconnect queue or fallback. */
export class StagedSessionRead {
  private offered?: Pick<MachineConsent, "epoch" | "revision">;
  private agreed = false;
  private readonly stop = new AbortController();
  private channel?: ReturnType<LocalSessionReadBroker["connect"]>;
  private cap = 0;
  private inFlight = 0;
  constructor(
    private readonly socket: WebSocket,
    private readonly enrollment: Enrollment,
    private readonly options: SessionReadOptions | undefined,
    private readonly current: () => boolean,
    signal: AbortSignal,
  ) {
    if (signal.aborted) this.close();
    else if (options) signal.addEventListener("abort", () => this.close(), { once: true });
  }

  hello(frame: Hello & { body: Pick<DeviceHello, "consent"> & { features?: string[] } }) {
    if (!this.options || !this.enrollment || this.stop.signal.aborted) return frame;
    const { transitMs } = this.options;
    if (!Number.isSafeInteger(transitMs) || transitMs <= 0 || transitMs >= 5000) return frame;
    const offer = {
      ...frame,
      body: { ...frame.body, features: [...(frame.body.features ?? []), "localSessionReadV1"] },
    };
    if (
      !offersLocalSessionReadV1("device-local", offer) ||
      Buffer.byteLength(JSON.stringify(offer)) > frame.transport.maxFrameBytes
    )
      return frame;
    const { epoch, revision } = frame.body.consent;
    this.offered = { epoch, revision };
    return offer;
  }

  validate(frame: Ready) {
    if (
      frame.localSessionReadV1 &&
      (!this.offered ||
        !this.enrollment ||
        frame.machineId !== this.enrollment.machineId ||
        this.stop.signal.aborted)
    )
      throw Error("Session reads not negotiated");
  }

  ready(frame: Ready) {
    if (!frame.localSessionReadV1 || !this.options) return;
    this.agreed = true;
    if (!this.active()) return;
    this.cap = Math.min(LOCAL_SESSION_READ_MAX_FRAME_BYTES, frame.maxFrameBytes);
    try {
      this.channel = this.options.broker.connect({
        signal: this.stop.signal,
        maxBytes: this.cap,
        transitMs: this.options.transitMs,
        current: () => this.active(),
        register: (ready) => {
          // Detach the transport before the broker treats a failed registration
          // as a daemon protocol violation. A new socket can challenge it again.
          try {
            if (this.send(ready)) return true;
          } catch {
            // The upstream socket closed during send.
          }
          this.close();
          return false;
        },
      });
    } catch {
      this.close();
    }
  }

  consent(next: MachineConsent) {
    if (
      !next.hostServices ||
      this.offered?.epoch !== next.epoch ||
      this.offered?.revision !== next.revision
    )
      this.close();
  }

  private active() {
    if (!this.agreed || this.stop.signal.aborted || !this.options) return false;
    try {
      this.consent(this.options.consent());
      if (
        !this.stop.signal.aborted &&
        this.socket.readyState === this.socket.OPEN &&
        this.current() &&
        this.enrollment?.current()
      )
        return true;
    } catch {
      // A lost local ceiling or enrollment cannot be reacquired on this socket.
    }
    this.close();
    return false;
  }

  private send(body: LocalSessionReadReply, valid: () => boolean = () => true) {
    const text = JSON.stringify({ type: "local-session-read", body });
    if (
      Buffer.byteLength(text) > this.cap ||
      this.socket.bufferedAmount !== 0 ||
      !this.active() ||
      !valid()
    )
      return false;
    this.socket.send(text);
    return true;
  }

  receive(body: LocalSessionReadRequest, started: number, wall: number) {
    if (!this.agreed) throw Error("Session reads not negotiated");
    if (
      !this.channel ||
      this.inFlight >= 4 ||
      body.orgId !== this.enrollment?.orgId ||
      body.deviceId !== this.enrollment.deviceId ||
      !this.active()
    )
      return;
    const remaining = () => {
      const elapsed = performance.now() - started;
      const now = Date.now();
      const change = now - wall;
      if (elapsed < 0 || change < 0 || Math.abs(elapsed - change) > 50) return 0;
      return Math.floor(
        Math.min(body.expiresAt - now, body.remainingMs - Math.max(elapsed, change)),
      );
    };
    const remainingMs = remaining();
    if (!(remainingMs > 0)) return;
    this.inFlight++;
    void this.channel
      .request({ ...body, remainingMs }, this.stop.signal)
      .then((answer) => {
        if (answer) this.send(answer.reply, () => answer.current() && remaining() > 0);
      })
      .catch(() => this.close())
      .finally(() => {
        this.inFlight--;
      });
  }

  close() {
    this.stop.abort();
  }
}
