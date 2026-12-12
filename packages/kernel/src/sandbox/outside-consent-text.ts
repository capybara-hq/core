import type { OutsideSandboxConsentRefusal } from "@capybara-hq/plugin-sdk";

/** Never retry a consent refusal in a loop: the same line ends every such text. */
const CONSENT_NO_LOOP =
  "Do not retry it in a loop: tell the user what is needed, or continue inside the sandbox meanwhile.";

/**
 * The model's text for a machine's refusal of an approved outside-sandbox call for its owner's
 * consent ({@link outsideSandboxConsentOf}): what happened, what the owner can do on the computer,
 * and what to do next. Kernel words only; the device's message is never shown.
 */
export function outsideSandboxConsentText(
  r: OutsideSandboxConsentRefusal,
  offered = false,
): string {
  const text = baseOutsideSandboxConsentText(r);
  return offered ? `${text} The user can also allow it from Capybara.` : text;
}

export function outsideConsentOffered(error: unknown): boolean {
  return (
    error instanceof Error &&
    "outsideConsentOffered" in error &&
    error.outsideConsentOffered === true
  );
}

function baseOutsideSandboxConsentText(r: OutsideSandboxConsentRefusal): string {
  const head = "The owner of this computer has not allowed running commands outside the sandbox";
  switch (r.reason) {
    case "allowed-late":
      return "The owner of this computer allowed running commands outside the sandbox, but only after this call's deadline, so nothing ran. Retry the same call once now.";
    case "never":
      return `${head}: they chose never to be asked on the computer, so nothing ran. Only they can change that, on the computer, with capybara-device outside-sandbox on. Do not call it outside the sandbox again; run it inside the sandbox, or ask the user to change the setting first.`;
    case "unreadable":
      return `${head}: the device program cannot read its consent file on the computer, so nothing ran. The owner can set it again on the computer with capybara-device outside-sandbox on (or off to be asked in a dialog). ${CONSENT_NO_LOOP}`;
    case "not-now":
      return `${head}: they answered Not now in the dialog on the computer, so nothing ran. Ask the user whether they want to allow it (the next call asks again on the computer), or continue inside the sandbox. Do not retry it in a loop.`;
    case "rate_limited":
      return `${head}: the computer has shown as many consent dialogs as it may for now, so nothing ran and no dialog was shown. The owner can allow it on the computer with capybara-device outside-sandbox on, or answer the next dialog in a few minutes. ${CONSENT_NO_LOOP}`;
    case "timeout":
      if (r.prompt !== undefined)
        return `${head} yet: nobody answered the question on the computer in time, so nothing ran. It waits there as prompt ${r.prompt}: the owner can answer it with capybara-device prompts allow ${r.prompt}, on the computer or over ssh. Tell the user, and retry the call once only after they say they allowed it. ${CONSENT_NO_LOOP}`;
      return `${head} yet: nobody answered the dialog on the computer before this call's deadline, so nothing ran. The owner can answer it on the computer (capybara-device prompts list shows the questions waiting there). Tell the user, and retry the call once only after they say they allowed it. ${CONSENT_NO_LOOP}`;
  }
}
