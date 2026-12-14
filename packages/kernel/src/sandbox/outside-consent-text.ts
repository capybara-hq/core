import type { OutsideSandboxConsentRefusal } from "@capybara-hq/plugin-sdk";

/** Device reports are untrusted. Only the refusal code selects a kernel message. */
export function outsideSandboxConsentText(r: OutsideSandboxConsentRefusal): string {
  const why =
    r.reason === "unreadable"
      ? "The device program cannot read its local consent settings."
      : "The owner has disabled commands outside the sandbox on this computer.";
  return `${why} Nothing ran. Ask the owner to check the setting on the computer or continue inside the sandbox. Do not retry in a loop.`;
}
