"use client";

import {
  Button,
  Dialog,
  type IconName,
  type ModeMenuProps,
  type PickerProps,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "../../i18n/navigation";
import { ApiClientError } from "../../lib/api";
import type { Conversation, ConversationEvent } from "../../lib/conversations";
import { canUpdateOrg } from "../../lib/org-settings";
import {
  type PermissionPatch,
  type PermissionPreview,
  type PermissionProfile,
  type PermissionSelection,
  setConversationPermissions,
} from "../../lib/permissions";
import { retryOnMountOf } from "../../lib/query/client";
import { openWaitReads } from "../../lib/query/conversation";
import { inboxChangeKeys } from "../../lib/query/inbox";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import {
  activeGrant,
  delegationsQuery,
  type GrantInput,
  hasOldWork,
  machineQuery,
  sandboxGrant,
} from "../../lib/query/owner";
import {
  permissionKeysOfRoot,
  permissionsConfirmed,
  permissionWatermark,
  raisePermissionWatermark,
  refreshPermissionViews,
  subscribePermissionWatermarks,
} from "../../lib/query/permission-state";
import { permissionPreviewQuery, permissionsQuery } from "../../lib/query/permissions";
import { orgSettingsQuery } from "../../lib/query/settings";
import { ApiErrorDetail } from "../ApiErrorDetail";
import { scopeSummary, useServiceName } from "../Grant";
import { useSession } from "../shell/session";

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

const ICON: Record<PermissionProfile, IconName> = {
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

/** The model-purposes settings where an org admin sets the review model. */
export const REVIEW_MODEL_SETTINGS = "/capabilities/models?tab=purposes";

type Reason = "checking" | "checkFailed" | "pendingStop" | "pending";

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
 * its rules let a delegation cover and the separate opt-in for commands outside the sandbox; elsewhere it names the crossings the consent reach covers.
 */
function fullAccessBody(
  p: PermissionPreview,
  t: (
    key: "full.body" | "full.bodyOwner" | "full.outside" | "full.outsideOwner",
    values?: Record<string, string>,
  ) => string,
): string {
  const outside = fullAccessReachesOutside(p);
  return p.owner === true
    ? t("full.bodyOwner", { outside: outside ? t("full.outsideOwner") : "" })
    : t("full.body", { outside: outside ? t("full.outside") : "" });
}

/**
 * The composer's mode menu (design `ModeMenu`) from the permission picker a page passes: the
 * profiles with their icons and sentences, the review model action and the Shift+Tab hint while
 * the profile can change. A locked picker (a recorded or inherited profile) gives read-only modes
 * with its hint. The effort is not the mode menu's: the composer puts it in the model menu.
 */
export function modeMenuFromPickers(
  permission: PickerProps,
  hint: NonNullable<ModeMenuProps["hint"]>,
): ModeMenuProps {
  const items = permission.groups.flatMap((g) => g.items);
  return {
    label: permission.label,
    ...(!items.some((it) => it.checked) && permission.value && { status: permission.value }),
    modes: items.map((it) => ({
      id: it.id,
      label: it.label,
      icon: it.icon ?? "shield-check",
      description: it.description ?? "",
      ...(it.checked ? { checked: true } : {}),
      ...(it.disabled ? { disabled: true } : {}),
      ...(it.tag !== undefined ? { tag: it.tag } : {}),
      ...(it.detail !== undefined ? { detail: it.detail } : {}),
    })),
    onPickMode: permission.onPick,
    ...(permission.note !== undefined ? { note: permission.note } : {}),
    ...(permission.notice !== undefined ? { notice: permission.notice } : {}),
    ...(permission.locked !== undefined
      ? { locked: permission.locked.hint }
      : permission.disabled
        ? {}
        : { hint }),
    ...(permission.disabled ? { disabled: true } : {}),
    ...(permission.action !== undefined ? { action: permission.action } : {}),
    ...(permission.manage !== undefined ? { manage: permission.manage } : {}),
  };
}

type Consent = { deviceId: string; project: string | null; scopeRevision: string };
/** `noDevice`: Auto confirmed for a conversation without a device (no consent row exists). */
type Choice = {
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
 * The permission choice of a composer: the picker for the existing generic slot (desktop menu and
 * phone sheet), the Auto confirmation dialog, and the current selection. Auto is
 * chosen only through the dialog, for the device and scope revision on display, and is cleared
 * back to Approve for me when the device or its scope changes; any other choice stays.
 * Sending the selection is the caller's.
 */
export function usePermissionChoice(input: PermissionChoiceInput): {
  picker: PickerProps;
  dialog: ReactNode;
  /**
   * What a send carries; null for a recorded Auto nobody consented to here (the current
   * state, unchanged): an Auto selection is never synthesized without consent.
   */
  selection: PermissionSelection | null;
  /**
   * Drops an Auto consent back to Approve for me (the kernel refused the displayed scope);
   * any other choice stays. Consent is only ever given again through the dialog, which the next
   * Auto selection shows again.
   */
  clearFullAccess(): void;
} {
  const t = useTranslations("chat.permission");
  const ownerT = useTranslations("owner");
  const router = useRouter();
  const session = useSession();
  const { orgId, deviceId, project } = input;
  const previewQ = permissionPreviewQuery(orgId, deviceId ?? "", project);
  const read = useQuery({
    ...previewQ,
    enabled: deviceId !== undefined && input.preview === undefined,
    retryOnMount: retryOnMountOf(previewQ.queryKey),
  });
  // A read without its consent reach cannot name what Auto would confirm: the check failed.
  const readPreview = read.data?.consentReach != null ? read.data : undefined;
  const preview = input.preview ?? {
    data: readPreview,
    failed: read.isError || (read.data !== undefined && readPreview === undefined),
  };
  const shown = deviceId !== undefined ? preview.data : undefined;
  const orgQ = orgSettingsQuery(orgId);
  const orgSettings = useQuery({
    ...orgQ,
    enabled: input.context === "new" && deviceId === undefined && orgId !== "",
    retryOnMount: retryOnMountOf(orgQ.queryKey),
  }).data;
  const platform = orgSettings?.deployment?.allowedProfiles?.value ?? PERMISSION_PROFILES;
  const configured = orgSettings?.settings?.allowedProfiles ?? PERMISSION_PROFILES;
  const allowed = PERMISSION_PROFILES.filter(
    (profile) =>
      platform.includes(profile) &&
      configured.includes(profile) &&
      (
        input.allowedProfiles ??
        read.data?.allowedProfiles ??
        shown?.allowedProfiles ??
        PERMISSION_PROFILES
      ).includes(profile),
  );
  const ownerDevice = input.ownerDevice || shown?.owner;
  // On the owner's own device an automatic profile is one transition carrying the sandbox-only
  // grant, built from the machine and the conversation's delegation as read now.
  const grantRead = Boolean(ownerDevice) && deviceId !== undefined;
  const machine = useQuery({
    ...machineQuery(orgId, deviceId ?? ""),
    enabled: grantRead,
    retry: false,
  });
  const delegationRead = useQuery({
    ...delegationsQuery(orgId, deviceId ?? ""),
    enabled: grantRead && input.conversationId !== undefined,
    retry: false,
  });
  const latestGrant = delegationRead.data?.delegations.find(
    (g) => g.conversationId === input.conversationId,
  );
  const declarations =
    shown?.availability.state === "supported" ? shown.availability.declarations : undefined;
  const ownerGrantPlan =
    grantRead && (input.conversationId === undefined || delegationRead.isSuccess)
      ? sandboxGrant(machine.data, latestGrant, declarations)
      : undefined;
  const ownerGrant = ownerGrantPlan?.grant;
  const droppedServices = ownerGrantPlan?.dropped.services ?? [];
  const serviceName = useServiceName(
    orgId,
    droppedServices.length > 0 ||
      (ownerGrant?.scope.services.length ?? 0) > 0 ||
      (activeGrant(latestGrant) && (latestGrant?.scope.services.length ?? 0) > 0),
  );
  const droppedItems = ownerGrantPlan
    ? [
        ...ownerGrantPlan.dropped.hosts,
        ...droppedServices.map(serviceName),
        ...(ownerGrantPlan.dropped.outsideSandbox ? [ownerT("outsideSandbox")] : []),
      ]
    : [];
  const droppedNote =
    droppedItems.length > 0
      ? ownerT("droppedCeiling", { items: droppedItems.join(", ") })
      : undefined;
  const grantReason: Reason | undefined =
    ownerGrant !== undefined
      ? undefined
      : latestGrant?.stopPending || hasOldWork(machine.data)
        ? "pendingStop"
        : machine.data?.pending
          ? "pending"
          : machine.isPending || (input.conversationId !== undefined && delegationRead.isPending)
            ? "checking"
            : "checkFailed";
  const fallback =
    !ownerDevice && allowed.includes(DEFAULT_PERMISSION_PROFILE)
      ? DEFAULT_PERMISSION_PROFILE
      : "request-approval";
  const [choice, setChoice] = useState<Choice>({
    profile: input.initial ?? fallback,
  });
  // The last Auto consent given here; the confirmation shows on the first selection for a
  // device and scope revision, and again once the scope changes (a widened ceiling)
  const [consented, setConsented] = useState<Consent | null>(null);
  if (consented !== null && (consented.deviceId !== deviceId || !allowed.includes("full-access")))
    setConsented(null);
  // A starting choice that arrives or changes after mount (a recorded profile read later) is
  // taken over, adjusted during render as the consent reset below.
  const [initial, setInitial] = useState(input.initial);
  if (input.initial !== initial) {
    setInitial(input.initial);
    setChoice({ profile: input.initial ?? fallback });
  }
  if (!allowed.includes(choice.profile) && choice.profile !== fallback)
    setChoice({ profile: fallback });
  // Auto consent belongs to one device and scope revision: another device, project or
  // revision clears it (adjusted during render, so no frame shows a stale Auto).
  const c = choice.consent;
  if (
    (choice.profile === "full-access" || choice.grant) &&
    c !== undefined &&
    (c.deviceId !== deviceId ||
      c.project !== (project ?? null) ||
      (shown !== undefined && shown.scopeRevision !== c.scopeRevision))
  )
    setChoice({ profile: fallback });
  // Auto confirmed without a device does not carry over to a device: that one asks again
  if (choice.profile === "full-access" && choice.noDevice === true && deviceId !== undefined)
    setChoice({ profile: fallback });
  /**
   * The preview the confirmation is about, frozen when it opened, with the revision then (null
   * preview: the device-less confirmation).
   */
  const [asked, setAsked] = useState<{
    preview: PermissionPreview | null;
    revision: number | undefined;
  } | null>(null);
  // the picker became unusable or another revision is on display: the question is void
  if (
    asked !== null &&
    (input.editable === false ||
      asked.revision !== input.revision ||
      !allowed.includes("full-access"))
  )
    setAsked(null);
  const asking = asked !== null;
  const askedPreview = asked?.preview ?? null;
  const setAsking = (p: PermissionPreview | "no-device" | null) =>
    setAsked(
      p === null ? null : { preview: p === "no-device" ? null : p, revision: input.revision },
    );
  const found = unavailableReasons(deviceId, {
    data: shown,
    failed: deviceId !== undefined && preview.failed,
  });
  const reasons: typeof found =
    deviceId !== undefined && input.deviceLabel === undefined && found["full-access"] === undefined
      ? { ...found, "full-access": "checking" }
      : found;
  const choose = (next: Choice, note?: string) => {
    if (input.onChange === undefined) return setChoice(next);
    input.onChange(
      next.consent !== undefined && next.profile === "full-access"
        ? { profile: next.profile, consentScopeRevision: next.consent.scopeRevision }
        : { profile: next.profile },
      next.grant,
      note,
    );
  };
  const pick = (id: string) => {
    const profile = allowed.find((p) => p === id);
    if (
      profile === undefined ||
      reasons[profile] !== undefined ||
      (profile === choice.profile && !input.grantMissing)
    )
      return;
    if (ownerDevice && profile !== "request-approval") {
      if (shown && deviceId !== undefined && ownerGrant)
        choose(
          {
            grant: ownerGrant,
            profile,
            consent: { deviceId, project: project ?? null, scopeRevision: shown.scopeRevision },
          },
          droppedNote,
        );
      return;
    }
    if (profile !== "full-access") choose({ profile });
    else if (deviceId === undefined) setAsking("no-device");
    else if (shown !== undefined) {
      const held = consented ?? input.consentScope;
      if (
        held != null &&
        held.deviceId === shown.deviceId &&
        held.scopeRevision === shown.scopeRevision &&
        (consented === null || consented.project === shown.project)
      )
        choose({
          profile: "full-access",
          consent: {
            deviceId: shown.deviceId,
            project: shown.project,
            scopeRevision: shown.scopeRevision,
          },
        });
      else setAsking(shown);
    }
  };
  const confirm = () => {
    const p = askedPreview;
    const wasDeviceless = asking && p === null;
    setAsking(null);
    if (!allowed.includes("full-access")) return;
    if (wasDeviceless) {
      // a device was chosen while the dialog was open: nothing is granted
      if (deviceId === undefined) choose({ profile: "full-access", noDevice: true });
      return;
    }
    // the device or its scope changed while the dialog was open: nothing is granted
    if (
      p === null ||
      p.deviceId !== deviceId ||
      p.project !== (project ?? null) ||
      shown?.scopeRevision !== p.scopeRevision
    )
      return;
    const consent = { deviceId: p.deviceId, project: p.project, scopeRevision: p.scopeRevision };
    setConsented(consent);
    choose({ profile: "full-access", consent });
  };
  const notice = input.grantMissing
    ? t("grantMissing")
    : latestGrant?.stopPending
      ? ownerT("stopping")
      : pickerNotice(shown, t);
  // the scope the chosen automatic mode covers: a new choice's grant, an existing one's active grant
  const scopeNow =
    choice.profile === "request-approval"
      ? undefined
      : input.context === "new"
        ? choice.grant?.scope
        : activeGrant(latestGrant)
          ? latestGrant?.scope
          : undefined;
  const scopeText = scopeNow ? scopeSummary(scopeNow, serviceName, ownerT) : undefined;
  // no persistent explanation: a device not checked yet says nothing (it is checked on first use);
  // only a profile a checked device cannot offer carries its reason, on the item
  const picker: PickerProps = {
    label: t("label"),
    value: input.grantMissing ? t("grantMissing") : t(`profile.${PROFILE_KEY[choice.profile]}`),
    groups: [
      {
        items: allowed.map((p) => {
          const reason =
            ownerDevice && p !== "request-approval"
              ? grantReason === "pendingStop" || grantReason === "pending"
                ? grantReason
                : (reasons["full-access"] ?? grantReason)
              : reasons[p];
          return {
            id: p,
            label: t(`profile.${PROFILE_KEY[p]}`),
            icon: ICON[p],
            description: t(`description.${PROFILE_KEY[p]}`),
            ...(scopeText !== undefined && !input.grantMissing && choice.profile === p
              ? { detail: scopeText }
              : {}),
            checked: !input.grantMissing && choice.profile === p,
            ...(reason !== undefined ? { disabled: true, tag: t(`reason.${reason}`) } : {}),
          };
        }),
      },
    ],
    ...(canUpdateOrg(session.me)
      ? {
          action: {
            label: t("configureReview"),
            icon: "settings" as const,
            onSelect: () => router.push(REVIEW_MODEL_SETTINGS),
          },
        }
      : {}),
    ...(ownerDevice && deviceId !== undefined
      ? {
          manage: {
            label: t("manageDevice"),
            icon: "cpu" as const,
            onSelect: () => router.push(`/devices/${encodeURIComponent(deviceId)}`),
          },
        }
      : {}),
    ...(droppedNote !== undefined ? { note: droppedNote } : {}),
    ...(notice !== undefined ? { notice } : {}),
    onPick: pick,
  };
  const dialog = !asking ? null : (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) setAsking(null);
      }}
      title={
        askedPreview === null
          ? t("full.titleNoDevice")
          : t("full.title", { device: input.deviceLabel ?? "" })
      }
      footer={
        <>
          <Button variant="ghost" onClick={() => setAsking(null)}>
            {t("full.cancel")}
          </Button>
          <Button variant="primary" onClick={confirm}>
            {t("full.confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={8}>
        <Text variant="prose">
          {askedPreview === null ? t("full.bodyNoDevice") : fullAccessBody(askedPreview, t)}
        </Text>
        <Text variant="prose" tone="muted">
          {t("full.limits")}
        </Text>
      </Stack>
    </Dialog>
  );
  const selected: PermissionSelection | null =
    choice.profile !== "full-access"
      ? { profile: choice.profile }
      : choice.consent !== undefined
        ? { profile: "full-access", consentScopeRevision: choice.consent.scopeRevision }
        : choice.noDevice === true && deviceId === undefined
          ? { profile: "full-access" }
          : null;
  const selection =
    selected && choice.grant ? { ...selected, deviceGrant: choice.grant } : selected;
  const clearFullAccess = () => {
    // the kernel refused the consent: the next Auto asks again
    setConsented(null);
    setChoice((cur) => (cur.profile === "full-access" || cur.grant ? { profile: fallback } : cur));
  };
  return { picker, dialog, selection, clearFullAccess };
}

/**
 * A profile shown read-only (a recorded or inherited one): the locked picker, its hint saying why.
 * It lists the three profiles too, so the mode menu shows them read-only with the current one
 * checked.
 */
export function useLockedPermissionPicker(
  profile: PermissionProfile | undefined,
  why: "profile" | "inherited" | "scheduled" | "unconfirmed" = "profile",
  allowed: readonly PermissionProfile[] = PERMISSION_PROFILES,
): PickerProps | undefined {
  const t = useTranslations("chat.permission");
  if (profile === undefined) return undefined;
  return {
    label: t("label"),
    value: t(`profile.${PROFILE_KEY[profile]}`),
    locked: {
      hint:
        why === "inherited"
          ? t("locked.inherited")
          : why === "scheduled"
            ? t("locked.scheduled")
            : why === "unconfirmed"
              ? t("unconfirmed")
              : t(`description.${PROFILE_KEY[profile]}`),
    },
    groups: [
      {
        items: allowed.map((p) => ({
          id: p,
          label: t(`profile.${PROFILE_KEY[p]}`),
          icon: ICON[p],
          description: t(`description.${PROFILE_KEY[p]}`),
          checked: p === profile,
        })),
      },
    ],
    onPick: () => {},
  };
}

/**
 * An existing conversation's permission profile for its owner (permission profiles Task 10D):
 *
 * - Read: the owner-only authoritative view (`enabled` only for the owner; a viewer reads nothing
 *   and gets no picker). Until it lands, the profile the log recorded is shown, locked.
 * - Edit: only an interactive root (no parent, no automation) whose view is confirmed. A new
 *   choice is a PATCH with the view's `expectedRevision` (Auto only after the dialog for the
 *   view's own device, project and scope revision). The answer's revision raises the root's
 *   watermark inside the mutation, before the views are read again.
 * - Confirmation: below the watermark (a PATCH or a root profile event this view has not read
 *   yet) the last confirmed profile is shown locked and marked unconfirmed; a failed read shows
 *   its error with a Refresh that only reads. Nothing is rolled back or sent again.
 * - A failed PATCH (409: revision, binding or consent changed meanwhile; or no answer) reads the
 *   state again and needs a new choice: never resent.
 * - A child shows its root's profile as inherited, an automation's as its own rules, locked.
 */
export function useConversationPermission(o: {
  orgId: string;
  conversationId: string;
  row: Conversation | undefined;
  events: readonly ConversationEvent[] | undefined;
  /** The bound device's display name, for the Auto confirmation (undefined: unknown). */
  deviceLabel: string | undefined;
}): {
  picker: PickerProps | undefined;
  dialog: ReactNode;
  /** The unconfirmed read's error and Refresh, or the last change's failure; null: nothing. */
  notice: ReactNode;
  /** The root an owner's child inherits from (its subscription's), else undefined. */
  inheritedRootId: string | undefined;
} {
  const { orgId, conversationId, row } = o;
  const t = useTranslations("chat.permission");
  const qc = useQueryClient();
  const toast = useToast();
  const session = useSession();
  const accountId = session.me.account.id;
  // an unknown owner never authorizes the owner read (as in the route's prefetch)
  const owner = row !== undefined && row.accountId === accountId;
  const q = permissionsQuery(orgId, conversationId);
  const read = useQuery({ ...q, enabled: owner, retryOnMount: retryOnMountOf(q.queryKey) });
  const view = owner ? read.data : undefined;
  const rootId = view?.rootConversationId;
  const subscribe = useCallback((fn: () => void) => subscribePermissionWatermarks(qc, fn), [qc]);
  const required = useSyncExternalStore(
    subscribe,
    () =>
      rootId === undefined ? undefined : permissionWatermark(qc, { accountId, orgId, rootId }),
    () => undefined,
  );
  // A PATCH that got no answer (network, 5xx): it may have landed. Until a read that started after
  // it succeeds, the shown profile is only the last confirmed one (in-flight reads are cancelled
  // at the failure, so any later success started after it).
  const [unknownAt, setUnknownAt] = useState<number | null>(null);
  const unknown = unknownAt !== null && !(read.dataUpdatedAt > unknownAt);
  const confirmed = permissionsConfirmed(view, required) && !unknown;
  const child = view !== undefined && rootId !== conversationId;
  const scheduled = Boolean(row?.automationId);
  const interactiveRoot =
    owner && !child && !scheduled && row !== undefined && !row.parentConversationId;
  const [failure, setFailure] = useState<unknown>(null);
  /** Filled below with the choice's `clearFullAccess` (the mutation is declared first). */
  const clearConsent = useRef<() => void>(() => {});
  const patch = useAppMutation({
    fn: async ({ droppedNote: _droppedNote, ...v }: PermissionPatch & { droppedNote?: string }) => {
      const r = await setConversationPermissions(orgId, conversationId, v);
      // the barrier first: the reads below may fail, and a cached older view must not unlock
      raisePermissionWatermark(qc, { accountId, orgId, rootId: conversationId }, r.revision);
      return r;
    },
    invalidates: () => [
      ...(view?.deviceId
        ? [
            keys.org(orgId).deviceOwner(view.deviceId, "delegations"),
            keys.org(orgId).deviceOwner(view.deviceId, "machine-consents"),
          ]
        : []),
      ...permissionKeysOfRoot(qc, orgId, conversationId),
      // pending asks of this log and the sub-agent waits it shows (a change supersedes both)
      ...openWaitReads(o.events ?? []).approvals.map((id) => keys.org(orgId).approval(id)),
      ...inboxChangeKeys(orgId),
    ],
    onSuccess: (_data, vars) => {
      toast.success(t("changed"));
      if (vars.droppedNote) toast.success(vars.droppedNote);
    },
    onError: (e) => {
      if (view?.deviceId)
        void qc.invalidateQueries({ queryKey: keys.org(orgId).device(view.deviceId) });
      // the state may have moved (or the change may have landed without an answer): read it
      if (!(e instanceof ApiClientError) || e.status === 0 || e.status >= 500) {
        setFailure(null);
        setUnknownAt(Date.now());
        const queryKey = keys.org(orgId).conversation(conversationId).permissions();
        void qc
          .cancelQueries({ queryKey, exact: true })
          .then(() => refreshPermissionViews(qc, orgId, conversationId));
        return;
      }
      setFailure(e);
      // a refused change (a stale consent among them): the next Auto asks again
      clearConsent.current();
      refreshPermissionViews(qc, orgId, conversationId);
    },
  });
  const deviceId = view?.deviceId ?? undefined;
  const watchGrant = !!(interactiveRoot && view?.owner && deviceId);
  const grants = useQuery({
    ...delegationsQuery(orgId, deviceId ?? ""),
    enabled: watchGrant,
    refetchInterval: watchGrant ? 10000 : false,
    refetchOnMount: "always",
    retry: false,
  });
  const grant = grants.data?.delegations.find((g) => g.conversationId === conversationId);
  // A device page in another tab may have withdrawn access before the event stream catches up.
  const grantRevision = watchGrant ? grant?.profileRevision : null;
  useEffect(() => {
    if (grantRevision == null || view?.revision === undefined || grantRevision <= view.revision)
      return;
    raisePermissionWatermark(qc, { accountId, orgId, rootId: conversationId }, grantRevision);
    refreshPermissionViews(qc, orgId, conversationId);
  }, [accountId, orgId, conversationId, qc, grantRevision, view?.revision]);
  const grantMissing =
    watchGrant && view?.profile !== "request-approval" && grants.isSuccess && !activeGrant(grant);
  const changeMode = (
    selection: PermissionSelection,
    deviceGrant?: GrantInput,
    droppedNote?: string,
  ) => {
    if (!view || !confirmed || patch.isPending) return;
    const off = watchGrant && selection.profile === "request-approval";
    setFailure(null);
    setUnknownAt(null);
    patch.mutate({
      ...selection,
      ...(deviceGrant && { deviceGrant }),
      ...(off && grants.isSuccess && { expectedGrantRevision: grant?.revision ?? 0 }),
      expectedRevision: view.revision,
      ...(droppedNote && { droppedNote }),
    });
  };
  const project = row?.project?.name;
  const choice = usePermissionChoice({
    orgId,
    deviceId,
    project,
    deviceLabel: o.deviceLabel,
    context: "existing",
    ownerDevice: watchGrant,
    grantMissing,
    conversationId,
    ...(view !== undefined ? { revision: view.revision } : {}),
    editable: interactiveRoot && view !== undefined && confirmed && !patch.isPending,
    ...(view !== undefined ? { initial: view.profile, consentScope: view.consentScope } : {}),
    ...(view?.allowedProfiles !== undefined ? { allowedProfiles: view.allowedProfiles } : {}),
    // the view is the scope the kernel checks an Auto consent against: no preview is read
    preview: {
      data:
        view?.deviceId != null && view.scopeRevision !== null && view.consentReach !== null
          ? {
              deviceId: view.deviceId,
              project: project ?? null,
              scopeRevision: view.scopeRevision,
              availability: view.availability,
              outsideSandboxCeiling: view.outsideSandboxCeiling,
              ...(view.owner !== undefined ? { owner: view.owner } : {}),
              consentReach: view.consentReach,
            }
          : undefined,
      failed: view?.deviceId != null && (view.scopeRevision === null || view.consentReach === null),
    },
    onChange: changeMode,
  });
  clearConsent.current = choice.clearFullAccess;
  const recorded = owner ? recordedProfile(o.events) : undefined;
  const editable = interactiveRoot && view !== undefined && confirmed && !patch.isPending;
  const locked = useLockedPermissionPicker(
    owner ? (view?.profile ?? recorded) : undefined,
    view !== undefined && !confirmed
      ? "unconfirmed"
      : child
        ? "inherited"
        : scheduled
          ? "scheduled"
          : "profile",
    view?.allowedProfiles,
  );
  // Unconfirmed: why (no answer to a change, a failed read) and a Refresh that only reads,
  // whenever nothing is being read (never left without a way out).
  const notice =
    view !== undefined && !confirmed && (unknown || read.isError || !read.isFetching) ? (
      <Stack gap={4}>
        {unknown ? (
          <Text variant="small" tone="muted">
            {t("unknownOutcome")}
          </Text>
        ) : read.isError ? (
          <Text variant="small" tone="muted">
            {t("unconfirmedFailed")}
          </Text>
        ) : null}
        {read.isError && <ApiErrorDetail error={read.error} />}
        {!read.isFetching && (
          <Stack direction="row">
            <Button density="dense" onClick={() => void read.refetch()}>
              {t("refresh")}
            </Button>
          </Stack>
        )}
      </Stack>
    ) : failure !== null ? (
      <ApiErrorDetail error={failure} summaries={{ conflict: t("conflict") }} />
    ) : null;
  return {
    picker: editable ? choice.picker : locked,
    dialog: editable ? choice.dialog : null,
    notice:
      editable && watchGrant && grants.isError ? (
        <>
          {notice}
          <Stack direction="row" wrap gap={4}>
            <Text tone="warn">{t("grantUnavailable")}</Text>
            <Button
              density="dense"
              onClick={() => void grants.refetch()}
              disabled={grants.isFetching}
            >
              {t("refresh")}
            </Button>
          </Stack>
        </>
      ) : (
        notice
      ),
    inheritedRootId: owner && child ? rootId : undefined,
  };
}
