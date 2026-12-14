import type { ConsentStore } from "../consent/consent-store.js";
export const HOST_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export type HostConsentReason = "disabled" | "unreadable";
export class HostConsentNeededError extends Error {
  constructor(
    readonly key: string,
    readonly digest: string,
    readonly reason: HostConsentReason,
  ) {
    super("Host services must be enabled locally on this computer.");
  }
}
export class HostConsent {
  constructor(readonly store: ConsentStore) {}
  binding() {
    try {
      return this.store.binding("hostServices");
    } catch {
      return undefined;
    }
  }
  refusal(): HostConsentReason | undefined {
    try {
      return this.store.read().hostServices ? undefined : "disabled";
    } catch {
      return "unreadable";
    }
  }
}
