import { DEVICE_ERROR_CODES } from "./errors/device-errors.js";
import { PLATFORM_ERROR_CODES } from "./errors/platform-errors.js";
import { RUNTIME_ERROR_CODES } from "./errors/runtime-errors.js";

/**
 * API error codes and their HTTP status codes. Error responses use the envelope
 * `{ error: { code, message, details? } }`: `message` is in English and UI copy looks up
 * translations by `code`.
 */
export const ERROR_CODES = {
  internal: 500,
  not_found: 404,
  validation_failed: 400,
  forbidden: 403,
  conflict: 409,
  "lock.acquire_failed": 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  "account.login_taken": 409,
  "account.not_found": 404,
  "account.last_super_admin": 409,
  "account.initial_password_unavailable": 404,
  "account.create_needs_approval": 409,
  "account.display_name_too_long": 400,
  "auth.account_disabled": 403,
  "auth.required": 401,
  "auth.embed_ticket": 401,
  "auth.token_expired": 401,
  "auth.session_revoked": 401,
  "auth.refresh_invalid": 401,
  "auth.refresh_race": 401,
  "auth.invalid_credentials": 401,
  "auth.reauth_required": 403,
  "auth.reauth_browser_required": 403,
  "auth.reauth_password_unavailable": 400,
  "auth.csrf": 403,
  "auth.rate_limited": 429,
  "auth.session_required": 403,
  "auth.password_change_required": 403,
  /** Native-app sign-in: the redirect URI is not one of `auth.appRedirectUris` (exact match). */
  "app_auth.redirect_uri_invalid": 400,
  /**
   * Native-app sign-in: the code is unknown, used, expired, for another redirect URI or verifier,
   * or its account or browser session is no longer valid; start the sign-in again.
   */
  "app_auth.code_invalid": 400,
  /** Native-app sign-in needs `http.publicUrl` (the issuer the app checks). */
  "app_auth.unavailable": 503,
  /**
   * A browser handoff start names a return scheme whose `<scheme>://auth/callback` is not in
   * `auth.appRedirectUris` (exact match), or `http.publicUrl` is not set.
   */
  "handoff.scheme_not_allowed": 400,
  /** The browser handoff ticket is unknown, expired or already used; start again in the app. */
  "handoff.invalid": 410,
  /**
   * The browser is signed in as another account than the one that started the handoff (the
   * ticket is spent); details `[{ login, displayName, email }]` of the ticket's account (`login`
   * its local login, null without one; `email` null when unset).
   */
  "handoff.account_mismatch": 403,
  "token.not_found": 404,
  "org.not_found": 404,
  "org.creation_disabled": 403,
  "org.deletion_preview_changed": 409,
  "org.slug_taken": 409,
  "org.last_owner": 409,
  "org.owner_required": 403,
  "org.sandbox_egress_not_allowed": 400,
  /** An organization policy change would widen access without interactive authorization. */
  "org.network_not_allowed": 400,
  "org.security_ceiling_not_allowed": 400,
  "org.security_widening_not_allowed": 403,
  "org.security_revision_conflict": 409,
  "retention.confirmation_required": 409,
  "org.security_confirmation_required": 409,
  "org.permission_profile_not_allowed": 400,
  /** The org's default device provider names an extension that is not a `device-provider@2` provider on in the org. */
  "org.device_provider_not_available": 400,
  /** An org network allowance entry that is malformed, names a link-local address, or is over the cap. */
  "org.network_allowance_invalid": 400,
  "org.network_allowance_not_found": 404,
  /** Adding an org network allowance through an API token or the Platform tool (a person widens). */
  "org.network_allowance_widen_not_allowed": 400,
  /**
   * The org turned external sharing on where the platform denies it, or through an API token or
   * the Platform tool (only a person turns it on).
   */
  "org.external_sharing_not_allowed": 400,
  /** Members' channel connections turned on through an API token or the Platform tool. */
  "org.member_channels_not_allowed": 400,
  /** An org's navigation setting puts more than 3 plugin pages in the primary navigation. */
  "org_settings.nav_primary_limit": 400,
  /** A deployment setting set in the startup config (file, Nacos or env): read-only in the admin console. */
  "deployment.setting_readonly": 409,
  /** Only an interactive super admin may widen platform public access. */
  "deployment.network_not_allowed": 400,
  "deployment.security_widen_not_allowed": 400,
  /** An org's sandbox size override above the platform maxima (`sandbox.limits.maxCpu`, `maxMemoryMb`). */
  "deployment.sandbox_limit_above_maximum": 400,
  /** Allowing external sharing at the platform level through an API token or the Platform tool. */
  "deployment.external_sharing_not_allowed": 400,
  /**
   * Raising the share expiry maximum or adding a CDN allowlist origin through an API token or the
   * Platform tool (only lowering and removing).
   */
  "deployment.sharing_widen_not_allowed": 400,
  "deployment.publisher_policy_requires_session": 403,
  /** No live share with this code (unknown, revoked, expired, or its creator lost access). */
  "share.not_found": 404,
  /** An internal share opened without a session: sign in as a member of its org. */
  "share.sign_in_required": 401,
  /** An external share where external sharing is not allowed for the org now. */
  "share.external_not_allowed": 403,
  /** A share expiry beyond the platform's maximum (or no expiry on an external share). */
  "share.expiry_too_long": 400,
  /** The file to share is gone (removed) or its snapshot cannot be made (upload mismatch). */
  "share.file_unavailable": 410,
  "member.not_found": 404,
  "member.already_exists": 409,
  "member.anonymous_guest": 409,
  /** A Platform member operation aimed at the actor's own membership (spec §7.2: never offered). */
  "member.self": 403,
  /** A Platform member operation touching an owner or granting owner (spec §7.2). */
  "member.owner_untouchable": 403,
  /** A Platform member operation raising someone above the actor's own role (spec §7.2). */
  "member.role_above_actor": 403,
  "invitation.invalid": 404,
  "invitation.expired": 410,
  "invitation.used": 409,
  /** `orgs.invite` outside an approved Platform call: its link could never be shown. */
  "invitation.create_needs_approval": 409,
  /** No invitation link to show: read already, expired, or not a call the reader approved. */
  "invitation.link_unavailable": 404,
  ...PLATFORM_ERROR_CODES,
  ...RUNTIME_ERROR_CODES,
  ...DEVICE_ERROR_CODES,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** API error thrown by application code; translated into an error envelope by the HTTP error filter. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ApiError";
  }

  get status(): number {
    return ERROR_CODES[this.code];
  }
}

/** Builds the response body of an API error envelope. */
export function errorBody(
  code: ErrorCode,
  message: string,
  details?: unknown[],
): { error: { code: ErrorCode; message: string; details?: unknown[] } } {
  return { error: { code, message, ...(details !== undefined && { details }) } };
}
