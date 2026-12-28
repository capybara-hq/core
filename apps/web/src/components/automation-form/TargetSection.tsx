"use client";

import { Field, FormSection, RadioGroup, Select, Stack, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  type Automation,
  type AutomationChat,
  type AutomationMode,
  type ChatTarget,
  chatKey,
  type UnattendedAsk,
} from "../../lib/automations";
import { automationTargetsQuery, chatTargetsQuery } from "../../lib/query/automations";
import { retryOnMountOf } from "../../lib/query/client";
import { conversationDeviceQuery } from "../../lib/query/conversation";
import { devicesQuery } from "../../lib/query/devices";
import { TaskGrant } from "../Grant";
import type { AutomationDraft, SetDraft } from "./draft";

function availableModes(isEvent: boolean, offerChat: boolean): AutomationMode[] {
  // `subject` needs events and `chat` needs the clock.
  if (isEvent) return ["new", "conversation", "subject"];
  if (offerChat) return ["new", "conversation", "chat"];
  return ["new", "conversation"];
}

export function TargetSection({
  orgId,
  draft,
  setDraft,
  existing,
  readOnly,
}: {
  orgId: string;
  draft: AutomationDraft;
  setDraft: SetDraft;
  existing?: Automation | undefined;
  readOnly: boolean;
}) {
  const t = useTranslations("automations.form");
  const ts = useTranslations("owner");
  const link = useTranslations("deviceLink");
  const set = <K extends keyof AutomationDraft>(k: K, v: AutomationDraft[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));

  const devices = devicesQuery(orgId);
  const options =
    useQuery({
      ...devices,
      enabled: !readOnly,
      retryOnMount: retryOnMountOf(devices.queryKey),
    }).data?.items.filter((d) => d.ownerKind === "personal") ?? [];

  const savedConversation =
    !readOnly &&
    existing?.mode === "conversation" &&
    draft.mode === "conversation" &&
    draft.conversationId === existing.conversationId
      ? existing.conversationId
      : null;

  const boundDevice = useQuery({
    ...conversationDeviceQuery(orgId, savedConversation ?? ""),
    enabled: !!savedConversation,
    retry: false,
  }).data;

  const targetsQ = chatTargetsQuery(orgId);
  const targets = useQuery({
    ...targetsQ,
    enabled: !readOnly,
    retryOnMount: retryOnMountOf(targetsQ.queryKey),
  }).data?.items;

  const offerChat = draft.chat !== null || (targets?.length ?? 0) > 0;
  const isEvent = draft.triggerKind === "event";
  const modes = availableModes(isEvent, offerChat);
  const ownerDeviceSelected = options.some(
    (d) => d.id === draft.deviceId && d.provider?.declarations?.owner,
  );
  const showNewDeviceGrants =
    !readOnly &&
    existing !== undefined &&
    existing.deviceId === draft.deviceId &&
    draft.mode === "new";
  const showBoundDeviceGrant =
    existing !== undefined &&
    savedConversation !== null &&
    Boolean(boundDevice?.provider?.declarations?.owner) &&
    options.some((d) => d.id === boundDevice?.id);

  return (
    <FormSection id="target" title={t("target")} description={t("targetHint")}>
      <Stack gap={12}>
        <RadioGroup
          label={t("target")}
          variant="card"
          value={draft.mode}
          disabled={readOnly}
          onChange={(v) => set("mode", v as AutomationMode)}
          options={modes.map((m) => ({
            value: m,
            label: t(`mode.${m}`),
            description: t(`mode.${m}Hint`),
          }))}
        />
        {draft.mode === "new" && options.length > 0 && (
          <Field label={link("device")} {...(ownerDeviceSelected && { help: ts("grantHint") })}>
            <Select
              value={draft.deviceId ?? ""}
              disabled={readOnly}
              onChange={(e) => set("deviceId", e.target.value)}
              options={[
                { value: "", label: ts("none") },
                ...options.map((d) => ({ value: d.id, label: d.name ?? d.id })),
              ]}
            />
          </Field>
        )}
        {showNewDeviceGrants &&
          options
            .filter((d) => d.id === existing.deviceId && d.provider?.declarations?.owner)
            .map((d) => <TaskGrant key={d.id} orgId={orgId} device={d} task={existing} />)}
        {showBoundDeviceGrant && boundDevice && (
          <TaskGrant key={boundDevice.id} orgId={orgId} device={boundDevice} task={existing} />
        )}
        {draft.mode === "conversation" && (
          <TargetConversation
            orgId={orgId}
            agentId={draft.agentId}
            value={draft.conversationId}
            disabled={readOnly}
            onChange={(v) => set("conversationId", v)}
          />
        )}
        {draft.mode === "chat" && (
          <TargetChat
            targets={targets}
            value={draft.chat}
            disabled={readOnly}
            onChange={(c) =>
              setDraft((d) => ({
                ...d,
                chat: { connectionId: c.connectionId, chatId: c.chatId, chatType: c.chatType },
                agentId: c.agentId,
                conversationId: "",
              }))
            }
          />
        )}
        <Field label={t("unattendedAsk")} help={t("unattendedAskHelp")}>
          <Select
            name="unattendedAsk"
            value={draft.unattendedAsk}
            disabled={readOnly}
            onChange={(e) => set("unattendedAsk", e.target.value as "" | UnattendedAsk)}
            options={[
              { value: "", label: t("orgDefault") },
              { value: "fail", label: t("ask.fail") },
              { value: "wait", label: t("ask.wait") },
            ]}
          />
        </Field>
        {!offerChat && !isEvent && !readOnly && targets !== undefined && (
          <Text variant="small" tone="muted">
            {t("noChats")}
          </Text>
        )}
      </Stack>
    </FormSection>
  );
}

/** The conversation a `conversation`-mode task posts into: one of mine with the task's agent. */
function TargetConversation({
  orgId,
  agentId,
  value,
  disabled,
  onChange,
}: {
  orgId: string;
  agentId: string;
  value: string;
  disabled: boolean;
  onChange(v: string): void;
}) {
  const t = useTranslations("automations.form");
  const q = automationTargetsQuery(orgId, agentId);
  const read = useQuery({
    ...q,
    enabled: agentId !== "",
    retryOnMount: retryOnMountOf(q.queryKey),
  });
  const list = read.data?.conversations ?? [];
  const options = list.map((c) => ({ value: c.id, label: c.title ?? t("untitled") }));
  if (value !== "" && !options.some((o) => o.value === value)) {
    options.unshift({ value, label: value });
  }
  const empty = read.data !== undefined && options.length === 0;
  return (
    <Field label={t("conversation")} required {...(empty ? { error: t("noConversations") } : {})}>
      <Select
        value={value}
        disabled={disabled || options.length === 0}
        onChange={(e) => onChange(e.target.value)}
        options={[{ value: "", label: t("pickConversation") }, ...options]}
      />
    </Field>
  );
}

/** The chat a `chat`-mode task posts into: one of my DMs or groups (`GET …/chat-targets`). */
function TargetChat({
  targets,
  value,
  disabled,
  onChange,
}: {
  targets: ChatTarget[] | undefined;
  value: AutomationChat | null;
  disabled: boolean;
  onChange(c: ChatTarget): void;
}) {
  const t = useTranslations("automations.form");
  const list = targets ?? [];
  const label = (c: ChatTarget) =>
    t("chatOption", { name: c.label, type: t(`chatType.${c.chatType}`) });
  const options = list.map((c) => ({ value: chatKey(c), label: label(c) }));
  if (value !== null && !options.some((o) => o.value === chatKey(value))) {
    options.unshift({
      value: chatKey(value),
      label: t("chatOption", { name: value.chatId, type: t(`chatType.${value.chatType}`) }),
    });
  }
  return (
    <Field label={t("chatTarget")} required>
      <Select
        value={value === null ? "" : chatKey(value)}
        disabled={disabled || list.length === 0}
        onChange={(e) => {
          const c = list.find((x) => chatKey(x) === e.target.value);
          if (c) onChange(c);
        }}
        options={[{ value: "", label: t("pickChat") }, ...options]}
      />
    </Field>
  );
}
