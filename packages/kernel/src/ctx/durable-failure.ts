import { InboxError, TriggerError } from "@capybara-hq/plugin-sdk";
import { InvalidExtensionEnvelope } from "./durable-envelope.js";

export type EffectFailureCode =
  | "signature_invalid"
  | "scope_mismatch"
  | "handoff_missing"
  | "handoff_foreign"
  | "handoff_changed"
  | "org_disabled"
  | "permission_revoked"
  | "grant_unconfirmed"
  | "extension_unavailable"
  | "queue_unavailable"
  | "idempotency_conflict"
  | "recipient_invalid"
  | "trigger_invalid"
  | "delivery_failed";

export class ExtensionEffectFailure extends Error {
  constructor(
    readonly code: EffectFailureCode,
    message: string,
  ) {
    super(message);
  }
}

export function classifyEffectFailure(error: unknown): ExtensionEffectFailure {
  if (error instanceof ExtensionEffectFailure) return error;
  if (error instanceof InvalidExtensionEnvelope) {
    return new ExtensionEffectFailure("signature_invalid", "The handoff signature is invalid");
  }
  if (
    (error instanceof InboxError || error instanceof TriggerError) &&
    error.code === "org_disabled"
  ) {
    return new ExtensionEffectFailure(
      "org_disabled",
      "The extension is disabled in this organization",
    );
  }
  if (error instanceof InboxError) {
    return new ExtensionEffectFailure(
      "recipient_invalid",
      "The inbox item or its recipient is invalid",
    );
  }
  if (error instanceof TriggerError) {
    return error.code === "type_not_declared"
      ? new ExtensionEffectFailure(
          "permission_revoked",
          "The extension may no longer emit this event type",
        )
      : new ExtensionEffectFailure("trigger_invalid", "The trigger event or its cause is invalid");
  }
  return new ExtensionEffectFailure(
    "delivery_failed",
    "The kernel could not deliver the extension effect",
  );
}

export function effectFailureMessage(failure: ExtensionEffectFailure): string {
  return `${failure.code}: ${failure.message}`;
}
