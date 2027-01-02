"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "../../../i18n/navigation";
import type { Agent } from "../../../lib/agents";
import type {
  ConversationTargetItem,
  TargetDeviceOptions,
} from "../../../lib/conversation-targets";
import {
  type FirstMessageRequest,
  type LocalLaunch,
  submitFirstMessage,
} from "../../../lib/conversations";
import type { Device } from "../../../lib/devices";
import { seedNewConversation } from "../../../lib/query/conversation";
import { keys } from "../../../lib/query/keys";
import { useAppMutation } from "../../../lib/query/mutation";
import { useErrorMessage } from "../../../lib/use-error-message";
import {
  type ComposerDraft,
  type ComposerMessage,
  newClientMessageId,
  refusedTokens,
} from "../ComposerBar";
import { blank, normalize, withoutTokens } from "../composer/draft";
import { carryNextDraft } from "../composer/next-draft";
import {
  type FirstMessageAttempt,
  firstMessageControls,
  firstMessageIntent,
  recoverableFor,
  refusedProject,
  retryFirstMessage,
  settleFirstMessage,
  shouldRefreshDevice,
  startFirstMessage,
} from "../first-message-attempt";
import type { usePendingSends } from "../PendingBubbles";
import { PROFILE_KEY, type usePermissionChoice } from "../PermissionPicker";
import type { SendResult } from "../useConversation";
import type { useDraftLocation } from "../useDraftLocation";
import type { useDeviceChoice, useSelection, useTargetChoice } from "../useSelection";
import type { useLocalLaunchReview } from "./useLocalLaunchReview";

/** How much of an attempt's text its recovery line quotes. */
const SUMMARY_CHARS = 40;

function computeCurrentControls(opts: {
  orgId: string;
  pickedTarget: ConversationTargetItem | undefined;
  agent: Agent | undefined;
  permissionSelection: ReturnType<typeof usePermissionChoice>["selection"];
  scope: LocalLaunch | undefined;
  place: ReturnType<typeof import("../first-message-attempt").firstMessagePlace>;
  targetPicks: ReturnType<typeof useTargetChoice>["picks"];
  selectionPending: ReturnType<typeof useSelection>["pending"];
}): string | undefined {
  const {
    orgId,
    pickedTarget,
    agent,
    permissionSelection,
    scope,
    place,
    targetPicks,
    selectionPending,
  } = opts;
  if (pickedTarget !== undefined) {
    return firstMessageControls(orgId, {
      target: { extension: pickedTarget.extension, targetKey: pickedTarget.target.key },
      message: { text: "" },
      ...(scope && { confirmedLaunch: scope }),
      ...place,
      ...targetPicks,
    });
  }
  if (agent && permissionSelection !== null) {
    return firstMessageControls(orgId, {
      agentId: agent.id,
      message: { text: "", ...selectionPending },
      permission: permissionSelection,
      ...place,
    });
  }
  return undefined;
}

export function useFirstSend(opts: {
  accountId: string;
  orgId: string;
  locale: "zh" | "en";
  nextDraft: () => ComposerDraft | undefined;
  draft: string | null;
  local: boolean;
  unavailable: boolean;
  agent: Agent | undefined;
  pickedTarget: ConversationTargetItem | undefined;
  targetDevice: TargetDeviceOptions | undefined;
  device: ReturnType<typeof useDeviceChoice>;
  place: ReturnType<typeof import("../first-message-attempt").firstMessagePlace>;
  location: ReturnType<typeof useDraftLocation>;
  selection: ReturnType<typeof useSelection>;
  targetChoice: ReturnType<typeof useTargetChoice>;
  permission: ReturnType<typeof usePermissionChoice>;
  launchReview: ReturnType<typeof useLocalLaunchReview>;
  pending: ReturnType<typeof usePendingSends>;
  devicesItems: readonly Device[] | undefined;
  nameOf: (d: Device) => string;
  setError: (err: string | undefined) => void;
}) {
  const {
    orgId,
    locale,
    draft,
    local,
    unavailable,
    agent,
    pickedTarget,
    targetDevice,
    device,
    place,
    location,
    selection,
    targetChoice,
    permission,
    launchReview,
    pending,
    devicesItems,
    nameOf,
    setError,
  } = opts;

  const t = useTranslations("chat");
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();

  // The answer seeds the new conversation's cache; the sidebar's groups are read again without
  // the navigation waiting for them (they show the new conversation when they land).
  const create = useAppMutation({
    fn: async (v: {
      orgId: string;
      serializedBody: string;
      sentAt: number;
      files: boolean;
      grantDeviceId: string | null;
    }) => {
      const r = await submitFirstMessage(v.orgId, v.serializedBody);
      seedNewConversation(qc, v.orgId, r.conversation, r, v.sentAt);
      return r;
    },
    // sent files are in the person's library now (the `@` menu's recent files)
    invalidates: (v) => [
      ...(v.files ? [keys.org(v.orgId).filesAll()] : []),
      ...(v.grantDeviceId
        ? [
            keys.org(v.orgId).deviceOwner(v.grantDeviceId, "machine-consents"),
            keys.org(v.orgId).deviceOwner(v.grantDeviceId, "delegations"),
          ]
        : []),
    ],
  });

  /** This page's first-send attempts, oldest first (they outlive the composer's remounts). */
  const [attempts, setAttempts] = useState<FirstMessageAttempt[]>([]);
  /** One send at a time: a second one while an attempt is on its way is refused. */
  const inFlight = useRef(false);
  /** False once the page is gone: a late answer then neither navigates nor updates it. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /** A failed create's draft, for the composer the new layout mounts again. */
  const [restore, setRestore] = useState<{ n: number; draft?: ComposerDraft }>(() =>
    draft === null
      ? { n: 0 }
      : { n: 0, draft: { segments: draft === "" ? [] : [draft], skill: null, files: [] } },
  );
  /** A second Enter came before the conversation exists: the composer says why it waits. */
  const [blocked, setBlocked] = useState(false);

  const put = (a: FirstMessageAttempt) =>
    setAttempts((cur) =>
      cur.some((x) => x.clientMessageId === a.clientMessageId)
        ? cur.map((x) => (x.clientMessageId === a.clientMessageId ? a : x))
        : [...cur, a],
    );

  const refreshStaleScope = (attempt: FirstMessageAttempt, e: unknown) => {
    if (!shouldRefreshDevice(attempt, e)) return;
    // the displayed scope may be stale: read it again (the refused request's own device and
    // the one on display) and ask for consent again
    permission.clearFullAccess();
    for (const id of new Set([attempt.deviceId, device.deviceId])) {
      if (id != null) {
        void qc.invalidateQueries({ queryKey: keys.org(attempt.orgId).device(id) });
      }
    }
  };

  const restoreDraftOnFailure = (attempt: FirstMessageAttempt, e: unknown, m?: ComposerMessage) => {
    if (!m) return;
    pending.drop(attempt.clientMessageId);
    setBlocked(false);
    // the next composer marks the tokens the kernel refused (this one is gone with the remount)
    const refused = refusedTokens(e, m.draft?.segments ?? []);
    const later = opts.nextDraft();
    const original =
      m.draft !== undefined && refused.length > 0 ? { ...m.draft, refused } : m.draft;
    const nextDraft = restoredDraft(original, later, attempt.state === "outcome-unknown");
    setRestore((r) => ({ n: r.n + 1, ...(nextDraft !== undefined ? { draft: nextDraft } : {}) }));
  };

  /**
   * Sends one attempt. From the composer (`m`), the page switches to the conversation layout
   * with the pending bubble and navigates on success; Retry original from the recovery line
   * leaves the composer and its newer draft alone and offers the conversation's link instead.
   */
  const run = async (attempt: FirstMessageAttempt, m?: ComposerMessage): Promise<SendResult> => {
    inFlight.current = true;
    setError(undefined);
    put(attempt);
    if (m) pending.add(attempt.message);
    try {
      const { conversation } = await create.mutateAsync({
        orgId: attempt.orgId,
        serializedBody: attempt.serializedBody,
        grantDeviceId: attempt.hasDeviceGrant ? attempt.deviceId : null,
        files: (attempt.message.files?.length ?? 0) > 0,
        // this tab's clock at the send: the working line's backstop counts from it
        sentAt: Date.now(),
      });
      // the conversation exists whatever happens to this page: the sidebar shows it
      void qc.invalidateQueries({ queryKey: keys.org(attempt.orgId).conversationGroupsAll() });
      if (!alive.current) return { ok: true };
      put(settleFirstMessage(attempt, { conversationId: conversation.id }));
      if (m) {
        setBlocked(false);
        carryNextDraft(qc, opts.accountId, orgId, conversation.id, opts.nextDraft());
        router.replace(`/chat/${encodeURIComponent(conversation.id)}`);
      }
      return { ok: true };
    } catch (e) {
      if (!alive.current) return { ok: false, error: e };
      const settled = settleFirstMessage(attempt, { error: e });
      put(settled);
      setError(errorMessage(e));
      if (settled.state === "rejected") location.refresh(refusedProject(settled, e));
      refreshStaleScope(settled, e);
      restoreDraftOnFailure(settled, e, m);
      return { ok: false, error: e };
    } finally {
      inFlight.current = false;
    }
  };

  const buildTargetRequest = async (
    target: ConversationTargetItem,
    m: ComposerMessage,
  ): Promise<{ request: FirstMessageRequest } | { error: SendResult }> => {
    if (device.deviceId === undefined)
      return { error: { ok: false, error: new Error("no device") } };
    if (m.tokens?.length || m.skill) {
      setError(t("targetNoReferences"));
      return {
        error: { ok: false, error: new Error("A local target cannot resolve inline references") },
      };
    }
    if ((m.files?.length ?? 0) > 0) {
      setError(t("targetNoFiles"));
      return { error: { ok: false, error: new Error("a local agent takes text only") } };
    }
    const { option, scope, launchIsCurrent, askReview } = launchReview;
    const launch = option?.launch;
    const mismatched =
      target.extension === "local-agents" &&
      (!launch || launch.agent !== target.target.key || launch.mode !== option?.id);
    const missingReviewPath =
      option?.policy?.requiresOwnerReview && (!launch || (device.project && !device.projectPath));
    if (mismatched || !launchIsCurrent() || missingReviewPath) {
      setError(t(targetDevice?.restarting ? "restarting" : "noLaunch"));
      return { error: { ok: false, error: new Error("No matching local mode") } };
    }
    const request: FirstMessageRequest = {
      target: { extension: target.extension, targetKey: target.target.key },
      message: { text: m.text },
      ...place,
      ...targetChoice.picks,
    };
    if (scope && option) {
      inFlight.current = true;
      const accepted = await askReview(scope, option.label[locale]);
      inFlight.current = false;
      if (!accepted || !alive.current)
        return { error: { ok: false, error: new Error("Cancelled") } };
      if (!launchIsCurrent()) {
        setError(t("noLaunch"));
        return {
          error: { ok: false, error: new Error("Local launch changed while awaiting review") },
        };
      }
      request.confirmedLaunch = scope;
    }
    return { request };
  };

  const send = async (m: ComposerMessage): Promise<SendResult> => {
    if (unavailable || (!local && device.isCurrent?.() === false))
      return { ok: false, error: new Error("Location unavailable") };
    if (!agent && !pickedTarget) return { ok: false, error: new Error("no agent") };
    if (inFlight.current) return { ok: false, error: new Error("a first message is on its way") };

    let request: FirstMessageRequest;
    if (pickedTarget !== undefined) {
      const built = await buildTargetRequest(pickedTarget, m);
      if ("error" in built) return built.error;
      request = built.request;
    } else {
      // never reached here (no recorded profile is passed): an Auto choice without consent never sends
      if (!agent || permission.selection === null)
        return { ok: false, error: new Error("Auto needs its confirmation") };
      request = {
        agentId: agent.id,
        message: {
          text: m.text,
          ...(m.tokens !== undefined ? { tokens: m.tokens } : {}),
          ...(m.files !== undefined ? { files: m.files } : {}),
          ...(m.skill !== undefined ? { skill: m.skill } : {}),
          ...selection.pending,
        },
        permission: permission.selection,
        ...place,
      };
    }

    // The same request again is the original's retry (same id, same bytes); anything changed is
    // a new logical request with an id of its own, even when the composer kept its draft's id.
    const original = recoverableFor(attempts, firstMessageIntent(orgId, request));
    if (original) return run(retryFirstMessage(original), m);
    const taken = attempts.some((a) => a.clientMessageId === m.clientMessageId);
    return run(
      startFirstMessage(orgId, request, m, taken ? newClientMessageId() : m.clientMessageId),
      m,
    );
  };

  /** The composer's current choices, to tell an attempt whose choices have since changed. */
  const currentControls = computeCurrentControls({
    orgId,
    pickedTarget,
    agent,
    permissionSelection: permission.selection,
    scope: launchReview.scope,
    place,
    targetPicks: targetChoice.picks,
    selectionPending: selection.pending,
  });

  /** A recovery line names its attempt: the start of its text, its profile and its device. */
  const summaryOf = (a: FirstMessageAttempt) => {
    const text = a.message.text.trim();
    const excerpt = text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text;
    const on = a.deviceId === null ? undefined : devicesItems?.find((e) => e.id === a.deviceId);
    if (a.profile === null)
      return t("firstSend.summaryTarget", {
        text: excerpt,
        device: on ? nameOf(on) : "—",
      });
    const profile = t(`permission.profile.${PROFILE_KEY[a.profile]}`);
    return a.deviceId === null
      ? t("firstSend.summaryNoDevice", { text: excerpt, profile })
      : t("firstSend.summary", { text: excerpt, profile, device: on ? nameOf(on) : "—" });
  };

  /** Retry original from the recovery line: the stored bytes, whatever the composer holds now. */
  const retryOriginal = (a: FirstMessageAttempt) => {
    if (inFlight.current) return;
    void run(retryFirstMessage(a));
  };

  /** An attempt is on its way (also a Retry original, which keeps the new layout). */
  const sending = attempts.some((a) => a.state === "sending");

  return {
    attempts,
    restore,
    blocked,
    setBlocked,
    send,
    currentControls,
    summaryOf,
    retryOriginal,
    sending,
  };
}

/** Unknown sends have their own recovery action. Never fold their text into a new submission. */
function restoredDraft(
  original: ComposerDraft | undefined,
  later: ComposerDraft | undefined,
  unknown: boolean,
) {
  if (!later || (blank(later.segments) && later.files.length === 0)) return original;
  if (!original || unknown) return later;
  const newer = original.skill
    ? withoutTokens(later.segments, (t) => t.kind === "skill")
    : later.segments;
  // Each mounted composer numbers files from f1. Only server IDs identify the same upload.
  const files = [
    ...original.files,
    ...later.files.filter((f) => !f.id || !original.files.some((o) => o.id === f.id)),
  ].map((file, i) => ({ ...file, key: `f${i + 1}` }));
  const separator = blank(original.segments) || blank(newer) ? [] : ["\n"];
  return {
    ...original,
    files,
    skill: original.skill ?? later.skill,
    segments: normalize([...original.segments, ...separator, ...newer]),
  };
}
