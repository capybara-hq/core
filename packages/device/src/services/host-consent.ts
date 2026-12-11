import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import type { ConsentStore } from "../consent/consent-store.js";
import type { Dialog, DialogAnswer } from "../consent/dialog.js";
import type { PromptsQueue } from "../consent/prompts-queue.js";
import type { DialogQuestion, DialogService } from "../consent/texts.js";

export { SERVICE_DIGEST_RE as HOST_DIGEST_RE } from "../consent/consent-store.js";

/** Why a host start is refused for consent (`consent_needed`'s `reason`). */
export type HostConsentReason = "never" | "not-now" | "timeout" | "changed" | "revoked";

/**
 * A host service the owner has not allowed on this machine with these files (`consent_needed`):
 * `reason` says why, `prompt` names the question a headless machine queued for `capybara-device
 * prompts allow <id>`.
 */
export class HostConsentNeededError extends Error {
  constructor(
    readonly key: string,
    readonly digest: string,
    readonly reason: HostConsentReason,
    readonly prompt?: string,
  ) {
    super(hostConsentMessage(key, digest, reason, prompt));
    this.name = "HostConsentNeededError";
  }
}

function hostConsentMessage(
  key: string,
  digest: string,
  reason: HostConsentReason,
  prompt: string | undefined,
): string {
  const head = `The host service ${key} is not allowed on this machine with these files (${digest})`;
  if (reason === "never")
    return `${head}: its owner chose not to be asked again; on the machine run capybara-device services enable`;
  if (prompt !== undefined)
    return `${head}: the machine has no display, so the question waits there; run capybara-device prompts allow ${prompt}`;
  if (reason === "timeout")
    return `${head}: nobody answered the dialog on the machine in time; try again when its owner is there`;
  if (reason === "changed")
    return `${head}: the owner allowed other files of it; send the allowed files or start it again to ask`;
  if (reason === "revoked")
    return `${head}: its owner turned host services off or revoked it on the machine; start it again to ask`;
  return `${head}: its owner answered Not now in the dialog on the machine`;
}

const reasonOf = (a: DialogAnswer): HostConsentReason =>
  a === "never" ? "never" : a === "timeout" ? "timeout" : "not-now";

/**
 * The host-service view of the machine consent (device model spec §6.1, local agents spec Part 1):
 * admission of a host start with its dialogs, and whether a running one still holds. It depends
 * only on the consent's `hostServices` switch and the per-service approvals.
 */
export class HostConsent {
  /** One dialog at a time: a second request waits, then reads what the first one's answer set. */
  private dialogs: Promise<unknown> = Promise.resolve();

  constructor(
    readonly store: ConsentStore,
    private readonly o: { dialog?: () => Dialog | undefined; queue?: PromptsQueue } = {},
  ) {}

  /** Whether `id` may run with the files of `digest` now (false on any doubt). */
  holds(id: string, digest: string | undefined): boolean {
    return this.store.holds(id, digest);
  }

  /**
   * Admits a host start of `service` (its id and the digest of its files), in order:
   * `hostServices` never refuses without a dialog; off shows the combined dialog; then the
   * per-service approval of exactly this digest, asked again (worded "updated") for another
   * digest; a headless machine refuses naming the queued prompt. Allow writes the consent, Don't
   * ask again sets `hostServices` to never, Not now and no answer refuse.
   * Throws {@link HostConsentNeededError}, or `SandboxScopeDeniedError` on a consent file it
   * cannot trust.
   */
  async admit(service: DialogService): Promise<void> {
    if (this.decided(service)) return;
    const run = this.dialogs.then(() => this.ask(service));
    this.dialogs = run.catch(() => {});
    await run;
  }

  /** True when admitted without a question; throws when refused without one. */
  private decided(service: DialogService): boolean {
    const c = this.readConsent();
    if (c.hostServices === "never")
      throw new HostConsentNeededError(service.id, service.digest, "never");
    return (
      c.hostServices === "on" &&
      c.services.some((s) => s.id === service.id && s.digest === service.digest)
    );
  }

  private async ask(service: DialogService): Promise<void> {
    // read again: the dialog before this one may have answered it
    if (this.decided(service)) return;
    const c = this.readConsent();
    const q: DialogQuestion =
      c.hostServices === "off"
        ? { kind: "host-services", service }
        : {
            kind: "service",
            service,
            updated: c.services.some((s) => s.id === service.id),
          };
    const dialog = this.o.dialog?.();
    if (!dialog) throw new HostConsentNeededError(service.id, service.digest, "not-now");
    const { answer, prompt } = await dialog.ask(q);
    if (answer === "allow") {
      if (q.kind === "host-services") this.store.set("hostServices", "on");
      this.store.allowService(service.id, service.digest);
      return;
    }
    if (answer === "never") this.store.set("hostServices", "never");
    throw new HostConsentNeededError(service.id, service.digest, reasonOf(answer), prompt);
  }

  /**
   * Why the consent does not hold for `id` with `digest`, for a refusal without a dialog: never,
   * another digest approved (changed), or no approval or host services off (revoked).
   */
  refusal(id: string, digest: string): HostConsentReason {
    let c: ReturnType<ConsentStore["read"]>;
    try {
      c = this.store.read();
    } catch {
      return "revoked";
    }
    if (c.hostServices === "never") return "never";
    const approved = c.services.find((s) => s.id === id);
    return c.hostServices === "on" && approved && approved.digest !== digest
      ? "changed"
      : "revoked";
  }

  /**
   * The consent to one host service for `service.consent`: whether it is approved (with any files)
   * while host services are on, and the digest a queued prompt waits with.
   */
  status(id: string): { allowed: boolean; pendingDigest?: string } {
    const c = this.readConsent();
    const pending = this.o.queue?.pendingDigest(id);
    return {
      allowed: c.hostServices === "on" && c.services.some((s) => s.id === id),
      ...(pending !== undefined && { pendingDigest: pending }),
    };
  }

  private readConsent() {
    try {
      return this.store.read();
    } catch (error) {
      throw new SandboxScopeDeniedError((error as Error).message);
    }
  }
}
