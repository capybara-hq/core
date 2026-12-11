import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import type { ConsentStore } from "./consent-store.js";
import type { Dialog } from "./dialog.js";
import type { DialogBudget } from "./dialog-budget.js";

/** Why an approved outside-sandbox call was refused on the machine. */
export type OutsideSandboxReason = "never" | "not-now" | "timeout" | "rate_limited" | "unreadable";

/**
 * An approved call to run outside the sandbox that this machine's owner has not allowed
 * (`outside_sandbox_refused`, crossing the wire as a scope denial): the consent's
 * `outsideSandbox` is `never`, or the dialog was not answered Allow.
 */
export class OutsideSandboxRefusedError extends SandboxScopeDeniedError {
  readonly code = "outside_sandbox_refused" as const;
  constructor(
    readonly reason: OutsideSandboxReason,
    readonly prompt?: string,
  ) {
    super(`outside_sandbox_refused: ${outsideMessage(reason, prompt)}`);
    this.name = "OutsideSandboxRefusedError";
  }
}

function outsideMessage(reason: OutsideSandboxReason, prompt: string | undefined): string {
  const head = "This machine's owner has not allowed running commands outside the sandbox";
  if (reason === "never") return `${head}: they chose not to be asked again on this machine`;
  if (prompt !== undefined)
    return `${head}: the machine has no display, so the question waits there; run capybara-device prompts allow ${prompt}`;
  if (reason === "rate_limited")
    return `${head}: the machine showed as many consent dialogs as it may for now; try again in a few minutes`;
  if (reason === "timeout") return `${head}: nobody answered the dialog on the machine in time`;
  if (reason === "unreadable") return `${head}: its consent file cannot be read`;
  return `${head}: they answered Not now in the dialog on the machine`;
}

/**
 * The owner's consent gate in front of every approved outside-sandbox call (device model spec
 * §6.1, phase 1): `on` runs; `never` refuses without a dialog; `off` shows the system dialog
 * ("Allow Capybara to run commands you approve in conversations outside the sandbox on this
 * computer?"): Allow turns it on and runs, Don't ask again sets `never`, Not now or no answer
 * refuses. One dialog at a time; the machine's dialog budget bounds them. The gate returns only
 * when the call may run, so nothing reaches the worker without it.
 */
export function outsideSandboxGate(o: {
  consent: ConsentStore;
  dialog: () => Dialog;
  budget: DialogBudget;
}): () => Promise<void> {
  let queue: Promise<unknown> = Promise.resolve();
  const state = () => {
    try {
      return o.consent.readFile().outsideSandbox;
    } catch {
      throw new OutsideSandboxRefusedError("unreadable");
    }
  };
  const decided = (): boolean => {
    const s = state();
    if (s === "never") throw new OutsideSandboxRefusedError("never");
    return s === "on";
  };
  const ask = async () => {
    // read again: the dialog before this one may have answered it
    if (decided()) return;
    if (!o.budget.take()) throw new OutsideSandboxRefusedError("rate_limited");
    const { answer, prompt } = await o.dialog().ask({ kind: "outside-sandbox" });
    if (answer === "allow") {
      o.consent.set("outsideSandbox", "on");
      return;
    }
    if (answer === "never") {
      o.consent.set("outsideSandbox", "never");
      throw new OutsideSandboxRefusedError("never");
    }
    throw new OutsideSandboxRefusedError(answer === "timeout" ? "timeout" : "not-now", prompt);
  };
  return async () => {
    if (decided()) return;
    const run = queue.then(ask);
    queue = run.catch(() => {});
    await run;
  };
}
