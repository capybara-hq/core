"use client";

import {
  AgentRow,
  type AgentRowItem,
  Button,
  type ConversationPageProps,
  Greeting,
  isTouchPointer,
  LinkButton,
  QuickActionList,
  QuickActions,
  Stack,
  Text,
  untitledLabel,
  useToast,
} from "@capybara-hq/design";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useRouter } from "../../i18n/navigation";
import { avatarValue, setupReady } from "../../lib/agents";
import {
  type TargetDeviceOptions,
  targetAvatar,
  targetEfforts,
  targetRowId,
} from "../../lib/conversation-targets";
import {
  type FirstMessageRequest,
  type LocalLaunch,
  submitFirstMessage,
} from "../../lib/conversations";
import { deviceHasOwner } from "../../lib/devices";
import { extensionLabel } from "../../lib/extension-label";
import { type GreetingLines, greetingBucket, pickGreeting } from "../../lib/greeting";
import { orderAgents } from "../../lib/new-conversation-agent";
import { canEditAgent } from "../../lib/org-settings";
import { agentsQuery } from "../../lib/query/agents";
import { retryOnMountOf } from "../../lib/query/client";
import {
  attachmentLimitsQuery,
  modelsQuery,
  seedNewConversation,
} from "../../lib/query/conversation";
import { devicesQuery } from "../../lib/query/devices";
import { keys } from "../../lib/query/keys";
import { libraryFileQuery } from "../../lib/query/library";
import { useAppMutation } from "../../lib/query/mutation";
import { conversationGroupsQuery, readinessQuery } from "../../lib/query/shell";
import { conversationTargetsQuery } from "../../lib/query/targets";
import { useWorkspace } from "../../lib/query/workspace";
import { useErrorMessage } from "../../lib/use-error-message";
import { DeviceCreateDialog } from "../DeviceCreateDialog";
import { ExtensionSlot } from "../extension-ui/ExtensionSlot";
import { FormError } from "../form-error";
import { NoAccess } from "../NoAccess";
import { useSession } from "../shell/session";
import { useResolvedTheme } from "../theme-root";
import { useDeviceName } from "../use-device-name";
import { useEnableAsk } from "../use-enable-ask";
import {
  ComposerBar,
  type ComposerControl,
  type ComposerDraft,
  type ComposerMessage,
  newClientMessageId,
  refusedTokens,
} from "./ComposerBar";
import {
  type FirstMessageAttempt,
  firstMessageControls,
  firstMessageIntent,
  isRecoverable,
  recoverableFor,
  retryFirstMessage,
  settleFirstMessage,
  startFirstMessage,
} from "./first-message-attempt";
import { LaunchReview } from "./LocalMode";
import { PendingBubbles, usePendingSends } from "./PendingBubbles";
import { PROFILE_KEY, usePermissionChoice } from "./PermissionPicker";
import { PlanningBlock } from "./Thread";
import type { SendResult } from "./useConversation";
import { cloudSelection, useDeviceChoice, useSelection, useTargetChoice } from "./useSelection";

/** The new composer belongs to the current workspace and only mounts once the org can run. */
export function NewConversationWorkspace({ children }: { children: (orgId: string) => ReactNode }) {
  const ws = useWorkspace({ setup: "home" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <ReadyConversation key={ws.orgId} orgId={ws.orgId}>
      {children}
    </ReadyConversation>
  );
}

function ReadyConversation({
  orgId,
  children,
}: {
  orgId: string;
  children: (orgId: string) => ReactNode;
}) {
  const readiness = useQuery(readinessQuery(orgId)).data;
  return readiness !== undefined && setupReady(readiness) ? children(orgId) : null;
}

/** How much of an attempt's text its recovery line quotes. */
const SUMMARY_CHARS = 40;

/**
 * A new conversation (`/`, the home, spec §5.2, agent profile design §4): the greeting, the agents row,
 * the selected agent's quick actions (the composer's zap menu; on a phone also listed on the page)
 * and the composer (no agent picker: the row picks). The agent
 * is `?agent=` when usable, else the one most recently talked to, else the first in the row's
 * order. The greeting is picked after mount (the server draws its same-height placeholder, so the
 * first paint matches). A quick action fills the composer (one ⌘Z step brings the text back).
 * Nothing is created before the first send: it posts `POST /conversations/first-message` with the
 * message, any model / effort pick and the permission profile chosen in the composer (created
 * with it atomically, never created and then changed), then replaces the URL with the new
 * conversation's. The agents, the most recent agent (the sidebar's first group) and the models
 * come from the query cache.
 *
 * Each first send is an attempt this page owns above the composer's remount
 * (`first-message-attempt.ts`): its id and request bytes are frozen once. No answer leaves its
 * outcome unknown and an unchanged send retries it with the same bytes (the kernel answers the
 * same conversation); a changed send is a new request with a new id, and the earlier one keeps
 * its Retry original. A 409 drops an Auto consent and reads the device's scope again: the
 * person chooses the mode again, nothing resends on its own.
 *
 * The send is instant (conversation send spec §2.1): the page switches to the conversation layout
 * at once with the pending bubble and the working line; the create's answer seeds the new
 * conversation's cache, and the URL changes without waiting for the sidebar's groups. A failed
 * create goes back to the new conversation with the draft in the composer.
 *
 * `draft` (from a setup guide or the onboarding checklist) is the composer's first text: read once at
 * mount (a later address change leaves the text alone), never sent until the person sends it, and
 * never focused into on a touch device (the composer only takes the text).
 */
export function useNewConversationPage(
  orgId: string,
  preferredAgent: string | null,
  draft: string | null,
  fileIds: readonly string[],
  draftSource: "onboarding" | null,
  preferredDevice: string | null = null,
): ConversationPageProps {
  const t = useTranslations("chat");
  const theme = useResolvedTheme();
  const locale = useLocale() === "zh" ? "zh" : "en";
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const toast = useToast();
  const session = useSession();
  const agentsQ = agentsQuery(orgId);
  const agentsRead = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) });
  const agents = agentsRead.data?.agents;
  const groupsQ = conversationGroupsQuery(orgId);
  const groups = useQuery({ ...groupsQ, retryOnMount: retryOnMountOf(groupsQ.queryKey) });
  // A failed groups read leaves no recent agent: the first one is picked.
  const recentKnown = groups.data !== undefined || groups.error !== null;
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const { ordered: usable, recent: recentIds } = orderAgents(
    agents ?? [],
    groups.data?.groups ?? [],
    locale,
  );
  // Until the recent agent is known, nothing is picked (the default would flip under the person).
  const targetsQ = conversationTargetsQuery(orgId);
  const targetsRead = useQuery({ ...targetsQ, retryOnMount: retryOnMountOf(targetsQ.queryKey) });
  const targets = targetsRead.data?.targets ?? [];
  // A local agent picked in the row (its id never equals an agent's): no agent then.
  // (`/?agent=target:<extension>:<key>` starts with one picked, as a sidebar group's plus button does)
  const requested = picked ?? preferredAgent;
  const local = requested?.startsWith("target:") === true;
  const pickedTarget = targets.find((x) => targetRowId(x) === requested);
  const fromGroup = picked === null && local && preferredDevice !== null;
  const agent = local
    ? undefined
    : (usable.find((a) => a.id === picked) ??
      usable.find((a) => a.id === preferredAgent) ??
      (recentKnown ? usable[0] : undefined));
  const composer = useRef<ComposerControl>(null);
  const pending = usePendingSends(undefined);
  // Sent: the conversation layout, the pending bubble then the working line (spec §2.1).
  const sent = pending.shown.length > 0;
  const limitsQ = attachmentLimitsQuery(orgId);
  const limits = useQuery({
    ...limitsQ,
    enabled: fileIds.length > 0,
    retryOnMount: retryOnMountOf(limitsQ.queryKey),
  });
  const fileReads = useQueries({
    queries: fileIds.map((id) => {
      const query = libraryFileQuery(orgId, id);
      return { ...query, retryOnMount: retryOnMountOf(query.queryKey) };
    }),
  });
  const fileScope = JSON.stringify(fileIds);
  const seeded = useRef<string | null>(null);
  const [appliedFileScope, setAppliedFileScope] = useState<string | null>(null);
  const waitingForFiles = fileIds.length > 0 && appliedFileScope !== fileScope;
  // Only the current URL can seed the editable composer. Remember the batch after removal or a
  // failed send restores the draft. While sending, leave new seeds for that editable composer.
  useEffect(() => {
    if (sent || seeded.current === fileScope || composer.current === null) return;
    if (fileIds.length > 0 && (limits.isPending || fileReads.some((read) => read.isPending)))
      return;
    seeded.current = fileScope;
    setAppliedFileScope(fileScope);
    const files = fileReads.flatMap((read, i) =>
      read.isSuccess && read.data.file?.id === fileIds[i] ? [read.data.file] : [],
    );
    composer.current.addLibraryFiles(files);
    const failure = fileReads.find((read) => read.isError);
    if (failure !== undefined) toast.error(errorMessage(failure.error));
  }, [sent, limits.isPending, fileScope, fileIds, fileReads, toast, errorMessage]);
  /** The greeting line, picked in the browser after mount (null: the placeholder). */
  const [greeting, setGreeting] = useState<string | null>(null);
  const displayName = session.me.account.displayName;
  const lines = t.raw("greeting") as GreetingLines;
  // biome-ignore lint/correctness/useExhaustiveDependencies: picked once per mount, not per render
  useEffect(() => {
    setGreeting(pickGreeting(greetingBucket(new Date().getHours()), displayName, lines));
  }, []);
  const modelsQ = modelsQuery(orgId);
  const providers = useQuery({ ...modelsQ, retryOnMount: retryOnMountOf(modelsQ.queryKey) }).data
    ?.providers;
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
  const devicesQ = devicesQuery(orgId);
  const devicesRead = useQuery({
    ...devicesQ,
    retryOnMount: retryOnMountOf(devicesQ.queryKey),
  });
  const devices = devicesRead.data;
  const device = useDeviceChoice(
    orgId,
    devicesRead,
    local ? (pickedTarget?.target.devices ?? []) : undefined,
    fromGroup ? preferredDevice : null,
  );
  const nameOf = useDeviceName();
  const chosenDevice = devices?.items.find((e) => e.id === device.deviceId);
  const ask = useEnableAsk(orgId);
  const draftId = useId();
  const scopeKey = JSON.stringify([
    orgId,
    "draft",
    draftId,
    pickedTarget
      ? [pickedTarget.extension, pickedTarget.target.key]
      : local
        ? requested
        : agent?.id,
    device.deviceId,
  ]);
  const selection = useSelection(providers, agent, undefined, {
    newConversation: true,
    ask,
    scopeKey,
  });
  const targetDevice = pickedTarget?.target.devices.find((d) => d.deviceId === device.deviceId);
  const targetChoice = useTargetChoice(scopeKey, targetDevice, pickedTarget?.target.icon);
  // The profile the first message carries; Auto only through its confirmation, for the
  // device and scope on display (none without a device: no preview is read).
  const permission = usePermissionChoice({
    orgId,
    deviceId: device.deviceId,
    project: device.project,
    deviceLabel: chosenDevice ? nameOf(chosenDevice) : "—",
    context: "new",
    ...(chosenDevice &&
      deviceHasOwner(chosenDevice) && { ownerDevice: true, initial: "request-approval" as const }),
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
  /** A second ↵ came before the conversation exists: the composer says why it waits. */
  const [blocked, setBlocked] = useState(false);

  const put = (a: FirstMessageAttempt) =>
    setAttempts((cur) =>
      cur.some((x) => x.clientMessageId === a.clientMessageId)
        ? cur.map((x) => (x.clientMessageId === a.clientMessageId ? a : x))
        : [...cur, a],
    );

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
        router.replace(`/chat/${encodeURIComponent(conversation.id)}`);
      }
      return { ok: true };
    } catch (e) {
      if (!alive.current) return { ok: false, error: e };
      const settled = settleFirstMessage(attempt, { error: e });
      put(settled);
      setError(errorMessage(e));
      if (settled.conflict || (settled.state === "rejected" && attempt.hasDeviceGrant)) {
        // the displayed scope may be stale: read it again (the refused request's own device and
        // the one on display) and ask for consent again
        permission.clearFullAccess();
        for (const id of new Set([attempt.deviceId, device.deviceId]))
          if (id != null) {
            void qc.invalidateQueries({ queryKey: keys.org(attempt.orgId).device(id) });
          }
      }
      if (m) {
        pending.drop(attempt.clientMessageId);
        setBlocked(false);
        // the next composer marks the tokens the kernel refused (this one is gone with the
        // remount)
        const refused = refusedTokens(e, m.draft?.segments ?? []);
        const draft =
          m.draft !== undefined && refused.length > 0 ? { ...m.draft, refused } : m.draft;
        setRestore((r) => ({ n: r.n + 1, ...(draft !== undefined ? { draft } : {}) }));
      }
      return { ok: false, error: e };
    } finally {
      inFlight.current = false;
    }
  };

  const [review, setReview] = useState<{
    key: string;
    launch: LocalLaunch;
    label: string;
    answer: (yes: boolean) => void;
  }>();
  const selectedMode = (d: TargetDeviceOptions | undefined) =>
    d?.modes.find((m) => m.id === targetChoice.picks.mode);
  const option = selectedMode(targetDevice);
  // Resolve the label and launch together. An unchanged mode id need not mean unchanged consent.
  const reviewKeyFor = (d: TargetDeviceOptions | undefined) => {
    const mode = selectedMode(d);
    return JSON.stringify([
      scopeKey,
      device.project,
      device.projectPath,
      targetChoice.picks,
      d?.ready,
      d?.restarting,
      mode?.label[locale],
      mode?.launch,
      mode?.policy,
    ]);
  };
  const reviewKey = reviewKeyFor(targetDevice);
  // Query notifications may reach React after the user clicks confirm. Read the cache again
  // before accepting the launch. The kernel still authorizes the enrollment and mode.
  const launchIsCurrent = () => {
    const current = qc
      .getQueryData<NonNullable<typeof targetsRead.data>>(targetsQ.queryKey)
      ?.targets.find(
        (t) => t.extension === pickedTarget?.extension && t.target.key === pickedTarget?.target.key,
      )
      ?.target.devices.find((d) => d.deviceId === device.deviceId);
    const { model, effort } = targetChoice.picks;
    return (
      current !== undefined &&
      current.ready !== false &&
      !current.restarting &&
      reviewKeyFor(current) === reviewKey &&
      (model === undefined || current.models.some((m) => m.id === model)) &&
      (effort === undefined || targetEfforts(current, model).includes(effort))
    );
  };
  useEffect(() => {
    if (review && review.key !== reviewKey) {
      review.answer(false);
      setReview(undefined);
    }
  }, [review, reviewKey]);
  const send = async (m: ComposerMessage): Promise<SendResult> => {
    if (!agent && !pickedTarget) return { ok: false, error: new Error("no agent") };
    if (inFlight.current) return { ok: false, error: new Error("a first message is on its way") };
    let request: FirstMessageRequest;
    if (pickedTarget !== undefined) {
      if (device.deviceId === undefined) return { ok: false, error: new Error("no device") };
      if (m.tokens?.length || m.skill) {
        setError(t("targetNoReferences"));
        return { ok: false, error: new Error("A local target cannot resolve inline references") };
      }
      if ((m.files?.length ?? 0) > 0) {
        setError(t("targetNoFiles"));
        return { ok: false, error: new Error("a local agent takes text only") };
      }
      const launch = option?.launch;
      const mismatched =
        pickedTarget.extension === "local-agents" &&
        (!launch || launch.agent !== pickedTarget.target.key || launch.mode !== option?.id);
      if (
        mismatched ||
        !launchIsCurrent() ||
        (option?.policy?.requiresOwnerReview &&
          (!launch || (device.project && !device.projectPath)))
      ) {
        setError(t(targetDevice?.restarting ? "restarting" : "noLaunch"));
        return { ok: false, error: new Error("No matching local mode") };
      }
      request = {
        target: { extension: pickedTarget.extension, targetKey: pickedTarget.target.key },
        message: { text: m.text },
        deviceId: device.deviceId,
        ...(device.project !== undefined ? { project: device.project } : {}),
        ...targetChoice.picks,
      };
      if (option?.policy?.requiresOwnerReview && launch) {
        const confirmedLaunch = {
          deviceId: device.deviceId,
          agent: launch.agent,
          mode: launch.mode,
          root: device.projectPath ?? `~/.capybara/workspace/${device.deviceId}`,
        };
        inFlight.current = true;
        const accepted = await new Promise<boolean>((answer) =>
          setReview({
            key: reviewKey,
            launch: confirmedLaunch,
            label: option.label[locale],
            answer,
          }),
        );
        inFlight.current = false;
        if (!accepted || !alive.current) return { ok: false, error: new Error("Cancelled") };
        if (!launchIsCurrent()) {
          setError(t("noLaunch"));
          return { ok: false, error: new Error("Local launch changed while awaiting review") };
        }
        request.confirmedLaunch = confirmedLaunch;
      }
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
        ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
        ...(device.project !== undefined ? { project: device.project } : {}),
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
  const currentControls =
    pickedTarget !== undefined
      ? firstMessageControls(orgId, {
          target: { extension: pickedTarget.extension, targetKey: pickedTarget.target.key },
          message: { text: "" },
          ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
          ...(device.project !== undefined ? { project: device.project } : {}),
          ...targetChoice.picks,
        })
      : agent && permission.selection !== null
        ? firstMessageControls(orgId, {
            agentId: agent.id,
            message: { text: "", ...selection.pending },
            permission: permission.selection,
            ...(device.deviceId !== undefined ? { deviceId: device.deviceId } : {}),
            ...(device.project !== undefined ? { project: device.project } : {}),
          })
        : undefined;
  /** A recovery line names its attempt: the start of its text, its profile and its device. */
  const summaryOf = (a: FirstMessageAttempt) => {
    const text = a.message.text.trim();
    const excerpt = text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text;
    const on = a.deviceId === null ? undefined : devices?.items.find((e) => e.id === a.deviceId);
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

  const name =
    pickedTarget !== undefined
      ? pickedTarget.target.label[locale]
      : (agent?.definition.name ?? "—");
  // the person's agents, then the local agents (conversation targets)
  const rowItems: AgentRowItem[] = [
    ...usable.map((a) => ({
      id: a.id,
      name: a.definition.name,
      description: a.profile.description,
      avatar: avatarValue(a, orgId),
    })),
    ...targets.map((x) => ({
      id: targetRowId(x),
      name: x.target.label[locale],
      description:
        x.target.description?.[locale] ??
        extensionLabel({ name: x.extension, displayName: x.displayName }, locale),
      avatar: targetAvatar(x.target.icon),
    })),
  ];
  const alternative =
    local && !pickedTarget && !targetsRead.isPending && rowItems.length === 1
      ? rowItems[0]
      : undefined;
  const quickActions = agent?.profile.quickActions ?? [];
  const quickItems = quickActions.map((q, i) => ({ id: String(i), title: q.title }));
  // the zap menu and, on a phone, the list on the page: a pick fills the composer
  const pickQuickAction = (id: string) => {
    const body = quickActions[Number(id)]?.body;
    if (body !== undefined) composer.current?.fill(body);
  };
  const selectAgent = (id: string) => {
    setPicked(id);
    // the composer takes the focus, except on a touch device: switching agents never pops the keyboard
    if (!isTouchPointer()) composer.current?.focus();
  };
  /** An attempt is on its way (also a Retry original, which keeps the new layout). */
  const sending = attempts.some((a) => a.state === "sending");
  return {
    titleBar: {
      title: null,
      untitled: sent ? untitledLabel(new Date(), locale) : "",
      menu: [],
      properties: { pressed: false, onToggle: () => {} },
      panels: [],
    },
    ...(sent
      ? {
          // the first message's block stands at once: its head and the planning row (spec §1.3)
          thread: (
            <>
              <PendingBubbles items={pending.shown} />
              <PlanningBlock />
            </>
          ),
        }
      : {
          newConversation: {
            scene: theme === null,
            // a plugin may replace the hero (client extensions spec §6.2); Greeting is the default
            greeting: (
              <ExtensionSlot
                slot="conversation.empty"
                args={{ orgId }}
                host={{
                  builtin: (
                    <Greeting
                      text={greeting}
                      // one usable agent draws no row: nothing to choose, so the line names it
                      sub={
                        usable.length === 1 && targets.length === 0 && agent
                          ? t("greeting.subOne", { agent: name })
                          : t("greeting.sub")
                      }
                    />
                  ),
                  agentId: agent?.id ?? null,
                  greeting: greeting ?? "",
                }}
              />
            ),
            agents: (
              <AgentRow
                agents={rowItems}
                {...(pickedTarget !== undefined
                  ? { selected: targetRowId(pickedTarget) }
                  : agent
                    ? { selected: agent.id }
                    : {})}
                recent={recentIds}
                onSelect={selectAgent}
              />
            ),
            // a phone lists them on the page (the composer's zap menu gives way there)
            ...(quickItems.length > 0
              ? {
                  quickActions: <QuickActionList items={quickItems} onPick={pickQuickAction} />,
                }
              : {}),
          },
        }),
    // the agents are on the way: the row's placeholder chips keep its box, so nothing moves
    ...(!sent && agentsRead.isPending ? { loading: { agents: true } } : {}),
    composer: (
      <Stack gap={8}>
        {error !== undefined && <FormError message={error} />}
        {!sent && !sending
          ? attempts.map((a) =>
              isRecoverable(a) ? (
                <Stack key={a.clientMessageId} direction="row" gap={8} align="center" wrap>
                  <Text variant="small" tone="muted">
                    {t(a.conflict ? "firstSend.conflict" : "firstSend.unconfirmed")} {summaryOf(a)}{" "}
                    {t(
                      currentControls !== undefined && currentControls !== a.controlsKey
                        ? "firstSend.changed"
                        : "firstSend.newRequest",
                    )}
                  </Text>
                  <Button variant="ghost" onClick={() => retryOriginal(a)}>
                    {t("firstSend.retryOriginal")}
                  </Button>
                </Stack>
              ) : a.state === "resolved" && a.result ? (
                // resolved by Retry original: its own conversation, the newer draft stays here
                <LinkButton
                  key={a.clientMessageId}
                  href={`/chat/${encodeURIComponent(a.result.conversationId)}`}
                >
                  {t("firstSend.open")}
                </LinkButton>
              ) : null,
            )
          : null}
        {agents !== undefined && usable.length === 0 ? <FormError message={t("noAgents")} /> : null}
        {!sent && device.unavailable !== undefined ? (
          <Text variant="small" tone="muted">
            {device.unavailable}
          </Text>
        ) : null}
        {review && review.key === reviewKey && (
          <LaunchReview
            launch={review.launch}
            label={review.label}
            full
            name={chosenDevice ? nameOf(chosenDevice) : review.launch.deviceId}
            cancel={() => {
              review.answer(false);
              setReview(undefined);
            }}
            confirm={() => {
              review.answer(true);
              setReview(undefined);
            }}
          />
        )}
        {pickedTarget?.target.devices.some((d) => d.restarting) && !device.deviceId && (
          <Text tone="warn">{t("restarting")}</Text>
        )}
        {local && !pickedTarget && !targetsRead.isPending && (
          <Stack direction="row" align="center" gap={8} wrap>
            <Text tone="warn">{t("targetNotReady")}</Text>
            {alternative && (
              <Button variant="secondary" onClick={() => selectAgent(alternative.id)}>
                {t("switchTarget", { name: alternative.name })}
              </Button>
            )}
          </Stack>
        )}
        {permission.dialog}
        {device.create && devices ? (
          // the device picker's "New device": the Devices page's dialog (it opens the new device)
          <DeviceCreateDialog
            orgId={orgId}
            providers={devices.providers}
            defaultProvider={devices.defaultProvider}
            onClose={device.create.onClose}
          />
        ) : null}
        {sent && blocked ? (
          <Text variant="small" tone="muted">
            {t("sendAfterCreate")}
          </Text>
        ) : null}
        {!sent && draftSource === "onboarding" ? (
          <Text variant="small" tone="muted">
            {t("onboardingDraft")}
          </Text>
        ) : null}
        <ComposerBar
          key={`${sent ? "sent" : "new"}:${restore.n}`}
          orgId={orgId}
          agentId={agent?.id}
          {...(agent !== undefined && canEditAgent(session.me, agent)
            ? { skillsHref: `/agents/${encodeURIComponent(agent.id)}?s=skills` }
            : {})}
          initialDraft={sent ? undefined : restore.draft}
          textOnly={local}
          running={false}
          // one message at a time until the conversation exists (it has no queue yet); with
          // every local device offline the first send goes without one (Auto needs a device)
          sendDisabled={
            (!agent && (pickedTarget === undefined || device.deviceId === undefined)) ||
            sent ||
            sending ||
            waitingForFiles
          }
          onBlocked={() => {
            if (sent) setBlocked(true);
          }}
          onSend={send}
          control={composer}
          {...(device.deviceId !== undefined && device.project !== undefined
            ? { project: { deviceId: device.deviceId, name: device.project } }
            : {})}
          {...(device.picker && (!local || pickedTarget)
            ? {
                place: {
                  device: device.picker,
                  ...(device.projectPicker ? { project: device.projectPicker } : {}),
                },
              }
            : {})}
          selection={
            local
              ? targetChoice.selection
              : cloudSelection(scopeKey, selection, permission.picker, t("permission.modeSwitch"))
          }
          // the agent's quick actions: a zap menu after +, none without any
          {...(!sent && quickActions.length > 0
            ? {
                quickActions: (
                  <QuickActions
                    // keyed by agent: another agent's menu starts closed
                    key={agent?.id ?? ""}
                    items={quickItems}
                    onPick={pickQuickAction}
                  />
                ),
              }
            : {})}
          placeholder={t("newPlaceholder", { agent: name })}
        />
      </Stack>
    ),
    right: "none",
    onCloseRight: () => {},
  };
}
