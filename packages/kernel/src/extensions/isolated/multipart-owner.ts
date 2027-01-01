import { channel } from "node:diagnostics_channel";
import type { Logger } from "@capybara-hq/plugin-sdk";
import { untilAborted } from "../../until-aborted.js";
import type { CleanupReservation } from "../storage-cleanup-policy.js";
import { CleanupGuard, type CleanupOwners } from "./cleanup-guard.js";
import { ReservedMultipart } from "./reserved-multipart.js";

export const storageDiagnostics = channel("capybara.isolation.storage");
let sequence = 0;
type Pair = ConstructorParameters<typeof ReservedMultipart>;
type Binding = { live(): boolean; stop(): void };

/** One registered owner, from before dispatch through local socket close and PG release.
 * Drop the binding synchronously on transfer. Only the fixed pair can perform cleanup. */
export class MultipartOwner {
  readonly uploadSeq = ++sequence;
  private readonly guard: CleanupGuard;
  private readonly exchange: ReservedMultipart;
  private binding: Binding | undefined;
  private creation?: Promise<string>;
  private dispatched = false;
  private handedOff = false;
  private connects = 0;
  private bound = false;
  constructor(
    owners: CleanupOwners,
    reservation: CleanupReservation,
    remaining: number,
    net: Pair[0],
    config: Pair[1],
    key: string,
    binding: Binding,
    private readonly log: Pick<Logger, "warn"> | undefined,
  ) {
    this.binding = binding;
    this.guard = new CleanupGuard(
      owners,
      reservation,
      remaining,
      () => this.binding?.live() === true,
      (phase, detail) => {
        if (phase === "create") this.dispatched = true;
        else if (phase === "delete") this.handedOff = true;
        else {
          if (phase === "connect") this.connects++;
          this.publish(phase, performance.now(), detail);
        }
      },
      () => this.binding?.stop(),
    );
    try {
      this.exchange = new ReservedMultipart(net, config, key, this.guard);
    } catch (error) {
      this.guard.finish(false);
      throw error;
    }
  }
  private publish(phase: string, atMs: number, fields?: object) {
    if (storageDiagnostics.hasSubscribers)
      storageDiagnostics.publish({
        action: "multipartCleanup",
        phase,
        atMs,
        uploadSeq: this.uploadSeq,
        ...fields,
      });
  }
  create(contentType: string) {
    this.publish("reserved", performance.now());
    this.creation = this.start(contentType);
    return this.creation;
  }
  private async start(contentType: string) {
    await this.guard.start();
    const id = await untilAborted(this.exchange.create(contentType), this.guard.signal);
    this.bound = true;
    return id;
  }
  private completing = false;
  startCompletion() {
    this.completing = true;
  }
  complete() {
    if (!this.binding) return;
    this.binding = undefined;
    void this.release().then((confirmed) => {
      if (!confirmed) this.log?.warn("Object storage multipart reservation release unconfirmed");
    });
  }
  cancel() {
    if (!this.binding) return;
    this.binding = undefined;
    const at = performance.now();
    this.guard.cancel();
    if (!this.dispatched) this.guard.fail();
    this.publish("cancel", at);
    void this.cleanup(at);
  }
  private classifyOutcome(acknowledged: boolean) {
    if (!this.dispatched) return "not_sent" as const;
    if (acknowledged) return "abort_acknowledged" as const;
    if (this.guard.expired) return "deadline_expired" as const;
    if (this.exchange.lost) return "connection_lost" as const;
    if (!this.bound) return "id_unavailable" as const;
    return this.handedOff ? ("abort_unconfirmed" as const) : ("route_refused" as const);
  }
  private classifyReason(
    releaseConfirmed: boolean,
    outcome:
      | "not_sent"
      | "abort_acknowledged"
      | "deadline_expired"
      | "connection_lost"
      | "id_unavailable"
      | "abort_unconfirmed"
      | "route_refused",
  ) {
    if (this.completing) return "completion_unconfirmed" as const;
    if (!releaseConfirmed) return "release_unconfirmed" as const;
    return outcome;
  }
  private async cleanup(cancelledAtMs: number) {
    const { guard, exchange } = this;
    let acknowledged = false;
    try {
      await this.creation;
      if (this.bound && !exchange.lost && !guard.signal.aborted)
        acknowledged = (await untilAborted(exchange.abort(), guard.signal)) === 204;
    } catch {
      // Only the bounded evidence below may leave the exchange.
    }
    const httpStatus = exchange.httpStatus;
    const outcome = this.classifyOutcome(acknowledged);
    // Abort only acknowledges the multipart ID. A concurrent Complete could
    // already have committed the object, even when DELETE returns 204.
    const releaseConfirmed = await this.release();
    const reason = this.classifyReason(releaseConfirmed, outcome);
    const at = performance.now();
    this.publish("terminal", at, {
      releaseConfirmed,
      reason,
      createDispatched: this.dispatched,
      createStep: guard.createStep,
      registrations: guard.registrations,
      ...(guard.registerMs !== undefined && { registerMs: guard.registerMs }),
      httpStatus,
      idBound: this.bound,
      claimed: guard.claimed,
      handedOff: this.handedOff,
      acknowledged,
      connectAttempts: this.connects,
      cancelledAtMs,
      elapsedMs: at - cancelledAtMs,
    });
    if (this.completing || !releaseConfirmed || (this.dispatched && !acknowledged))
      this.log?.warn("Object storage multipart cleanup failed", {
        reason,
        releaseConfirmed,
        httpStatus,
      });
  }
  private async release() {
    this.exchange.close();

    let clean = false;
    try {
      await this.guard.settle();
      clean = true;
      return true;
    } catch {
      return false;
    } finally {
      this.guard.finish(clean);
    }
  }
}
