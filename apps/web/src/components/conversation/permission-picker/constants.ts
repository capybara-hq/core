import type { IconName } from "@capybara-hq/design";
import type { ConversationEvent } from "../../../lib/conversations";
import type {
  PermissionPreview,
  PermissionProfile,
  PermissionSelection,
} from "../../../lib/permissions";
import type { GrantInput } from "../../../lib/query/owner";

/**
 * The conversation permission profiles (permission profiles spec, "UI outline"): three rows with
 * an icon, an explanation and the checkmark, all in the same neutral colors (Auto has no
 * accent of its own), in this order; Approve for me is the default.
 */
export const PERMISSION_PROFILES: readonly PermissionProfile[] = [
  "request-approval",
  "approve-for-me",
  "full-access",
];
export const DEFAULT_PERMISSION_PROFILE: PermissionProfile = "approve-for-me";

export const ICON: Record<PermissionProfile, IconName> = {
  "request-approval": "hand",
  "approve-for-me": "shield-check",
  "full-access": "lock-open",
};

/** A profile's message key under `chat.permission.profile` / `.description`. */
export const PROFILE_KEY: Record<
  PermissionProfile,
  "requestApproval" | "approveForMe" | "fullAccess"
> = {
  "request-approval": "requestApproval",
  "approve-for-me": "approveForMe",
  "full-access": "fullAccess",
};

/** The model-purposes settings where an org admin sets the review model. */
export const REVIEW_MODEL_SETTINGS = "/capabilities/models?tab=purposes";

export type Reason = "checking" | "checkFailed" | "pendingStop" | "pending";

export type Consent = { deviceId: string; project: string | null; scopeRevision: string };

/** `noDevice`: Auto confirmed for a conversation without a device (no consent row exists). */
export type Choice = {
  grant?: GrantInput;
  profile: PermissionProfile;
  consent?: Consent;
  noDevice?: true;
};

export type PermissionChoiceInput = {
  orgId: string;
  /** The selected device (undefined: none; no preview is read; Auto then asks the device-less question). */
  deviceId: string | undefined;
  /** The selected project on that device (undefined: free mode). */
  project: string | undefined;
  /**
   * The device's display name, for the Auto confirmation; undefined while it is not known
   * (Auto then waits, as for the device check: the dialog never names a device "—").
   */
  deviceLabel: string | undefined;
  /**
   * An existing conversation's revision on display and whether its picker may be used now: an
   * open Auto dialog closes for good when either changes (it never comes back by itself).
   */
  revision?: number;
  editable?: boolean;
  /** A new conversation's choice governs its first operation; an existing one's new operations. */
  context: "new" | "existing";
  /**
   * The starting choice (an existing conversation's recorded profile). A recorded Auto is
   * the current state only: it carries no consent, so it yields no selection until the person
   * chooses again (Auto only through the dialog).
   */
  initial?: PermissionProfile;
  allowedProfiles?: readonly PermissionProfile[];
  /**
   * The scope facts the choice is about, when the caller already holds them (an existing
   * conversation's authoritative view): no preview is read then.
   */
  preview?: { data: PermissionPreview | undefined; failed: boolean };
  /**
   * An existing conversation's edit: each new choice (Auto only after its confirmation) goes here
   * instead of into local state; the shown value stays `initial` until the authoritative read.
   */
  ownerDevice?: boolean;
  conversationId?: string;
  grantMissing?: boolean;
  onChange?(selection: PermissionSelection, grant?: GrantInput, droppedNote?: string): void;
  /**
   * The Auto consent the kernel holds for this conversation (its device and scope
   * revision): choosing Auto again for that same scope needs no confirmation.
   */
  consentScope?: { deviceId: string; scopeRevision: string } | null;
};

/**
 * The profile the log last recorded (`permission_profile_changed`; revision 0 is the first
 * message's choice), for the owner while the authoritative read loads. Undefined: none in the log.
 */
export function recordedProfile(
  events: readonly ConversationEvent[] | undefined,
): PermissionProfile | undefined {
  let found: PermissionProfile | undefined;
  for (const e of events ?? [])
    if (e.type === "permission_profile_changed") found = e.payload.newProfile;
  return found;
}

/**
 * Why a profile cannot be chosen yet (undefined: it can). Every profile is offered whatever the
 * device supports (profiles govern every approval); only Auto on a device waits while the device
 * is checked or when the check failed, because its confirmation names what the device may grant.
 */
export function unavailableReasons(
  deviceId: string | undefined,
  preview: { data: PermissionPreview | undefined; failed: boolean },
): Record<PermissionProfile, Reason | undefined> {
  const none = { "request-approval": undefined, "approve-for-me": undefined } as const;
  if (deviceId === undefined) return { ...none, "full-access": undefined };
  const p = preview.data;
  if (p === undefined || p.deviceId !== deviceId)
    return { ...none, "full-access": preview.failed ? "checkFailed" : "checking" };
  return { ...none, "full-access": undefined };
}

/**
 * The one line at the top of the mode menu when the device's device tools cannot run (the profiles
 * stay selectable): the sandbox plugin that needs an update, or the runtime that cannot enforce
 * its sandbox. Built from the kernel's cause, never from provider-written text.
 */
export function pickerNotice(
  preview: PermissionPreview | undefined,
  t: (key: "notice.providerOutdated" | "notice.runtime", values?: Record<string, string>) => string,
): string | undefined {
  const a = preview?.availability;
  if (a === undefined || a.state !== "unsupported") return undefined;
  if (a.cause.kind === "provider-outdated")
    return t("notice.providerOutdated", { plugin: a.cause.plugin, version: a.cause.version });
  return t("notice.runtime");
}

/**
 * Whether the Auto confirmation names running outside the sandbox: exactly when the consent the
 * kernel records for this scope covers it (`consentReach`), whatever the runtime's state now. On a
 * device with an owner that reach is its owner's rules (the machine's consent), never a platform
 * or org ceiling: `outsideSandboxCeiling` is not read.
 */
export function fullAccessReachesOutside(p: PermissionPreview): boolean {
  return p.consentReach.outsideSandbox;
}

/**
 * The Auto confirmation's main sentence for a device. On a device with an owner it names what
 * its rules let a delegation cover and the separate opt-in for commands outside the sandbox;
 * elsewhere it names the crossings the consent reach covers.
 */
export function fullAccessBody(
  p: PermissionPreview,
  t: (
    key: "full.body" | "full.bodyOwner" | "full.outside" | "full.outsideOwner",
    values?: Record<string, string>,
  ) => string,
): string {
  const outside = fullAccessReachesOutside(p);
  if (p.owner === true) {
    return t("full.bodyOwner", { outside: outside ? t("full.outsideOwner") : "" });
  }
  return t("full.body", { outside: outside ? t("full.outside") : "" });
}

export function resolveItemReason(
  profile: PermissionProfile,
  ownerDevice: boolean | undefined,
  grantReason: Reason | undefined,
  reasons: Record<PermissionProfile, Reason | undefined>,
): Reason | undefined {
  if (ownerDevice && profile !== "request-approval") {
    if (grantReason === "pendingStop" || grantReason === "pending") return grantReason;
    return reasons["full-access"] ?? grantReason;
  }
  return reasons[profile];
}

export function resolveSelectedPermission(
  choice: Choice,
  deviceId: string | undefined,
): PermissionSelection | null {
  if (choice.profile !== "full-access") return { profile: choice.profile };
  if (choice.consent !== undefined) {
    return { profile: "full-access", consentScopeRevision: choice.consent.scopeRevision };
  }
  if (choice.noDevice === true && deviceId === undefined) {
    return { profile: "full-access" };
  }
  return null;
}

export function isConsentMatching(
  consented: Consent | null,
  consentScope: { deviceId: string; scopeRevision: string } | null | undefined,
  shown: PermissionPreview,
): boolean {
  const held = consented ?? consentScope;
  if (held == null) return false;
  if (held.deviceId !== shown.deviceId || held.scopeRevision !== shown.scopeRevision) return false;
  return consented === null || consented.project === shown.project;
}
