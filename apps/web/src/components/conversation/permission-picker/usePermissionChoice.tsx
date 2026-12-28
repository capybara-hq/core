"use client";

import type { PickerProps } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useRouter } from "../../../i18n/navigation";
import { canUpdateOrg } from "../../../lib/org-settings";
import type {
  PermissionPreview,
  PermissionProfile,
  PermissionSelection,
} from "../../../lib/permissions";
import { retryOnMountOf } from "../../../lib/query/client";
import { activeGrant, type Grant } from "../../../lib/query/owner";
import { permissionPreviewQuery } from "../../../lib/query/permissions";
import { orgSettingsQuery } from "../../../lib/query/settings";
import { scopeSummary } from "../../Grant";
import { useSession } from "../../shell/session";
import {
  type Choice,
  type Consent,
  DEFAULT_PERMISSION_PROFILE,
  ICON,
  isConsentMatching,
  PERMISSION_PROFILES,
  type PermissionChoiceInput,
  PROFILE_KEY,
  pickerNotice,
  REVIEW_MODEL_SETTINGS,
  type Reason,
  resolveItemReason,
  resolveSelectedPermission,
  unavailableReasons,
} from "./constants";
import { FullAccessDialog } from "./FullAccessDialog";
import { useOwnerGrant } from "./useOwnerGrant";

function resolvePickerNotice(
  grantMissing: boolean | undefined,
  stopPending: boolean | undefined,
  shown: PermissionPreview | undefined,
  t: ReturnType<typeof useTranslations<"chat.permission">>,
  ownerT: ReturnType<typeof useTranslations<"owner">>,
): string | undefined {
  if (grantMissing) return t("grantMissing");
  if (stopPending) return ownerT("stopping");
  return pickerNotice(shown, t);
}

function resolveScopeNow(
  choice: Choice,
  context: "new" | "existing",
  latestGrant: Grant | undefined,
) {
  if (choice.profile === "request-approval") return undefined;
  if (context === "new") return choice.grant?.scope;
  return activeGrant(latestGrant) ? latestGrant?.scope : undefined;
}

function isStaleConsent(
  choice: Choice,
  deviceId: string | undefined,
  project: string | undefined,
  shown: PermissionPreview | undefined,
): boolean {
  const c = choice.consent;
  if ((choice.profile !== "full-access" && !choice.grant) || c === undefined) return false;
  return (
    c.deviceId !== deviceId ||
    c.project !== (project ?? null) ||
    (shown !== undefined && shown.scopeRevision !== c.scopeRevision)
  );
}

function resolveLockedHint(
  profile: PermissionProfile,
  why: "profile" | "inherited" | "scheduled" | "unconfirmed",
  t: ReturnType<typeof useTranslations<"chat.permission">>,
): string {
  if (why === "inherited") return t("locked.inherited");
  if (why === "scheduled") return t("locked.scheduled");
  if (why === "unconfirmed") return t("unconfirmed");
  return t(`description.${PROFILE_KEY[profile]}`);
}

function buildPermissionPicker(opts: {
  t: ReturnType<typeof useTranslations<"chat.permission">>;
  choice: Choice;
  allowed: readonly PermissionProfile[];
  grantMissing: boolean | undefined;
  ownerDevice: boolean | undefined;
  deviceId: string | undefined;
  grantReason: Reason | undefined;
  reasons: Record<PermissionProfile, Reason | undefined>;
  scopeText: string | undefined;
  canConfigureReview: boolean;
  droppedNote: string | undefined;
  notice: string | undefined;
  onConfigureReview(): void;
  onManageDevice(deviceId: string): void;
  onPick(id: string): void;
}): PickerProps {
  const {
    t,
    choice,
    allowed,
    grantMissing,
    ownerDevice,
    deviceId,
    grantReason,
    reasons,
    scopeText,
    canConfigureReview,
    droppedNote,
    notice,
    onConfigureReview,
    onManageDevice,
    onPick,
  } = opts;
  // no persistent explanation: a device not checked yet says nothing (it is checked on first use);
  // only a profile a checked device cannot offer carries its reason, on the item
  return {
    label: t("label"),
    value: grantMissing ? t("grantMissing") : t(`profile.${PROFILE_KEY[choice.profile]}`),
    groups: [
      {
        items: allowed.map((p) => {
          const reason = resolveItemReason(p, ownerDevice, grantReason, reasons);
          const isSelected = !grantMissing && choice.profile === p;
          return {
            id: p,
            label: t(`profile.${PROFILE_KEY[p]}`),
            icon: ICON[p],
            description: t(`description.${PROFILE_KEY[p]}`),
            ...(scopeText !== undefined && isSelected ? { detail: scopeText } : {}),
            checked: isSelected,
            ...(reason !== undefined ? { disabled: true, tag: t(`reason.${reason}`) } : {}),
          };
        }),
      },
    ],
    ...(canConfigureReview
      ? {
          action: {
            label: t("configureReview"),
            icon: "settings" as const,
            onSelect: onConfigureReview,
          },
        }
      : {}),
    ...(ownerDevice && deviceId !== undefined
      ? {
          manage: {
            label: t("manageDevice"),
            icon: "cpu" as const,
            onSelect: () => onManageDevice(deviceId),
          },
        }
      : {}),
    ...(droppedNote !== undefined ? { note: droppedNote } : {}),
    ...(notice !== undefined ? { notice } : {}),
    onPick,
  };
}

function useChoiceState(opts: {
  input: PermissionChoiceInput;
  allowed: readonly PermissionProfile[];
  fallback: PermissionProfile;
  shown: PermissionPreview | undefined;
}) {
  const { input, allowed, fallback, shown } = opts;
  const { deviceId, project } = input;
  const [choice, setChoice] = useState<Choice>({ profile: input.initial ?? fallback });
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
  if (isStaleConsent(choice, deviceId, project, shown)) setChoice({ profile: fallback });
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
  const setAsking = (p: PermissionPreview | "no-device" | null) => {
    if (p === null) {
      setAsked(null);
      return;
    }
    setAsked({ preview: p === "no-device" ? null : p, revision: input.revision });
  };

  return { choice, setChoice, consented, setConsented, asked, setAsking };
}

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
  const scopeAllowed =
    input.allowedProfiles ??
    read.data?.allowedProfiles ??
    shown?.allowedProfiles ??
    PERMISSION_PROFILES;
  const allowed = PERMISSION_PROFILES.filter(
    (profile) =>
      platform.includes(profile) && configured.includes(profile) && scopeAllowed.includes(profile),
  );
  const ownerDevice = input.ownerDevice || shown?.owner;
  const { ownerT, latestGrant, ownerGrant, serviceName, droppedNote, grantReason } = useOwnerGrant({
    orgId,
    deviceId,
    ownerDevice,
    conversationId: input.conversationId,
    shown,
  });

  const fallback: PermissionProfile =
    !ownerDevice && allowed.includes(DEFAULT_PERMISSION_PROFILE)
      ? DEFAULT_PERMISSION_PROFILE
      : "request-approval";
  const { choice, setChoice, consented, setConsented, asked, setAsking } = useChoiceState({
    input,
    allowed,
    fallback,
    shown,
  });
  const asking = asked !== null;
  const askedPreview = asked?.preview ?? null;

  const found = unavailableReasons(deviceId, {
    data: shown,
    failed: deviceId !== undefined && preview.failed,
  });
  const reasons: typeof found =
    deviceId !== undefined && input.deviceLabel === undefined && found["full-access"] === undefined
      ? { ...found, "full-access": "checking" }
      : found;

  const choose = (next: Choice, note?: string) => {
    if (input.onChange === undefined) {
      setChoice(next);
      return;
    }
    const sel: PermissionSelection =
      next.consent !== undefined && next.profile === "full-access"
        ? { profile: next.profile, consentScopeRevision: next.consent.scopeRevision }
        : { profile: next.profile };
    input.onChange(sel, next.grant, note);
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
    if (profile !== "full-access") {
      choose({ profile });
      return;
    }
    if (deviceId === undefined) {
      setAsking("no-device");
      return;
    }
    if (shown === undefined) return;
    if (isConsentMatching(consented, input.consentScope, shown)) {
      choose({
        profile: "full-access",
        consent: {
          deviceId: shown.deviceId,
          project: shown.project,
          scopeRevision: shown.scopeRevision,
        },
      });
    } else {
      setAsking(shown);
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

  const notice = resolvePickerNotice(
    input.grantMissing,
    latestGrant?.stopPending,
    shown,
    t,
    ownerT,
  );
  // the scope the chosen automatic mode covers: a new choice's grant, an existing one's active grant
  const scopeNow = resolveScopeNow(choice, input.context, latestGrant);
  const scopeText = scopeNow ? scopeSummary(scopeNow, serviceName, ownerT) : undefined;
  const picker = buildPermissionPicker({
    t,
    choice,
    allowed,
    grantMissing: input.grantMissing,
    ownerDevice,
    deviceId,
    grantReason,
    reasons,
    scopeText,
    canConfigureReview: canUpdateOrg(session.me),
    droppedNote,
    notice,
    onConfigureReview: () => router.push(REVIEW_MODEL_SETTINGS),
    onManageDevice: (id) => router.push(`/devices/${encodeURIComponent(id)}`),
    onPick: pick,
  });

  const dialog = !asking ? null : (
    <FullAccessDialog
      askedPreview={askedPreview}
      deviceLabel={input.deviceLabel}
      onCancel={() => setAsking(null)}
      onConfirm={confirm}
    />
  );

  const selected = resolveSelectedPermission(choice, deviceId);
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
      hint: resolveLockedHint(profile, why, t),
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
