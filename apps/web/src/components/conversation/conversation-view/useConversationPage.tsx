"use client";

import {
  type ConversationPageProps,
  RenameDialog,
  Text,
  untitledLabel,
  useNow,
  useTimeZone,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode, RefObject } from "react";
import { useContext, useMemo } from "react";
import { type Agent, avatarValue } from "../../../lib/agents";
import { targetAvatar } from "../../../lib/conversation-targets";
import type { ExternalConversationView, ExternalDisplayState } from "../../../lib/conversations";
import type { Device } from "../../../lib/devices";
import type { ProcessEntry } from "../../../lib/process";
import { agentsQuery } from "../../../lib/query/agents";
import { retryOnMountOf } from "../../../lib/query/client";
import { conversationDeviceQuery, modelsQuery } from "../../../lib/query/conversation";
import { usageTotal } from "../../../lib/subagents";
import { isIdleCompactRun } from "../../../lib/timeline";
import { useClientEventFeed } from "../../client-ext/events";
import { usePublishRunState } from "../../client-ext/run-state";
import { usePagePath } from "../../shell/path";
import { useSession } from "../../shell/session";
import { useDeviceName } from "../../use-device-name";
import { useEnableAsk } from "../../use-enable-ask";
import type { ComposerControl } from "../ComposerBar";
import { useLocalMode } from "../LocalMode";
import { LeftoverBubbles, PendingBubbles } from "../PendingBubbles";
import { useConversationPermission } from "../PermissionPicker";
import { useRightAreaSlot } from "../RightArea";
import { Thread } from "../Thread";
import { WorkspaceActions } from "../thread/WorkspaceActions";
import { useComposerUsage } from "../useComposerUsage";
import { useConversation } from "../useConversation";
import { useRootPermissionSubscription } from "../useRootPermissionSubscription";
import {
  lockedDevicePicker,
  lockedProjectPicker,
  useRecordedSelection,
  useSelection,
} from "../useSelection";
import { ConversationComposer } from "./ConversationComposer";
import {
  ExternalMeta,
  LocalStartReview,
  ProjectLine,
  RunStatsText,
  StartedBy,
} from "./ConversationMeta";
import type { RightAreaSlot } from "./types";
import {
  resolveRunState,
  resolveStatusText,
  useConversationActions,
  useProjectInspect,
} from "./useConversationActions";
import { useConversationTimeline, useLastRunParts } from "./useConversationTimeline";

function titlePathTail(
  agent: Agent | undefined,
  external: ExternalConversationView | null,
  direct: boolean,
  label: string,
) {
  if (direct) return [{ label }];
  if (agent) return [{ label: agent.definition.name, href: `/agents/${agent.id}` }];
  if (external !== null) return [{ label: external.label }];
  return [];
}

function titleAvatar(
  agent: Agent | undefined,
  external: ExternalConversationView | null,
  orgId: string,
) {
  if (agent) return avatarValue(agent, orgId);
  if (external) return targetAvatar(external.icon);
  return undefined;
}

function buildPlacePickers(opts: {
  t: ReturnType<typeof useTranslations<"chat">>;
  deviceId: string | null | undefined;
  deviceData: Device | null | undefined;
  deviceName: ReturnType<typeof useDeviceName>;
  projectName: string | undefined;
  projectUnavailable: boolean;
  inspectProject: () => void;
}) {
  const devicePicker = lockedDevicePicker(
    {
      label: opts.t("pickDevice"),
      hint: opts.t("deviceLocked"),
      deleted: opts.t("deviceDeleted"),
    },
    opts.deviceId,
    opts.deviceData,
    opts.deviceName,
  );
  // the project it is bound to, after the device in the top strip (composer menus spec §6)
  const projectPicker = devicePicker
    ? lockedProjectPicker(
        { label: opts.t("projectGroup"), hint: opts.t("projectLocked") },
        opts.projectName,
      )
    : undefined;
  if (projectPicker?.locked && opts.projectUnavailable) {
    projectPicker.locked.warning = {
      label: opts.t("project.composerUnavailable"),
      onInspect: opts.inspectProject,
    };
  }
  return { devicePicker, projectPicker };
}

function buildPageLoading(
  convLoading: boolean,
  hasConversation: boolean,
  slotLoading: RightAreaSlot["loading"],
): ConversationPageProps["loading"] | undefined {
  const loading = {
    ...(convLoading ? { thread: true } : {}),
    ...(!hasConversation ? { title: true } : {}),
    ...(slotLoading !== undefined ? { rightArea: slotLoading } : {}),
  };
  return Object.keys(loading).length > 0 ? loading : undefined;
}

function permissionRow(row: ReturnType<typeof useConversation>["conversation"]) {
  return row?.kind === "external" || row?.directReadOnly ? undefined : row;
}

// The log can advance before the refreshed detail arrives. A legacy failure
// already carries its own device link, and a reply ends the first-start wait.
function waitingForLocalStart(conv: ReturnType<typeof useConversation>) {
  if (!conv.localStartReview) return false;
  if (Object.values(conv.state.externalDrafts).some((text) => text !== "")) return false;
  const first = conv.events[0];
  return (
    first?.type === "external_user_message" &&
    first.seq === 1 &&
    first.payload.deliverySeq === 1 &&
    conv.events.every(
      (event) => event.type === "external_user_message" || event.type === "external_notice",
    )
  );
}

// Only the workspace projection elides a redundant refusal. The underlying
// process remains in the timeline used by read tracking and run details.
function coveredRefusal(block: ProcessEntry, index: number, answers: ReadonlyMap<string, number>) {
  if (!block.runId || block.state !== "finished" || (answers.get(block.runId) ?? -1) <= index)
    return false;
  if (block.pinned.length || block.backgroundRunning || !block.steps.length) return false;
  return block.steps.every(
    (step) =>
      step.kind === "tools" &&
      step.rows.length > 0 &&
      step.rows.every((tool) => tool.needsComputer && tool.row.status === "failed"),
  );
}

// Keep the optimistic row inside the same keyed list as its receipt. The
// event log stays authoritative for read positions, prompts and process grouping.
function workspaceRows(
  entries: ReturnType<typeof useConversationTimeline>["threadEntries"],
  pending: ReturnType<typeof useConversationTimeline>["pending"]["shown"],
  answers: ReadonlyMap<string, number>,
) {
  // The title's conversation details retain the full run ledger. Keep
  // limits, compaction outcomes, errors and stops in the conversation.
  const positions = new Map<string, number>();
  if (answers.size)
    entries.forEach((e, i) => {
      if (
        e.kind === "prose" &&
        e.step &&
        e.responseSeq !== undefined &&
        answers.get(e.step.runId) === e.responseSeq
      )
        positions.set(e.step.runId, i);
    });
  const visible = entries.filter((e, index) => {
    if (e.kind === "process") return !coveredRefusal(e, index, positions);
    return e.kind !== "run" || e.status !== "ok" || e.compact || e.limit !== undefined;
  });
  if (!pending.length) return visible;
  return [
    ...visible,
    ...pending.map((p) => ({
      kind: "user" as const,
      key: `client:${p.clientMessageId}`,
      clientMessageId: p.clientMessageId,
      seq: -1,
      text: p.text,
      attachments: [],
      files: [],
      pending: true as const,
    })),
  ];
}

function ConversationThread({
  orgId,
  conversationId,
  conv,
  agent,
  external,
  externalState,
  isExternal,
  ownerDevice,
  reviewing,
  deviceDataId,
  deviceLabel,
  projectOpen,
  setProjectOpen,
  projectNotice,
  composer,
  tl,
  reasoningOf,
  onRetry,
  slotThread,
}: {
  orgId: string;
  conversationId: string;
  conv: ReturnType<typeof useConversation>;
  agent: Agent | undefined;
  external: ExternalConversationView | null;
  externalState: ExternalDisplayState;
  isExternal: boolean;
  ownerDevice: string | null;
  reviewing: boolean;
  deviceDataId: string | undefined;
  deviceLabel: string | undefined;
  projectOpen: boolean;
  setProjectOpen: (open: boolean) => void;
  projectNotice: RefObject<HTMLDivElement | null>;
  composer: RefObject<ComposerControl | null>;
  tl: ReturnType<typeof useConversationTimeline>;
  reasoningOf: ReturnType<typeof useSelection>["reasoningOf"];
  onRetry: ReturnType<typeof useConversationActions>["retry"];
  slotThread: RightAreaSlot["thread"] | undefined;
}) {
  const workspace = useContext(WorkspaceActions);
  const answers = workspace?.handoffAnswers;
  const entries = useMemo(
    () => (answers ? workspaceRows(tl.threadEntries, tl.pending.shown, answers) : tl.threadEntries),
    [answers, tl.threadEntries, tl.pending.shown],
  );
  return (
    <>
      <StartedBy orgId={orgId} taskId={conv.conversation?.automationId ?? null} />
      {external !== null ? (
        <ExternalMeta
          external={external}
          deviceLabel={deviceLabel ?? null}
          externalState={externalState}
        />
      ) : null}
      <div ref={projectNotice}>
        <ProjectLine
          project={conv.conversation?.project ?? null}
          state={conv.conversation?.projectState ?? null}
          deviceId={conv.conversation?.deviceId ?? deviceDataId}
          agentId={conv.conversation?.agentId ?? undefined}
          open={projectOpen}
          onOpenChange={setProjectOpen}
        />
      </div>
      <Thread
        orgId={orgId}
        conversationId={conversationId}
        entries={entries}
        read={tl.read}
        {...(tl.latestPrompt ? { latestPrompt: tl.latestPrompt } : {})}
        info={tl.info}
        reasoningOf={reasoningOf}
        compaction={conv.compaction}
        compactionIdle={isIdleCompactRun(conv.events, conv.compaction?.runId)}
        people={conv.people}
        runLinks={{
          agentOwnerId: agent?.ownerAccountId,
          deviceId: isExternal ? ownerDevice : null,
          // a sub-agent conversation's trajectory is gated on the parent's agent: no link
          trajectory: !conv.conversation?.parentConversationId && !isExternal,
        }}
        {...(workspace?.blocked ||
        tl.active ||
        conv.conversation?.localReadOnly ||
        conv.conversation?.directReadOnly
          ? {}
          : { onRetry: workspace?.retry ?? onRetry })}
        {...(slotThread ?? {})}
      />
      {reviewing && ownerDevice ? <LocalStartReview deviceId={ownerDevice} /> : null}
      <PendingBubbles
        items={workspace ? tl.pending.shown.filter((p) => p.retry) : tl.pending.shown}
        feedbackOnly={!!workspace}
        composer={composer}
        readOnly={
          workspace?.blocked ||
          conv.conversation?.localReadOnly ||
          conv.conversation?.directReadOnly
        }
      />
      {tl.delivery && !(workspace && tl.pending.shown.length) ? (
        // The page's persistent status region announces this line once.
        <div aria-hidden="true">
          <Text variant="small" tone="muted">
            {tl.delivery}
          </Text>
        </div>
      ) : null}
    </>
  );
}

function buildConversationPageProps(opts: {
  orgId: string;
  conversationId: string;
  conv: ReturnType<typeof useConversation>;
  titlePath: NonNullable<ConversationPageProps["titleBar"]["path"]>;
  untitled: string;
  actions: ReturnType<typeof useConversationActions>;
  slot: RightAreaSlot | undefined;
  tl: ReturnType<typeof useConversationTimeline>;
  statusText: string;
  thread: ReactNode;
  composer: ConversationPageProps["composer"];
  permissionDialog: ReactNode;
  localDialog: ReactNode;
}): { page: ConversationPageProps; dialogs: ReactNode } {
  const {
    orgId,
    conversationId,
    conv,
    titlePath,
    untitled,
    actions,
    slot,
    tl,
    statusText,
    thread,
    composer,
    permissionDialog,
    localDialog,
  } = opts;
  const loading = buildPageLoading(conv.loading, conv.conversation !== undefined, slot?.loading);
  const page: ConversationPageProps = {
    ...(tl.latestPrompt ? { latestPrompt: tl.latestPrompt } : {}),
    ...(loading !== undefined ? { loading } : {}),
    titleBar: {
      path: titlePath,
      title: conv.conversation?.title ?? null,
      untitled,
      menu: actions.menu,
      properties: slot?.properties ?? { pressed: false, onToggle: () => {} },
      panels: slot?.titleBarPanels ?? [],
    },
    thread,
    // messages an older version queued, until the kernel sends them (run input spec D3)
    queue: (
      <LeftoverBubbles
        readOnly={!conv.conversation || conv.conversation.directReadOnly === true}
        orgId={orgId}
        conversationId={conversationId}
        events={conv.events}
      />
    ),
    composer,
    // the run state for screen readers (the composer's meter shows the context, the properties
    // panel the rounds)
    announce: statusText,
    ...(conv.history !== undefined
      ? { history: { state: conv.history.state, onLoadEarlier: conv.history.loadEarlier } }
      : {}),
    right: slot?.right ?? "none",
    ...(slot?.propertiesNode !== undefined ? { properties: slot.propertiesNode } : {}),
    ...(slot?.panelNode !== undefined ? { panel: slot.panelNode } : {}),
    onCloseRight: slot?.onCloseRight ?? (() => {}),
    ...(slot?.rightFull ? { rightFull: true } : {}),
    ...(slot?.onRightFullChange ? { onRightFullChange: slot.onRightFullChange } : {}),
  };
  const dialogs = (
    <>
      {actions.renaming ? (
        <RenameDialog
          value={conv.conversation?.title ?? ""}
          busy={actions.renameBusy}
          onSave={(v) => void actions.rename(v)}
          onCancel={() => actions.setRenaming(false)}
        />
      ) : null}
      {slot?.agentMap}
      {permissionDialog}
      {localDialog}
    </>
  );
  return { page, dialogs };
}

/**
 * The conversation page (`/chat/<id>`, spec §5) as `ConversationPage` props: the title bar (title,
 * rename, properties, panels), the thread built by `lib/timeline.ts`, the leftover queued messages
 * (pending bubbles), the composer (pickers; Enter interjects while a run goes) and the run state;
 * `dialogs` go next to the page. Use it in a component keyed by the conversation id: everything
 * here (drafts, picks, the right area) belongs to one conversation and never shows under another.
 */
export function useConversationPage(
  orgId: string,
  conversationId: string,
  composer: RefObject<ComposerControl | null>,
) {
  const t = useTranslations("chat");
  const ts = useTranslations("subagents");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const session = useSession();
  const viewerId = session.me.account.id;
  const conv = useConversation(orgId, conversationId, viewerId);
  const agentsQ = agentsQuery(orgId);
  const agents = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) }).data
    ?.agents;
  const agent = agents?.find((a) => a.id === conv.conversation?.agentId);
  const quickActions = agent?.profile.quickActions ?? [];
  // The title bar path `<org name> / <agent> /` before the title (spec §3.5).
  // A local agent's conversation (external, no agent) names its target instead.
  const isExternal = conv.conversation?.kind === "external";
  const external = conv.conversation?.external ?? null;
  const reviewing = waitingForLocalStart(conv);
  const externalState = reviewing
    ? "waiting"
    : (conv.conversation?.localTurn?.state ?? external?.state ?? "idle");
  const tail = titlePathTail(
    agent,
    external,
    conv.conversation?.entry === "direct",
    t("directChat"),
  );
  const path = usePagePath("org", ...tail);
  // The agent's segment leads with its avatar (16, spec §6.30), from the cached agents.
  const avatar = titleAvatar(agent, external, orgId);
  const titlePath = path.map((seg, i) =>
    i === path.length - 1 && avatar !== undefined ? { ...seg, avatar } : seg,
  );
  const modelsQ = modelsQuery(orgId);
  const providers = useQuery({ ...modelsQ, retryOnMount: retryOnMountOf(modelsQ.queryKey) }).data
    ?.providers;
  const ask = useEnableAsk(orgId);
  const scopeKey = JSON.stringify([
    orgId,
    "conversation",
    conversationId,
    external ? [external.extension, external.targetKey] : conv.conversation?.agentId,
    conv.conversation?.deviceId,
  ]);
  const selection = useSelection(providers, agent, conv.conversation?.selection, { ask, scopeKey });
  const deviceQ = conversationDeviceQuery(orgId, conversationId);
  const device = useQuery({ ...deviceQ, retryOnMount: retryOnMountOf(deviceQ.queryKey) });
  const deviceName = useDeviceName();
  const deviceLabel = device.data ? deviceName(device.data) : undefined;
  const local = useLocalMode(orgId, conversationId, conv.conversation, viewerId, deviceLabel);
  const recorded = useRecordedSelection(local.scopeKey, external, local.device);
  const { projectOpen, setProjectOpen, projectNotice, inspectProject } = useProjectInspect();

  const { devicePicker, projectPicker } = buildPlacePickers({
    t,
    // a row read before the first tool call bound the conversation says none; the device
    // query (read again after sandbox tool results) knows better
    deviceId: conv.conversation?.deviceId ?? device.data?.id,
    deviceData: device.data,
    deviceName,
    projectName: conv.conversation?.project?.name,
    projectUnavailable: Boolean(
      conv.conversation?.projectState && "unavailable" in conv.conversation.projectState,
    ),
    inspectProject,
  });
  // The permission profile (owner only; a shared viewer reads and sees nothing): editable on an
  // interactive root once confirmed, locked on a child (inherited) or an automation's.
  const permission = useConversationPermission({
    orgId,
    conversationId,
    row: permissionRow(conv.conversation),
    events: conv.events,
    deviceLabel,
  });
  useRootPermissionSubscription({
    orgId,
    accountId: viewerId,
    viewedId: conversationId,
    rootId: permission.inheritedRootId,
  });

  const tl = useConversationTimeline({
    orgId,
    conversationId,
    conv,
    accountId: viewerId,
    isExternal,
    external,
    externalState,
  });
  const ownerDevice =
    !conv.conversation?.localReadOnly && conv.conversation?.accountId === viewerId
      ? (conv.conversation.deviceId ?? null)
      : null;
  const actions = useConversationActions({
    orgId,
    conversationId,
    conv,
    selection,
    pending: tl.pending,
    sentHere: tl.sentHere,
    isRoot: tl.isRoot,
    active: tl.active,
    accountId: viewerId,
  });

  const { usageModel, contextPct, composerUsage } = useComposerUsage({
    conv,
    orgId,
    conversationId,
    session,
    deviceId: device.isSuccess && device.fetchStatus === "idle" ? device.data?.id : undefined,
    busy: tl.active || tl.pending.shown.length > 0,
    contextWindowOf: selection.contextWindowOf,
    onCompact: actions.canCompact && !actions.compactBusy ? actions.compact : undefined,
  });
  const statusText = resolveStatusText({
    isExternal,
    externalState,
    running: conv.running,
    waiting: conv.waiting,
    delivery: tl.delivery,
    last: tl.stats.last,
    t,
  });
  const statusFailed = isExternal
    ? externalState === "failed"
    : !tl.active && tl.stats.last === "failed";
  // The shell's `run=` token and the client events (client extensions spec §7.3, §7.5).
  usePublishRunState(
    conversationId,
    resolveRunState({
      isExternal,
      externalWaiting: tl.externalWaiting,
      waiting: conv.waiting,
      running: tl.running,
      statusFailed,
    }),
  );
  useClientEventFeed(conversationId, conv.events, !conv.loading);
  const lastRun = useLastRunParts(tl.base, usageModel?.model, locale);

  const now = useNow(0);
  const timeZone = useTimeZone();
  const createdAt = conv.conversation ? new Date(conv.conversation.createdAt) : new Date(now);
  const untitled = untitledLabel(createdAt, locale, timeZone);
  const totalContext =
    tl.usageAll !== undefined && tl.hasSubagents
      ? ts("contextTotal", { n: usageTotal(tl.usageAll).toLocaleString(locale) })
      : undefined;
  const slot: RightAreaSlot | undefined = useRightAreaSlot({
    orgId,
    conversationId,
    events: conv.events,
    entries: tl.entries,
    model: usageModel,
    contextPct,
    lastRun,
    ...(tl.stats.turns > 0 ? { rounds: <RunStatsText stats={tl.stats} /> } : {}),
    subagents: tl.subagents.views,
    total: totalContext,
    progress: conv.state.progress,
    untitled,
    eventsLoaded: !conv.loading,
    root: conv.conversation === undefined ? undefined : tl.ownsRoot,
    contextWindowOf: selection.contextWindowOf,
    reasoningOf: selection.reasoningOf,
  });

  const built = buildConversationPageProps({
    orgId,
    conversationId,
    conv,
    titlePath,
    untitled,
    actions,
    slot,
    tl,
    statusText,
    thread: (
      <ConversationThread
        orgId={orgId}
        conversationId={conversationId}
        conv={conv}
        agent={agent}
        external={external}
        externalState={externalState}
        isExternal={isExternal}
        ownerDevice={ownerDevice}
        reviewing={reviewing}
        deviceDataId={device.data?.id}
        deviceLabel={deviceLabel}
        projectOpen={projectOpen}
        setProjectOpen={setProjectOpen}
        projectNotice={projectNotice}
        composer={composer}
        tl={tl}
        reasoningOf={selection.reasoningOf}
        onRetry={actions.retry}
        slotThread={slot?.thread}
      />
    ),
    composer: ({ sendDisabled }) => (
      <ConversationComposer
        orgId={orgId}
        conversationId={conversationId}
        sendDisabled={sendDisabled}
        conversation={conv.conversation}
        agent={agent}
        ownerDevice={ownerDevice}
        isExternal={isExternal}
        isRoot={tl.isRoot}
        uncertain={externalState === "unknown"}
        active={tl.active}
        delivering={tl.delivery !== null}
        waitHint={reviewing ? "hold" : tl.waitHint}
        error={conv.error}
        permissionNotice={permission.notice}
        stop={conv.stop}
        stopping={conv.stopping}
        onSend={actions.send}
        local={local}
        devicePicker={devicePicker}
        projectPicker={projectPicker}
        scopeKey={scopeKey}
        selection={selection}
        recorded={recorded}
        permissionPicker={permission.picker}
        composerUsage={composerUsage}
        composer={composer}
        canCompact={actions.canCompact}
        compact={actions.compact}
        compactBusy={actions.compactBusy}
        suggestion={conv.suggestion}
        quickActions={quickActions}
        agents={slot?.agents}
      />
    ),
    permissionDialog: permission.dialog,
    localDialog: local.dialog,
  });
  return { ...built, conv, tl, permission, deviceLabel, contextPct, actions };
}
