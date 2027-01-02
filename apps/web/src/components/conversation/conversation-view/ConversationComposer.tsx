"use client";

import {
  AgentsChip,
  Button,
  type PickerProps,
  QuickActions,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode, RefObject } from "react";
import type { Agent } from "../../../lib/agents";
import type { Conversation } from "../../../lib/conversations";
import { directDraftKey } from "../../../lib/direct-draft";
import { canEditAgent } from "../../../lib/org-settings";
import type { composerWait } from "../../../lib/timeline";
import { FormError } from "../../form-error";
import { useSession } from "../../shell/session";
import { ComposerBar, type ComposerControl, type ComposerMessage } from "../ComposerBar";
import type { useLocalMode } from "../LocalMode";
import { LocalServiceNotice } from "../LocalServiceNotice";
import type { useComposerUsage } from "../useComposerUsage";
import type { SendResult, useConversation } from "../useConversation";
import { cloudSelection, type useRecordedSelection, type useSelection } from "../useSelection";
import type { RightAreaSlot } from "./types";

function ownerDraftKey(conversation: Conversation | undefined, accountId: string, orgId: string) {
  if (conversation?.entry !== "direct" || conversation.accountId !== accountId) return undefined;
  return directDraftKey(accountId, orgId, conversation.id);
}

export function ConversationComposer({
  orgId,
  conversationId,
  sendDisabled,
  conversation,
  agent,
  ownerDevice,
  reviewing,
  isExternal,
  isRoot,
  active,
  uncertain,
  delivering,
  waitHint,
  error,
  permissionNotice,
  stop,
  stopping,
  onSend,
  local,
  devicePicker,
  projectPicker,
  scopeKey,
  selection,
  recorded,
  permissionPicker,
  composerUsage,
  composer,
  canCompact,
  compact,
  compactBusy,
  suggestion,
  quickActions,
  agents,
}: {
  orgId: string;
  conversationId: string;
  sendDisabled: boolean;
  conversation: Conversation | undefined;
  agent: Agent | undefined;
  ownerDevice: string | null;
  reviewing: boolean;
  isExternal: boolean;
  isRoot: boolean;
  active: boolean;
  uncertain: boolean;
  delivering: boolean;
  waitHint: ReturnType<typeof composerWait>;
  error: string | undefined;
  permissionNotice: ReactNode;
  stop: () => void;
  stopping: boolean;
  onSend: (m: ComposerMessage) => Promise<SendResult>;
  local: ReturnType<typeof useLocalMode>;
  devicePicker: PickerProps | undefined;
  projectPicker: PickerProps | undefined;
  scopeKey: string;
  selection: ReturnType<typeof useSelection>;
  recorded: ReturnType<typeof useRecordedSelection>;
  permissionPicker: PickerProps | undefined;
  composerUsage: ReturnType<typeof useComposerUsage>["composerUsage"];
  composer: RefObject<ComposerControl | null>;
  canCompact: boolean;
  compact: () => Promise<void>;
  compactBusy: boolean;
  suggestion: ReturnType<typeof useConversation>["suggestion"];
  quickActions: readonly { title: string; body: string }[];
  agents: RightAreaSlot["agents"];
}) {
  const t = useTranslations("chat");
  const session = useSession();
  if (conversation?.localReadOnly)
    return (
      <Text variant="prose" tone="muted">
        {t("external.signedOut")}
      </Text>
    );

  const isForeignOwner =
    conversation === undefined ||
    (conversation.accountId !== undefined && conversation.accountId !== session.me.account.id);
  const service = local.device?.serviceState;
  const hideServiceNotice = hideService(reviewing, conversation, session.me.account.id, service);

  const composerConversationId = isForeignOwner ? undefined : conversationId;

  let composerSelection = cloudSelection(
    scopeKey,
    selection,
    permissionPicker,
    t("permission.modeSwitch"),
  );
  if (isExternal) {
    composerSelection = local.mode ? { ...recorded, mode: local.mode } : recorded;
  }

  return (
    <Stack gap={8}>
      {error !== undefined && <FormError message={error} />}
      {conversation?.directReadOnly ? (
        <Text variant="prose" tone="muted">
          {t("directReadOnly")}
        </Text>
      ) : (
        permissionNotice
      )}
      <LocalServiceNotice hidden={hideServiceNotice} device={local.device} inConversation />
      <StopNotice
        conversation={conversation}
        uncertain={uncertain}
        active={active}
        stop={stop}
        stopping={stopping}
      />
      <ComposerBar
        orgId={orgId}
        suspended={conversation?.directReadOnly}
        draftStorageKey={ownerDraftKey(conversation, session.me.account.id, orgId)}
        sendDisabled={sendDisabled || conversation?.directReadOnly === true}
        agentId={conversation?.agentId ?? undefined}
        {...(agent !== undefined && canEditAgent(session.me, agent)
          ? { skillsHref: `/agents/${encodeURIComponent(agent.id)}?s=skills` }
          : {})}
        conversationId={composerConversationId}
        // the project's files can be referenced by its owner (the listing is the owner's)
        {...(conversation?.project && ownerDevice
          ? { project: { deviceId: ownerDevice, ...conversation.project } }
          : {})}
        running={active && !delivering}
        delivering={delivering}
        textOnly={isExternal}
        waiting={waitHint}
        stop={{ onStop: stop, stopping }}
        onSend={onSend}
        confirmLocalMode={local.confirmSend}
        // no agent here: the title bar's path names it (issue U)
        {...(devicePicker
          ? {
              place: {
                device: devicePicker,
                ...(projectPicker ? { project: projectPicker } : {}),
              },
            }
          : {})}
        selection={composerSelection}
        placeholder={t("placeholder")}
        {...(composerUsage ? { usage: composerUsage } : {})}
        control={composer}
        {...(canCompact ? { onCompact: compact, compactBusy } : {})}
        // a prompt suggestion: a root conversation's composer only, hidden while a send is
        // pending or a run is going (the reader's rule, prompt suggestions spec §4)
        {...(isRoot && !active && suggestion !== null ? { suggestion } : {})}
        // the agent's quick actions, as on a new conversation: a zap menu that fills the composer
        {...(quickActions.length > 0
          ? {
              quickActions: (
                <QuickActions
                  items={quickActions.map((q, i) => ({ id: String(i), title: q.title }))}
                  onPick={(id) => {
                    const body = quickActions[Number(id)]?.body;
                    if (body !== undefined) composer.current?.fill(body);
                  }}
                />
              ),
            }
          : {})}
        {...(agents
          ? {
              agents: (
                <AgentsChip
                  count={agents.count}
                  taskCount={agents.taskCount}
                  running={agents.running}
                  waiting={agents.waiting}
                  onOpen={agents.onOpen}
                />
              ),
            }
          : {})}
      />
    </Stack>
  );
}

function hideService(
  reviewing: boolean,
  conversation: Conversation | undefined,
  accountId: string,
  service: string | undefined,
) {
  return Boolean(
    reviewing ||
      (conversation?.accountId === accountId &&
        conversation.localStop &&
        service === "service_stopping"),
  );
}
function StopNotice({
  conversation,
  active,
  uncertain,
  stop,
  stopping,
}: {
  conversation: Conversation | undefined;
  active: boolean;
  uncertain: boolean;
  stop: () => void;
  stopping: boolean;
}) {
  const t = useTranslations("chat");
  const session = useSession();
  const status =
    conversation?.accountId === session.me.account.id ? conversation?.localStop : undefined;
  const showButton = conversation?.directReadOnly ? active : !active && (uncertain || status);
  return (
    <>
      {status && (
        <Text variant="small" tone="muted">
          {status === "offline" ? t("external.send.stopOffline") : t("external.send.stopOnline")}
        </Text>
      )}
      {showButton && (
        <Button variant="secondary" onClick={stop} disabled={stopping}>
          {t("stop")}
        </Button>
      )}
    </>
  );
}
