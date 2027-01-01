"use client";

export { NewConversationWorkspace } from "./new-conversation/NewConversationWorkspace";

import {
  AgentRow,
  type AgentRowItem,
  type ConversationPageProps,
  Greeting,
  isTouchPointer,
  QuickActionList,
  QuickActions,
  Stack,
  untitledLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { type Agent, avatarValue } from "../../lib/agents";
import {
  type ConversationTargetItem,
  targetAvatar,
  targetRowId,
} from "../../lib/conversation-targets";
import type { LocationRef } from "../../lib/conversations";
import { deviceHasOwner } from "../../lib/devices";
import { extensionLabel } from "../../lib/extension-label";
import { type GreetingLines, greetingBucket, pickGreeting } from "../../lib/greeting";
import { orderAgents } from "../../lib/new-conversation-agent";
import { canEditAgent } from "../../lib/org-settings";
import { agentsQuery } from "../../lib/query/agents";
import { retryOnMountOf } from "../../lib/query/client";
import { modelsQuery } from "../../lib/query/conversation";
import { conversationGroupsQuery } from "../../lib/query/shell";
import { ExtensionSlot } from "../extension-ui/ExtensionSlot";
import { useSession } from "../shell/session";
import { useResolvedTheme } from "../theme-root";
import { useDeviceName } from "../use-device-name";
import { useEnableAsk } from "../use-enable-ask";
import { ComposerBar, type ComposerControl } from "./ComposerBar";
import { firstMessagePlace } from "./first-message-attempt";
import { FirstSendNotices } from "./new-conversation/FirstSendNotices";
import { useFileSeeding } from "./new-conversation/useFileSeeding";
import { useFirstSend } from "./new-conversation/useFirstSend";
import { useLocalLaunchReview } from "./new-conversation/useLocalLaunchReview";
import { PendingBubbles, usePendingSends } from "./PendingBubbles";
import { usePermissionChoice } from "./PermissionPicker";
import { PlanningBlock } from "./Thread";
import { useDraftLocation } from "./useDraftLocation";
import {
  cloudSelection,
  useDeviceChoice,
  useDraftDiscovery,
  useSelection,
  useTargetChoice,
} from "./useSelection";

function scopeTargetOf(
  pickedTarget: ConversationTargetItem | undefined,
  local: boolean,
  requested: string | null,
  agent: Agent | undefined,
) {
  if (pickedTarget) return [pickedTarget.extension, pickedTarget.target.key];
  return local ? requested : agent?.id;
}

function selectedRowIdOf(
  pickedTarget: ConversationTargetItem | undefined,
  agent: Agent | undefined,
): string | undefined {
  if (pickedTarget !== undefined) return targetRowId(pickedTarget);
  return agent?.id;
}

function buildRowItems(
  usable: readonly Agent[],
  targets: readonly ConversationTargetItem[],
  orgId: string,
  locale: "zh" | "en",
): AgentRowItem[] {
  // the person's agents, then the local agents (conversation targets)
  return [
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
}

function useGreetingLine(displayName: string): string | null {
  const t = useTranslations("chat");
  /** The greeting line, picked in the browser after mount (null: the placeholder). */
  const [greeting, setGreeting] = useState<string | null>(null);
  const lines = t.raw("greeting") as GreetingLines;
  // biome-ignore lint/correctness/useExhaustiveDependencies: picked once per mount, not per render
  useEffect(() => {
    setGreeting(pickGreeting(greetingBucket(new Date().getHours()), displayName, lines));
  }, []);
  return greeting;
}

function buildNewConversationSection(opts: {
  orgId: string;
  scene: boolean;
  greeting: string | null;
  singleAgent: boolean;
  name: string;
  agentId: string | null;
  rowItems: AgentRowItem[];
  selectedRowId: string | undefined;
  recentIds: string[];
  selectAgent: (id: string) => void;
  quickItems: { id: string; title: string }[];
  pickQuickAction: (id: string) => void;
  t: ReturnType<typeof useTranslations<"chat">>;
}): NonNullable<ConversationPageProps["newConversation"]> {
  const {
    orgId,
    scene,
    greeting,
    singleAgent,
    name,
    agentId,
    rowItems,
    selectedRowId,
    recentIds,
    selectAgent,
    quickItems,
    pickQuickAction,
    t,
  } = opts;
  return {
    scene,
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
              sub={singleAgent ? t("greeting.subOne", { agent: name }) : t("greeting.sub")}
            />
          ),
          agentId,
          greeting: greeting ?? "",
        }}
      />
    ),
    agents: (
      <AgentRow
        agents={rowItems}
        {...(selectedRowId !== undefined ? { selected: selectedRowId } : {})}
        recent={recentIds}
        onSelect={selectAgent}
      />
    ),
    // a phone lists them on the page (the composer's zap menu gives way there)
    ...(quickItems.length > 0
      ? { quickActions: <QuickActionList items={quickItems} onPick={pickQuickAction} /> }
      : {}),
  };
}

function NewConversationComposer({
  orgId,
  sent,
  agent,
  pickedTarget,
  local,
  unavailable,
  waitingForFiles,
  firstSend,
  composer,
  device,
  scopeKey,
  selection,
  targetChoice,
  permission,
  quickItems,
  pickQuickAction,
  name,
}: {
  orgId: string;
  sent: boolean;
  agent: Agent | undefined;
  pickedTarget: ConversationTargetItem | undefined;
  local: boolean;
  unavailable: boolean;
  waitingForFiles: boolean;
  firstSend: ReturnType<typeof useFirstSend>;
  composer: RefObject<ComposerControl | null>;
  device: ReturnType<typeof useDeviceChoice>;
  scopeKey: string;
  selection: ReturnType<typeof useSelection>;
  targetChoice: ReturnType<typeof useTargetChoice>;
  permission: ReturnType<typeof usePermissionChoice>;
  quickItems: { id: string; title: string }[];
  pickQuickAction: (id: string) => void;
  name: string;
}) {
  const t = useTranslations("chat");
  const session = useSession();
  const sendDisabled =
    (!agent && (pickedTarget === undefined || device.deviceId === undefined)) ||
    unavailable ||
    sent ||
    firstSend.sending ||
    waitingForFiles;
  const showPlace = Boolean(device.picker && (!local || pickedTarget));
  return (
    <ComposerBar
      key={`${sent ? "sent" : "new"}:${firstSend.restore.n}`}
      orgId={orgId}
      agentId={agent?.id}
      {...(agent !== undefined && canEditAgent(session.me, agent)
        ? { skillsHref: `/agents/${encodeURIComponent(agent.id)}?s=skills` }
        : {})}
      initialDraft={sent ? undefined : firstSend.restore.draft}
      textOnly={local}
      running={false}
      // one message at a time until the conversation exists (it has no queue yet); with
      // every local device offline the first send goes without one (Auto needs a device)
      sendDisabled={sendDisabled}
      onBlocked={() => {
        if (sent) firstSend.setBlocked(true);
      }}
      onSend={firstSend.send}
      control={composer}
      project={device.draftProject}
      projectBlocked={unavailable}
      {...(showPlace && device.picker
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
      {...(!sent && quickItems.length > 0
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
  );
}

/**
 * Sidebar drafts pin the location and retain agent choice, permissions and launch review.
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
function useDraftTargetSelection(opts: {
  orgId: string;
  preferredAgent: string | null;
  preferredDevice: string | null;
  locationRef: LocationRef | null;
  locale: "zh" | "en";
}) {
  const { orgId, preferredAgent, preferredDevice, locationRef, locale } = opts;
  const agentsQ = agentsQuery(orgId);
  const agentsRead = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) });
  const agents = agentsRead.data?.agents;
  const groupsQ = conversationGroupsQuery(orgId);
  const groups = useQuery({ ...groupsQ, retryOnMount: retryOnMountOf(groupsQ.queryKey) });
  // A failed groups read leaves no recent agent: the first one is picked.
  const recentKnown = groups.data !== undefined || groups.error !== null;
  const [picked, setPicked] = useState<string | null>(null);
  const { ordered: usable, recent: recentIds } = orderAgents(
    agents ?? [],
    groups.data?.recentAgentIds ?? [],
    locale,
  );
  // A local row or sidebar link stays local even while its target is missing.
  const requested = picked ?? preferredAgent;
  const local = requested?.startsWith("target:") === true;
  const location = useDraftLocation(orgId, preferredDevice, locationRef);
  const targetId = local ? requested : null;
  const { targetsQ, targetsRead, devicesRead } = useDraftDiscovery(
    orgId,
    targetId,
    location.picked,
  );
  const targets = targetsRead.data?.targets ?? [];
  const pickedTarget = targets.find((x) => targetRowId(x) === requested);
  const fallbackAgent = recentKnown && !picked ? usable[0] : undefined;
  const agent = local ? undefined : (usable.find((a) => a.id === requested) ?? fallbackAgent);
  const name =
    pickedTarget !== undefined
      ? pickedTarget.target.label[locale]
      : (agent?.definition.name ?? "—");
  const rowItems = buildRowItems(usable, targets, orgId, locale);
  const missingAgent = local
    ? !pickedTarget && !targetsRead.isPending
    : !!picked && !agent && !agentsRead.isPending;
  const alternative = missingAgent && rowItems.length === 1 ? rowItems[0] : undefined;

  return {
    agentsRead,
    agents,
    usable,
    recentIds,
    setPicked,
    requested,
    local,
    location,
    targetsQ,
    targetsRead,
    devicesRead,
    targets,
    pickedTarget,
    agent,
    name,
    rowItems,
    missingAgent,
    alternative,
  };
}

export function useNewConversationPage(
  orgId: string,
  preferredAgent: string | null,
  draft: string | null,
  fileIds: readonly string[],
  draftSource: "onboarding" | null,
  preferredDevice: string | null = null,
  locationRef: LocationRef | null = null,
): ConversationPageProps {
  const t = useTranslations("chat");
  const theme = useResolvedTheme();
  const locale = useLocale() === "zh" ? "zh" : "en";
  const session = useSession();
  const [error, setError] = useState<string>();
  const {
    agentsRead,
    agents,
    usable,
    recentIds,
    setPicked,
    requested,
    local,
    location,
    targetsQ,
    targetsRead,
    devicesRead,
    targets,
    pickedTarget,
    agent,
    name,
    rowItems,
    missingAgent,
    alternative,
  } = useDraftTargetSelection({ orgId, preferredAgent, preferredDevice, locationRef, locale });
  const composer = useRef<ComposerControl>(null);
  const pending = usePendingSends(undefined);
  // Sent: the conversation layout, the pending bubble then the working line (spec §2.1).
  const sent = pending.shown.length > 0;
  const waitingForFiles = useFileSeeding({ orgId, fileIds, sent, composer });
  const greeting = useGreetingLine(session.me.account.displayName);

  const modelsQ = modelsQuery(orgId);
  const providers = useQuery({ ...modelsQ, retryOnMount: retryOnMountOf(modelsQ.queryKey) }).data
    ?.providers;
  const devices = devicesRead.data;
  const target = local ? (pickedTarget ?? null) : undefined;
  const device = useDeviceChoice(orgId, devicesRead, location, target);
  const place = firstMessagePlace(device, location.ref);
  const unavailable = location.unavailable || device.blocked === true;
  const nameOf = useDeviceName();
  const chosenDevice = devices?.items.find((e) => e.id === device.deviceId);
  const ask = useEnableAsk(orgId);
  const draftId = useId();
  const scopeKey = JSON.stringify([
    orgId,
    "draft",
    draftId,
    scopeTargetOf(pickedTarget, local, requested, agent),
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
    ...(locationRef && { initial: "request-approval" as const }),
    ...(chosenDevice &&
      deviceHasOwner(chosenDevice) && { ownerDevice: true, initial: "request-approval" as const }),
  });

  const launchReview = useLocalLaunchReview({
    locale,
    scopeKey,
    pickedTarget,
    targetDevice,
    targetChoice,
    device,
    unavailable,
    locationRef: location.ref,
    targetsQ,
    targetsDataSample: targetsRead.data,
  });

  const firstSend = useFirstSend({
    accountId: session.me.account.id,
    nextDraft: () => composer.current?.snapshot?.(),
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
    devicesItems: devices?.items,
    nameOf,
    setError,
  });

  const quickActions = agent?.profile.quickActions ?? [];
  const quickItems = quickActions.map((q, i) => ({ id: String(i), title: q.title }));
  // the zap menu and, on a phone, the list on the page: a pick fills the composer
  const pickQuickAction = (id: string) => {
    const body = quickActions[Number(id)]?.body;
    if (body !== undefined) composer.current?.fill(body);
  };
  const selectAgent = (id: string) => {
    if (!id.startsWith("target:")) device.onNative?.();
    setPicked(id);
    // the composer takes the focus, except on a touch device: switching agents never pops the keyboard
    if (!isTouchPointer()) composer.current?.focus();
  };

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
          newConversation: buildNewConversationSection({
            orgId,
            scene: theme === null,
            greeting,
            singleAgent: usable.length === 1 && targets.length === 0 && agent !== undefined,
            name,
            agentId: agent?.id ?? null,
            rowItems,
            selectedRowId: selectedRowIdOf(pickedTarget, agent),
            recentIds,
            selectAgent,
            quickItems,
            pickQuickAction,
            t,
          }),
        }),
    // the agents are on the way: the row's placeholder chips keep its box, so nothing moves
    ...(!sent && agentsRead.isPending ? { loading: { agents: true } } : {}),
    composer: (
      <Stack gap={8}>
        <FirstSendNotices
          orgId={orgId}
          error={error}
          sent={sent}
          sending={firstSend.sending}
          attempts={firstSend.attempts}
          summaryOf={firstSend.summaryOf}
          currentControls={firstSend.currentControls}
          retryOriginal={firstSend.retryOriginal}
          agents={agents}
          usableCount={usable.length}
          location={location}
          local={local}
          pickedTarget={pickedTarget}
          device={device}
          review={launchReview.review}
          reviewKey={launchReview.reviewKey}
          chosenDevice={chosenDevice}
          nameOf={nameOf}
          settleReview={launchReview.settleReview}
          missingAgent={missingAgent}
          alternative={alternative}
          selectAgent={selectAgent}
          permissionDialog={permission.dialog}
          devices={devices}
          blocked={firstSend.blocked}
          draftSource={draftSource}
        />
        <NewConversationComposer
          orgId={orgId}
          sent={sent}
          agent={agent}
          pickedTarget={pickedTarget}
          local={local}
          unavailable={unavailable}
          waitingForFiles={waitingForFiles}
          firstSend={firstSend}
          composer={composer}
          device={device}
          scopeKey={scopeKey}
          selection={selection}
          targetChoice={targetChoice}
          permission={permission}
          quickItems={quickItems}
          pickQuickAction={pickQuickAction}
          name={name}
        />
      </Stack>
    ),
    right: "none",
    onCloseRight: () => {},
  };
}
