import { outsideSandboxConsentMessage, SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import type { ConsentStore } from "./consent-store.js";
export function outsideSandboxGate(store: ConsentStore) {
  return async () => {
    let allowed: boolean;
    try {
      allowed = store.read().outsideSandbox;
    } catch {
      throw new SandboxScopeDeniedError(
        outsideSandboxConsentMessage({ reason: "unreadable" }, "Cannot read the local ceiling."),
      );
    }
    if (!allowed)
      throw new SandboxScopeDeniedError(
        outsideSandboxConsentMessage(
          { reason: "disabled" },
          "Enable outside-sandbox execution locally first.",
        ),
      );
  };
}
