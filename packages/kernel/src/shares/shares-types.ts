import { type ExpressionBuilder, sql } from "kysely";
import type { KernelDatabase } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import type { BlobRef } from "../files/blobs.service.js";
import type { ExternalSharingState } from "./settings.js";

/**
 * `live`: opens now. `suspended`: not revoked or expired, but it does not open now: an external
 * share while external sharing is off for the org, or its creator lost access to the file.
 */
export type ShareState = "live" | "expired" | "revoked" | "suspended";

export interface ShareView {
  id: string;
  code: string;
  /**
   * The absolute link people open, `<http.publicUrl>/s/<code>`; null when `http.publicUrl` is not
   * set (the web builds it from its own origin then).
   */
  url: string | null;
  audience: "internal" | "external";
  conversationId: string | null;
  fileId: string;
  sourcePath: string | null;
  name: string;
  contentType: string;
  size: number;
  generation: number;
  createdBy: { id: string; displayName: string; avatarUrl: string | null };
  createdAt: string;
  expiresAt: string | null;
  lastOpenedAt: string | null;
  state: ShareState;
  revokedAt: string | null;
  revokeReason: string | null;
  /**
   * The creator has a newer ready version of the snapshot's file (same source conversation and
   * `sourcePath`; refresh offered). In the per-file lists only a version whose bytes are still
   * stored counts; in the org and personal lists the file rows alone decide (no storage reads).
   */
  newerVersion: boolean;
}

/** What the share dialog may offer: the effective external switch and the expiry maximum. */
export interface SharePolicy {
  external: ExternalSharingState;
  maxExpiryDays: number;
}

/** Who acts: a personal token's id for the audit, and the Platform tool's audit detail. */
export interface ShareActor {
  tokenId?: string | undefined;
  auditDetail?: Record<string, unknown> | undefined;
}

/** The file a share snapshots: its row and its blob (read after the viewer's checks). */
export interface ShareSource {
  id: string;
  name: string;
  contentType: string;
  /** The version group of a delivered file; null for an upload. */
  sourcePath: string | null;
  blob: BlobRef;
}

/** What next-version lookup needs of a share. */
export interface ShareAnchor {
  id: string;
  file_id: string;
  source_file_id: string | null;
  source_path: string | null;
  conversation_id: string | null;
  created_by: string;
}

/** Revoked or expired shares stay in the lists this long (the "recent" section). */
export const SHARE_RECENT_DAYS = 7;
/** The most shares one list returns (newest first). */
export const SHARES_LIST_MAX = 500;
/** Attempts at a unique code before giving up (a collision is ~2^-59 per pair). */
export const CODE_ATTEMPTS = 3;
/** The refresh lock's lifetime without renewal. */
export const REFRESH_LOCK_TTL_MS = 30_000;
/** How long a refresh waits for another refresh of the same share. */
export const REFRESH_LOCK_WAIT_MS = 10_000;

export const notFound = () => new ApiError("share.not_found", "Share not found");
export const fileUnavailable = (
  message = "The file is no longer available, so it cannot be shared",
) => new ApiError("share.file_unavailable", message);
export const conversationNotFound = () =>
  new ApiError("conversation.not_found", "Conversation not found");
export const fileNotFound = () => new ApiError("file.not_found", "File not found");
export const guestCannotShare = () =>
  new ApiError(
    "member.anonymous_guest",
    "The anonymous guest of an organization cannot share files: sign in with your own account to share a file",
  );

export const externalNotAllowed = (state: ExternalSharingState): ApiError =>
  new ApiError(
    "share.external_not_allowed",
    state === "platform_denied"
      ? "External sharing is not allowed on this platform; a super admin must allow it first, then an org admin must turn it on in the organization settings."
      : "External sharing is off in this organization; an org admin can turn it on in the organization settings.",
  );

export const expiryTooLong = (max: number): ApiError =>
  new ApiError(
    "share.expiry_too_long",
    `An external share must expire within ${max} day${max === 1 ? "" : "s"}; pick a shorter expiry.`,
  );

/** Whether `e` is the unique violation of `file_shares.code`. */
export const isCodeConflict = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { code?: unknown }).code === "23505" &&
  (e as { constraint?: unknown }).constraint === "file_shares_code_key";

/** Not expired now (never-expiring included). */
export const notExpired = (eb: ExpressionBuilder<KernelDatabase, "file_shares">) =>
  eb.or([eb("expires_at", "is", null), eb("expires_at", ">", sql<Date>`now()`)]);

export const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export function resolveShareState(
  row: {
    revoked_at: Date | null;
    expired: boolean | number;
    creator_ok: boolean | number;
    source_ok: boolean | number;
    audience: "internal" | "external";
  },
  external: ExternalSharingState,
): ShareState {
  if (row.revoked_at !== null) return "revoked";
  if (row.expired) return "expired";
  if (!row.creator_ok || !row.source_ok) return "suspended";
  if (row.audience === "external" && external !== "allowed") return "suspended";
  return "live";
}
