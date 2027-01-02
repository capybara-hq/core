"use client";

import { Button, type PickerProps, Stack, Text, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ApiClientError } from "../../../lib/api";
import type { Conversation, ConversationEvent } from "../../../lib/conversations";
import {
  type ConversationPermissions,
  type PermissionPatch,
  type PermissionPreview,
  type PermissionSelection,
  setConversationPermissions,
} from "../../../lib/permissions";
import { retryOnMountOf } from "../../../lib/query/client";
import { openWaitReads } from "../../../lib/query/conversation";
import { inboxChangeKeys } from "../../../lib/query/inbox";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { activeGrant, delegationsQuery, type GrantInput } from "../../../lib/query/owner";
import {
  permissionKeysOfRoot,
  permissionsConfirmed,
  permissionWatermark,
  raisePermissionWatermark,
  refreshPermissionViews,
  subscribePermissionWatermarks,
} from "../../../lib/query/permission-state";
import { permissionsQuery } from "../../../lib/query/permissions";
import { ApiErrorDetail } from "../../ApiErrorDetail";
import { useSession } from "../../shell/session";
import { recordedProfile } from "./constants";
import { useLockedPermissionPicker, usePermissionChoice } from "./usePermissionChoice";

function resolveLockedReason(
  view: ConversationPermissions | undefined,
  confirmed: boolean,
  child: boolean,
  scheduled: boolean,
): "profile" | "inherited" | "scheduled" | "unconfirmed" {
  if (view !== undefined && !confirmed) return "unconfirmed";
  if (child) return "inherited";
  if (scheduled) return "scheduled";
  return "profile";
}

function buildExistingPreview(
  view: ConversationPermissions | undefined,
  project: string | undefined,
): { data: PermissionPreview | undefined; failed: boolean } {
  if (view?.deviceId != null && view.scopeRevision !== null && view.consentReach !== null) {
    return {
      data: {
        deviceId: view.deviceId,
        project: project ?? null,
        scopeRevision: view.scopeRevision,
        availability: view.availability,
        outsideSandboxCeiling: view.outsideSandboxCeiling,
        ...(view.owner !== undefined ? { owner: view.owner } : {}),
        consentReach: view.consentReach,
      },
      failed: false,
    };
  }
  return {
    data: undefined,
    failed: view?.deviceId != null && (view.scopeRevision === null || view.consentReach === null),
  };
}

function PermissionNotice({
  unconfirmed,
  unknown,
  readError,
  readIsError,
  readIsFetching,
  onRefetchRead,
  failure,
  showGrantError,
  grantIsFetching,
  onRefetchGrants,
}: {
  unconfirmed: boolean;
  unknown: boolean;
  readError: unknown;
  readIsError: boolean;
  readIsFetching: boolean;
  onRefetchRead(): void;
  failure: unknown;
  showGrantError: boolean;
  grantIsFetching: boolean;
  onRefetchGrants(): void;
}) {
  const t = useTranslations("chat.permission");
  let base: ReactNode = null;
  if (unconfirmed && (unknown || readIsError || !readIsFetching)) {
    let statusMessage: ReactNode = null;
    if (unknown) {
      statusMessage = (
        <Text variant="small" tone="muted">
          {t("unknownOutcome")}
        </Text>
      );
    } else if (readIsError) {
      statusMessage = (
        <Text variant="small" tone="muted">
          {t("unconfirmedFailed")}
        </Text>
      );
    }
    base = (
      <Stack gap={4}>
        {statusMessage}
        {readIsError && <ApiErrorDetail error={readError} />}
        {!readIsFetching && (
          <Stack direction="row">
            <Button density="dense" onClick={onRefetchRead}>
              {t("refresh")}
            </Button>
          </Stack>
        )}
      </Stack>
    );
  } else if (failure !== null) {
    base = <ApiErrorDetail error={failure} summaries={{ conflict: t("conflict") }} />;
  }

  if (!showGrantError) return base;
  return (
    <>
      {base}
      <Stack direction="row" wrap gap={4}>
        <Text tone="warn">{t("grantUnavailable")}</Text>
        <Button density="dense" onClick={onRefetchGrants} disabled={grantIsFetching}>
          {t("refresh")}
        </Button>
      </Stack>
    </>
  );
}

function useOwnerGrantWatch(opts: {
  orgId: string;
  conversationId: string;
  accountId: string;
  deviceId: string | undefined;
  watchGrant: boolean;
  view: ConversationPermissions | undefined;
}) {
  const { orgId, conversationId, accountId, deviceId, watchGrant, view } = opts;
  const qc = useQueryClient();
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
  return { grants, grant, grantMissing };
}

function buildPermissionNotice(opts: {
  showUnconfirmed: boolean;
  unknown: boolean;
  readError: unknown;
  readIsError: boolean;
  readIsFetching: boolean;
  onRefetchRead(): void;
  failure: unknown;
  showGrantError: boolean;
  grantIsFetching: boolean;
  onRefetchGrants(): void;
}): ReactNode {
  const hasUnconfirmedNotice =
    opts.showUnconfirmed && (opts.unknown || opts.readIsError || !opts.readIsFetching);
  if (!hasUnconfirmedNotice && opts.failure === null && !opts.showGrantError) return null;
  return (
    <PermissionNotice
      unconfirmed={opts.showUnconfirmed}
      unknown={opts.unknown}
      readError={opts.readError}
      readIsError={opts.readIsError}
      readIsFetching={opts.readIsFetching}
      onRefetchRead={opts.onRefetchRead}
      failure={opts.failure}
      showGrantError={opts.showGrantError}
      grantIsFetching={opts.grantIsFetching}
      onRefetchGrants={opts.onRefetchGrants}
    />
  );
}

function usePermissionPatch(opts: {
  orgId: string;
  conversationId: string;
  accountId: string;
  view: ConversationPermissions | undefined;
  events: readonly ConversationEvent[] | undefined;
  clearConsent: RefObject<() => void>;
}) {
  const { orgId, conversationId, accountId, view, events, clearConsent } = opts;
  const t = useTranslations("chat.permission");
  const qc = useQueryClient();
  const toast = useToast();
  const [unknownAt, setUnknownAt] = useState<number | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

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
      ...openWaitReads(events ?? []).approvals.map((id) => keys.org(orgId).approval(id)),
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

  return { patch, unknownAt, setUnknownAt, failure, setFailure };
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
  saving: boolean;
  dialog: ReactNode;
  /** The unconfirmed read's error and Refresh, or the last change's failure; null: nothing. */
  notice: ReactNode;
  /** The root an owner's child inherits from (its subscription's), else undefined. */
  inheritedRootId: string | undefined;
} {
  const { orgId, conversationId, row } = o;
  const qc = useQueryClient();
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
  /** Filled below with the choice's `clearFullAccess` (the mutation is declared first). */
  const clearConsent = useRef<() => void>(() => {});
  const { patch, unknownAt, setUnknownAt, failure, setFailure } = usePermissionPatch({
    orgId,
    conversationId,
    accountId,
    view,
    events: o.events,
    clearConsent,
  });
  // A PATCH that got no answer (network, 5xx): it may have landed. Until a read that started after
  // it succeeds, the shown profile is only the last confirmed one.
  const unknown = unknownAt !== null && !(read.dataUpdatedAt > unknownAt);
  const confirmed = permissionsConfirmed(view, required) && !unknown;
  const child = view !== undefined && rootId !== conversationId;
  const scheduled = Boolean(row?.automationId);
  const interactiveRoot =
    owner && !child && !scheduled && row !== undefined && !row.parentConversationId;
  const deviceId = view?.deviceId ?? undefined;
  const watchGrant = !!(interactiveRoot && view?.owner && deviceId);
  const { grants, grant, grantMissing } = useOwnerGrantWatch({
    orgId,
    conversationId,
    accountId,
    deviceId,
    watchGrant,
    view,
  });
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
  const editable = interactiveRoot && view !== undefined && confirmed && !patch.isPending;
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
    editable,
    ...(view !== undefined ? { initial: view.profile, consentScope: view.consentScope } : {}),
    ...(view?.allowedProfiles !== undefined ? { allowedProfiles: view.allowedProfiles } : {}),
    // the view is the scope the kernel checks an Auto consent against: no preview is read
    preview: buildExistingPreview(view, project),
    onChange: changeMode,
  });
  clearConsent.current = choice.clearFullAccess;
  const recorded = owner ? recordedProfile(o.events) : undefined;
  const locked = useLockedPermissionPicker(
    owner ? (view?.profile ?? recorded) : undefined,
    resolveLockedReason(view, confirmed, child, scheduled),
    view?.allowedProfiles,
  );
  const notice = buildPermissionNotice({
    showUnconfirmed: view !== undefined && !confirmed,
    unknown,
    readError: read.error,
    readIsError: read.isError,
    readIsFetching: read.isFetching,
    onRefetchRead: () => void read.refetch(),
    failure,
    showGrantError: editable && watchGrant && grants.isError,
    grantIsFetching: grants.isFetching,
    onRefetchGrants: () => void grants.refetch(),
  });

  return {
    picker: editable ? choice.picker : locked,
    saving: patch.isPending || unknown,
    dialog: editable ? choice.dialog : null,
    notice,
    inheritedRootId: owner && child ? rootId : undefined,
  };
}
