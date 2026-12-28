"use client";

import { Field, RadioGroup, Select, StatusMark } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { Agent } from "../lib/agents";
import {
  type ChannelConnection,
  type ChannelStatus,
  channelFailing,
  type UnboundPolicy,
} from "../lib/channels";

/** Keep the diagnostic code visible alongside the recovery steps on cards and in details. */
export function useChannelLastError(reason: string | null) {
  const t = useTranslations("channels.detail");
  return reason === "socket_address_unpinned" ? t("larkProxyRemedy", { reason }) : reason;
}

/**
 * A channel connection's status mark: failing (`channelFailing`: a last error on a connection not
 * switched off, its status still `active` while the supervisor retries) reads as an error.
 */
export function ChannelStatusMark({
  connection,
}: {
  connection: Pick<ChannelConnection, "status" | "hasError" | "consumedEvents">;
}) {
  const t = useTranslations("channels.status");
  const status: ChannelStatus = channelFailing(connection) ? "error" : connection.status;
  let markStatus: "success" | "failed" | "cancelled" = "cancelled";
  if (status === "active") {
    markStatus = "success";
  } else if (status === "error") {
    markStatus = "failed";
  }
  return (
    <StatusMark
      status={markStatus}
      label={t(status === "error" && connection.consumedEvents?.degraded ? "degraded" : status)}
    />
  );
}

/** 连接绑定的 agent。 */
export function AgentSelect({
  agents,
  value,
  onChange,
  disabled,
}: {
  agents: Agent[];
  value: string;
  onChange(id: string): void;
  disabled?: boolean;
}) {
  const t = useTranslations("channels.form");
  return (
    <Field label={t("agentLabel")} required help={t("agentHint")}>
      <Select
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        options={[
          ...(value === "" ? [{ value: "", label: t("agentPlaceholder") }] : []),
          ...agents.map((a) => ({ value: a.id, label: a.definition.name })),
        ]}
      />
    </Field>
  );
}

/** 未绑定的人发来消息时：发绑定提示，或以匿名访客对话。 */
export function PolicyRadio({
  value,
  onChange,
  disabled,
}: {
  value: UnboundPolicy;
  onChange(v: UnboundPolicy): void;
  disabled?: boolean;
}) {
  const t = useTranslations("channels");
  return (
    <RadioGroup
      label={t("form.policyLabel")}
      variant="card"
      value={value}
      {...(disabled !== undefined ? { disabled } : {})}
      onChange={(v) => onChange(v as UnboundPolicy)}
      options={(["bind", "anonymous"] as const).map((v) => ({
        value: v,
        label: t(`policy.${v}`),
        description: t(`policyHint.${v}`),
      }))}
    />
  );
}
