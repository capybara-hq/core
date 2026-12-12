import {
  type OutsideSandboxConsentReason,
  outsideSandboxConsentMessage,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import type { ConsentStore } from "./consent-store.js";
import type { Dialog, DialogResult } from "./dialog.js";
import type { DialogBudget } from "./dialog-budget.js";
import type { PromptsQueue } from "./prompts-queue.js";

/** Why an approved outside-sandbox call was refused on the machine. */
export type OutsideSandboxReason = OutsideSandboxConsentReason;

/**
 * An approved call to run outside the sandbox that this machine's owner has not allowed (yet). It
 * crosses the wire as a scope denial (it keeps that error's name, so the protocol's `denied` kind
 * carries it) whose message starts with the SDK's machine-readable head
 * (`outsideSandboxConsentMessage`): `outside_sandbox_refused` when the owner chose never (or the
 * consent file cannot be trusted), `consent_needed` while the question is open (not now, no answer
 * in time, the dialog budget spent, or an Allow that came after the call's admission deadline: the
 * switch is on, the call is to be retried). The kernel reads only the head and writes its own text.
 */
export class OutsideSandboxRefusedError extends SandboxScopeDeniedError {
  readonly code: "outside_sandbox_refused" | "consent_needed";
  constructor(
    readonly reason: OutsideSandboxReason,
    readonly prompt?: string,
    /** Appended for a question still open, on a machine with pinned keys (`KEY_ALLOW_HINT`). */
    hint?: string,
  ) {
    super(
      outsideSandboxConsentMessage(
        { reason, ...(prompt !== undefined && { prompt }) },
        outsideMessage(reason, prompt) +
          (hint !== undefined &&
          reason !== "never" &&
          reason !== "unreadable" &&
          reason !== "allowed-late"
            ? ` ${hint}`
            : ""),
      ),
    );
    this.code =
      reason === "never" || reason === "unreadable" ? "outside_sandbox_refused" : "consent_needed";
  }
}

function outsideMessage(reason: OutsideSandboxReason, prompt: string | undefined): string {
  if (reason === "allowed-late")
    return "The owner allowed running outside the sandbox after the call's deadline; retry the call.";
  const head = "This machine's owner has not allowed running commands outside the sandbox";
  if (reason === "never") return `${head}: they chose not to be asked again on this machine`;
  if (prompt !== undefined)
    return `${head}: nobody answered the question on the machine, so it waits there as prompt ${prompt} (capybara-device prompts allow ${prompt})`;
  if (reason === "rate_limited")
    return `${head}: the machine showed as many consent dialogs as it may for now`;
  if (reason === "timeout")
    return `${head}: nobody answered the dialog on the machine before the call's deadline`;
  if (reason === "unreadable") return `${head}: its consent file cannot be read`;
  return `${head}: they answered Not now in the dialog on the machine`;
}

/**
 * How long a question queued for `capybara-device prompts` (no display, or a dialog nobody
 * answered) refuses the next calls naming it, without another dialog, while it still waits: the
 * same window as a host service's refusal (`HOST_CONSENT_DECLINED_MS`).
 */
export const OUTSIDE_QUEUED_MS = 5 * 60_000;

/** How long before the call's admission deadline the gate stops waiting for the dialog. */
export const OUTSIDE_DIALOG_MARGIN_MS = 2_000;

/**
 * The owner's consent gate in front of every approved outside-sandbox call (device model spec
 * §6.1, phase 1): `on` runs; `never` refuses without a dialog; `off` shows the system dialog
 * ("Allow Capybara to run commands you approve in conversations outside the sandbox on this
 * computer?"): Allow turns it on, Don't ask again sets `never`, Not now refuses. One dialog at a
 * time: a call that comes while one is open waits for the same answer. Each call waits at most
 * until its admission deadline (`admitBeforeMs`, less {@link OUTSIDE_DIALOG_MARGIN_MS}); then it is
 * refused (`timeout`) while the dialog stays open, and the answer, when it comes, is still stored.
 * An Allow that arrives after the call's deadline turns the switch on and refuses the call, to be
 * retried. An aborted call stops waiting (with the signal's reason). The machine's dialog
 * budget bounds the dialogs. A question queued for `capybara-device prompts` (no display, or a
 * dialog nobody answered) refuses the next calls with `timeout` naming the same prompt, without
 * another dialog, while it waits and for at most {@link OUTSIDE_QUEUED_MS}; once it is answered or
 * gone, the next call asks afresh. The gate returns only when the call may run, so nothing reaches
 * the worker without it.
 */
export function outsideSandboxGate(o: {
  consent: ConsentStore;
  dialog: () => Dialog;
  budget: DialogBudget;
  /** The prompts queue, to tell whether a queued question still waits. */
  queue?: PromptsQueue;
  /** The clock (default `Date.now`); a test seam. */
  now?: () => number;
  /** `KEY_ALLOW_HINT` on a machine with pinned keys (the question can be answered remotely). */
  keysHint?: () => string | undefined;
}): (scope: { admitBeforeMs: number }, signal?: AbortSignal) => Promise<void> {
  const now = o.now ?? Date.now;
  const refused = (reason: OutsideSandboxReason, prompt?: string) => {
    let hint: string | undefined;
    try {
      hint = o.keysHint?.();
    } catch {
      hint = undefined;
    }
    return new OutsideSandboxRefusedError(reason, prompt, hint);
  };
  /** The dialog open now, shared by every call that waits for it. */
  let open: Promise<DialogResult> | undefined;
  /** The question last queued for `capybara-device prompts`, while it refuses without a dialog. */
  let queued: { prompt: string; until: number } | undefined;
  /** Whether the queued prompt `id` still waits (true when the queue cannot be read). */
  const waits = (id: string): boolean => {
    if (!o.queue) return true;
    try {
      return o.queue.find(id) !== undefined;
    } catch {
      return true;
    }
  };
  const state = () => {
    try {
      return o.consent.readFile().outsideSandbox;
    } catch {
      throw refused("unreadable");
    }
  };
  const decided = (): boolean => {
    const s = state();
    if (s === "never") throw refused("never");
    return s === "on";
  };
  /** Opens the dialog; its answer is stored whenever it comes, whoever still waits for it. */
  const ask = (): Promise<DialogResult> => {
    const answer = o
      .dialog()
      .ask({ kind: "outside-sandbox" })
      .then((r) => {
        if (r.answer === "allow") o.consent.set("outsideSandbox", "on");
        else if (r.answer === "never") o.consent.set("outsideSandbox", "never");
        queued =
          r.answer === "timeout" && r.prompt !== undefined
            ? { prompt: r.prompt, until: now() + OUTSIDE_QUEUED_MS }
            : undefined;
        return r;
      })
      .finally(() => {
        if (open === answer) open = undefined;
      });
    open = answer;
    return answer;
  };
  return async (scope, signal) => {
    signal?.throwIfAborted();
    if (decided()) return;
    // a question waiting in the prompts queue is answered there, not in another dialog
    if (queued && (queued.until <= now() || !waits(queued.prompt))) queued = undefined;
    if (queued) throw refused("timeout", queued.prompt);
    const deadline = scope.admitBeforeMs - OUTSIDE_DIALOG_MARGIN_MS;
    if (deadline <= now()) throw refused("timeout");
    let pending = open;
    if (!pending) {
      if (!o.budget.take()) throw refused("rate_limited");
      pending = ask();
    }
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), Math.max(0, deadline - now()));
      // the deadline alone keeps no process alive
      timer.unref();
    });
    // an aborted call stops waiting (the dialog stays open and its answer is still stored)
    const aborted = new Promise<never>((_, reject) => {
      if (!signal) return;
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    let result: DialogResult | "late";
    try {
      result = await Promise.race([pending, late, aborted]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    // the dialog stays open past this call's deadline: its answer is still stored when it comes
    if (result === "late") throw refused("timeout");
    if (result.answer === "allow") {
      if (now() >= deadline) throw refused("allowed-late");
      return;
    }
    if (result.answer === "never") throw refused("never");
    throw refused(result.answer === "timeout" ? "timeout" : "not-now", result.prompt);
  };
}
