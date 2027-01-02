import {
  type DialInKernelFrame,
  type DialInMachineFrame,
  decodeLocalRestartKernelFrame,
  LOCAL_RESTART_MAX_FRAME_BYTES,
  type MachineConsent,
  offersLocalRestartV1,
} from "@capybara-hq/plugin-sdk";
import type { DeviceHello } from "@capybara-hq/plugin-sdk/device-protocol";
import type WebSocket from "ws";
import type { DebtKeys } from "./debt-keys.js";
import type { ServiceSupervisor } from "./services/supervisor.js";

type Hello = Extract<DialInMachineFrame, { type: "hello" }>;
type Debt = ReturnType<DebtKeys["open"]>;

/** The offer is appended after ordinary enrollment and observation have fit.
 * No reporter, provider body or older ready may create a responder. */
export class StagedRestart {
  private offered?: Pick<MachineConsent, "epoch" | "revision">;
  private respond: ReturnType<NonNullable<Debt>["ready"]>;
  private cap = 0;
  private closed = false;
  constructor(
    private readonly socket: WebSocket,
    private readonly debt: Debt,
    private readonly services: ServiceSupervisor | undefined,
    private readonly platform: NodeJS.Platform | undefined,
    private readonly signal: AbortSignal,
    private readonly current: () => boolean,
  ) {}

  hello(frame: Hello & { body: Pick<DeviceHello, "consent"> & { features?: string[] } }) {
    if (!this.services || !this.debt?.restartMachine || this.platform !== "darwin") return frame;
    const offer = {
      ...frame,
      body: {
        ...frame.body,
        features: [...(frame.body.features ?? []), "localRestartV1Placement"],
      },
    };
    if (
      !offersLocalRestartV1("device-local", offer) ||
      Buffer.byteLength(JSON.stringify(offer)) > frame.transport.maxFrameBytes
    )
      return frame;
    const { epoch, revision } = frame.body.consent;
    this.offered = { epoch, revision };
    return offer;
  }

  ready(frame: Extract<DialInKernelFrame, { type: "ready" }>, draining: boolean) {
    if (!frame.localRestartV1) {
      this.debt?.ready(frame.machineId);
      return;
    }
    const { offered, services, debt, platform } = this;
    if (
      !offered ||
      !services ||
      !debt ||
      platform !== "darwin" ||
      draining ||
      this.closed ||
      this.signal.aborted ||
      frame.machineId !== debt.restartMachine
    )
      throw Error("Restart recovery not negotiated");
    this.cap = Math.min(frame.maxFrameBytes, LOCAL_RESTART_MAX_FRAME_BYTES);
    this.respond = debt.ready(frame.machineId, {
      ...offered,
      services,
      platform,
      negotiated: true,
      sendHint: (hint) => {
        const text = JSON.stringify({ type: "restart.hint", ...hint });
        if (
          this.active() &&
          Buffer.byteLength(text) <= Math.min(this.cap, 512) &&
          this.socket.bufferedAmount < this.cap
        )
          this.socket.send(text);
      },
      signal: this.signal,
      maxBytes: this.cap,
      connectionId: frame.connectionId,
      current: () => this.active(),
    });
    if (!this.respond) throw Error("Restart enrollment unavailable");
  }

  consent(next: MachineConsent) {
    if (
      !next.hostServices ||
      next.epoch !== this.offered?.epoch ||
      next.revision !== this.offered.revision
    )
      this.close();
  }

  close() {
    this.closed = true;
    this.respond = undefined;
  }

  private active() {
    return (
      !this.closed &&
      !this.signal.aborted &&
      this.current() &&
      this.socket.readyState === this.socket.OPEN
    );
  }

  receive(text: string) {
    if (
      !this.respond ||
      !this.active() ||
      text.length > this.cap ||
      Buffer.byteLength(text) > this.cap
    )
      return false;
    const wire = Buffer.from(text);
    decodeLocalRestartKernelFrame(wire, this.cap);
    // Invoke synchronously so a cancellation can fence a scan already in flight.
    void this.respond(wire)
      .then((reply) => {
        if (reply && this.active() && this.socket.bufferedAmount < this.cap)
          this.socket.send(Buffer.from(reply).toString("utf8"));
      })
      .catch(() => this.close());
    return true;
  }
}
