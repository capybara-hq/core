export type ExternalNoticeCode =
  | "allow_declined"
  | "allow_expired"
  | "answer_uncertain"
  | "mode_change_required"
  | "version_unverified"
  | "version_unknown"
  | "version_newer"
  | "no_usable_options"
  | "approval_unavailable"
  | "approval_in_full_access"
  | "mode_changed"
  | "settings_not_applied"
  | "output_limit"
  | "binary_changed";
export type ExternalTurnFailureCode =
  | "mode_rejected"
  | "invalid_config"
  | "not_logged_in"
  | "subscription_required"
  | "network"
  | "quota"
  | "rate_limit"
  | "policy"
  | "host_consent_missing"
  | "resume_failed"
  | "invalid_cwd"
  | "other"
  | "not_installed"
  | "outdated"
  | "identity_mismatch"
  | "process_exited"
  | "stopped"
  | "target_unavailable"
  | "start_failed";

export interface ExternalRequestOption {
  id: string;
  label: { zh: string; en: string };
  answer?: { decision: "allow" | "allow-session" | "deny" | "cancel" | "choice" };
}

/** Why a local agent closed its request without an answer (`external_request_closed`). */
export type ExternalRequestCloseReason =
  | "cancelled"
  | "expired"
  | "superseded"
  | "restarted"
  | "stopped"
  | "turn_ended";

export type ExternalReviewScope = "once" | "turn" | "session";

export interface ExternalReview {
  complete: boolean;
  reason: string | null;
  digest: string | null;
  missing: string[];
  scopes: Record<string, ExternalReviewScope>;
  /** Present only on the owner's exact pending event read. */
  text?: string | null;
}
