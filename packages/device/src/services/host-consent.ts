import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import { ConsentFullError, type ConsentStore } from "../consent/consent-store.js";
import type { Dialog } from "../consent/dialog.js";
import { DialogBudget } from "../consent/dialog-budget.js";
import type { PromptsQueue } from "../consent/prompts-queue.js";
import type { DialogQuestion, DialogService } from "../consent/texts.js";

export { SERVICE_DIGEST_RE as HOST_DIGEST_RE } from "../consent/consent-store.js";

/**
 * How long a Not now or an unanswered dialog for one service, files digest and entry is remembered.
 * A repeat is refused (`declined`) without another dialog and names the queued prompt, if any.
 * Other files or entries ask afresh within the dialog budget.
 */
export const HOST_CONSENT_DECLINED_MS = 5 * 60_000;

/**
 * Why a host start is refused for consent (`consent_needed`'s `reason`): the owner chose never,
 * answered Not now, did not answer, is still being asked, declined a moment ago, approved other
 * files, or revoked it. The approvals may also be full, or the machine may have used its dialog
 * budget for now (`rate_limited`).
 */
export type HostConsentReason =
  | "never"
  | "not-now"
  | "timeout"
  | "pending"
  | "declined"
  | "changed"
  | "revoked"
  | "full"
  | "rate_limited";

/** Every {@link HostConsentReason}, in the order the protocol lists them. */
export const HOST_CONSENT_REASONS: readonly HostConsentReason[] = Object.freeze([
  "never",
  "not-now",
  "timeout",
  "pending",
  "declined",
  "changed",
  "revoked",
  "full",
  "rate_limited",
]);

/**
 * A host service the owner has not allowed on this machine with these files (`consent_needed`):
 * `reason` says why, `prompt` names the question queued for `capybara-device prompts allow <id>`
 * (a headless machine, or a dialog nobody answered in time).
 */
export class HostConsentNeededError extends Error {
  constructor(
    readonly key: string,
    readonly digest: string,
    readonly reason: HostConsentReason,
    readonly prompt?: string,
    /** Appended unless only the machine can change it, on a machine with pinned keys. */
    hint?: string,
  ) {
    super(
      hostConsentMessage(key, digest, reason, prompt) +
        (hint !== undefined && reason !== "never" && reason !== "full" ? ` ${hint}` : ""),
    );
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
  if (reason === "rate_limited")
    return `${head}: the machine showed as many consent dialogs as it may for now; try again in a few minutes`;
  if (reason === "full")
    return `${head}: the machine already approves as many host services as it can; its owner revokes one with capybara-device services revoke`;
  if (prompt !== undefined)
    return `${head}: nobody answered the question on the machine, so it waits there as prompt ${prompt}; its owner answers it on the machine (in a terminal or over ssh) with capybara-device prompts allow ${prompt}`;
  if (reason === "declined")
    return `${head}: its owner declined or did not answer a moment ago; try again in a few minutes`;
  if (reason === "timeout")
    return `${head}: nobody answered on the machine in time; try again when its owner is there (they see the questions waiting there with capybara-device prompts list)`;
  if (reason === "pending")
    return `${head}: a question is still open on the machine; its owner can answer it there`;
  if (reason === "changed")
    return `${head}: the owner allowed other files of it; send the allowed files or start it again to ask`;
  if (reason === "revoked")
    return `${head}: its owner turned host services off or revoked it on the machine; start it again to ask`;
  return `${head}: its owner answered Not now in the dialog on the machine`;
}

/** The key of a consent question and any remembered refusal for it. */
export const hostConsentQuestionKey = (service: DialogService) =>
  `${service.id}\u0000${service.digest}\u0000${service.entry}`;

const sameApproval = (s: { id: string; digest: string; entry: string }, service: DialogService) =>
  s.id === service.id && s.digest === service.digest && s.entry === service.entry;

/**
 * The host-service view of the machine consent (device model spec §6.1, local agents spec Part 1):
 * admission of a host start with its dialogs, and whether a running one still holds. It depends
 * only on the consent's `hostServices` switch and the per-service approvals, each bound to the
 * files digest and the entry the owner was shown.
 */
export class HostConsent {
  /** One host-service dialog at a time. */
  private dialogs: Promise<unknown> = Promise.resolve();
  private dialogOpen = false;
  /**
   * The refusals remembered per service id, files digest and entry
   * ({@link HOST_CONSENT_DECLINED_MS}): a restart of this program may ask once more.
   */
  private readonly declined = new Map<string, { until: number; prompt?: string }>();
  private readonly now: () => number;
  private readonly budget: DialogBudget;

  constructor(
    readonly store: ConsentStore,
    private readonly o: {
      dialog?: () => Dialog | undefined;
      queue?: PromptsQueue;
      now?: () => number;
      /** The machine's dialog budget, shared with the outside-sandbox dialog. */
      budget?: DialogBudget;
      /** `KEY_ALLOW_HINT` on a machine with pinned keys (the question can be answered remotely). */
      keysHint?: () => string | undefined;
    } = {},
  ) {
    this.now = o.now ?? Date.now;
    this.budget = o.budget ?? new DialogBudget(this.now);
  }

  /** Whether `id` may run `entry` from the files of `digest` now (false on any doubt). */
  holds(id: string, digest: string | undefined, entry: string): boolean {
    return this.store.holds(id, digest, entry);
  }

  /**
   * Admits a host start of `service` (its id, the digest of its files and its entry), in order:
   * `hostServices` never refuses without a dialog; off shows the combined dialog; then the
   * per-service approval of exactly this digest and entry, asked again (worded "updated") for
   * other ones; a question queued for `capybara-device prompts` (a headless machine, or a dialog
   * nobody answered) refuses naming the prompt. Allow writes the consent, Don't ask again sets
   * `hostServices` to never and drops every queued host-service prompt, Not now and no answer
   * refuse, and the same question is then refused without a dialog for
   * {@link HOST_CONSENT_DECLINED_MS}; the machine's {@link DialogBudget} bounds the dialogs shown (`rate_limited`).
   * Throws {@link HostConsentNeededError}, or `SandboxScopeDeniedError` on a consent file it
   * cannot trust.
   */
  async admit(service: DialogService, signal: AbortSignal): Promise<void> {
    if (this.decided(service)) return;
    const run = this.dialogs.then(() => {
      signal.throwIfAborted();
      return this.ask(service);
    });
    this.dialogs = run.catch(() => {});
    await run;
  }

  /** A caller's deadline can end its wait while the owner is still being asked. */
  isAsking(): boolean {
    return this.dialogOpen;
  }

  /** True when admitted without a question; throws when refused without one. */
  private decided(service: DialogService): boolean {
    const c = this.readConsent();
    if (c.hostServices === "never") throw this.needed(service.id, service.digest, "never");
    if (c.hostServices === "on" && c.services.some((s) => sameApproval(s, service))) return true;
    const key = hostConsentQuestionKey(service);
    const refused = this.declined.get(key);
    // a refusal with a queued prompt stands only while it waits (an answered one asks afresh)
    if (refused?.prompt !== undefined && this.promptGone(refused.prompt)) this.declined.delete(key);
    else if (refused && refused.until > this.now())
      throw this.needed(service.id, service.digest, "declined", refused.prompt);
    if (refused) this.declined.delete(key);
    return false;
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
    if (!dialog) throw this.needed(service.id, service.digest, "timeout");
    // a few dialogs at a time per plugin, and per machine whatever the plugins are called
    if (!this.budget.take(service.plugin))
      throw this.needed(service.id, service.digest, "rate_limited");
    this.dialogOpen = true;
    let result: Awaited<ReturnType<Dialog["ask"]>>;
    try {
      result = await dialog.ask(q);
    } finally {
      this.dialogOpen = false;
    }
    const { answer, prompt } = result;
    if (answer === "allow") {
      // the approval first: past the limit it writes nothing and the switch stays as it was
      try {
        this.store.allowService(service.id, service.digest, service.entry);
      } catch (error) {
        if (error instanceof ConsentFullError)
          throw this.needed(service.id, service.digest, "full");
        throw error;
      }
      if (q.kind === "host-services") this.store.set("hostServices", "on");
      this.declined.delete(hostConsentQuestionKey(service));
      return;
    }
    if (answer === "never") {
      this.store.set("hostServices", "never");
      // never refuses without asking: no queued host-service question may turn it back on
      try {
        this.o.queue?.dropServices();
      } catch {
        // a queue it cannot read keeps them; prompts allow refuses while the switch is never
      }
      throw this.needed(service.id, service.digest, "never");
    }
    this.declined.set(hostConsentQuestionKey(service), {
      until: this.now() + HOST_CONSENT_DECLINED_MS,
      ...(prompt !== undefined && { prompt }),
    });
    this.pruneDeclined();
    throw this.needed(
      service.id,
      service.digest,
      answer === "timeout" ? "timeout" : "not-now",
      prompt,
    );
  }

  /** Whether the queued prompt `id` was answered (false when the queue cannot be read). */
  private promptGone(id: string): boolean {
    try {
      return this.o.queue !== undefined && this.o.queue.find(id) === undefined;
    } catch {
      return false;
    }
  }

  /** Drops expired refusals, so the memory stays bounded by recent asks. */
  private pruneDeclined(): void {
    const now = this.now();
    for (const [key, v] of this.declined) if (v.until <= now) this.declined.delete(key);
  }

  /**
   * Why the consent does not hold for `id` with `digest` and `entry`, for a refusal without a
   * dialog: never, other files or entry approved (changed), or no approval or host services off
   * (revoked).
   */
  refusal(id: string, digest: string, entry: string): HostConsentReason {
    let c: ReturnType<ConsentStore["readFile"]>;
    try {
      c = this.store.readFile();
    } catch {
      return "revoked";
    }
    if (c.hostServices === "never") return "never";
    const approved = c.services.find((s) => s.id === id);
    return c.hostServices === "on" &&
      approved &&
      (approved.digest !== digest || approved.entry !== entry)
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

  /** A refusal, with the key hint on a machine with pinned keys. */
  private needed(
    key: string,
    digest: string,
    reason: HostConsentReason,
    prompt?: string,
  ): HostConsentNeededError {
    let hint: string | undefined;
    try {
      hint = this.o.keysHint?.();
    } catch {
      hint = undefined;
    }
    return new HostConsentNeededError(key, digest, reason, prompt, hint);
  }

  private readConsent() {
    try {
      return this.store.readFile();
    } catch (error) {
      throw new SandboxScopeDeniedError((error as Error).message);
    }
  }
}
