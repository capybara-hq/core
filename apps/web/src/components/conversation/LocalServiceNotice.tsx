"use client";
import { LinkButton, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { TargetDeviceOptions } from "../../lib/conversation-targets";

export function serviceMessage(device: TargetDeviceOptions | undefined) {
  if (device?.restarting) return "restarting";
  switch (device?.serviceState) {
    case "retiring":
      return "localRetiring";
    case "retiring_offline":
      return "localRetiringOffline";
    case "stop_unconfirmed":
      return "localStopUnconfirmed";
    case "stopping":
      return "localServiceStopping";
    case "service_stopping":
      return "localServiceShuttingDown";
    case "unauthorized":
      return "localServiceUnauthorized";
    case "pending":
      return "localServicePending";
    case "not_started":
      return "localServiceNotStarted";
    case "restarting":
      return "restarting";
    default:
      return undefined;
  }
}

export function LocalServiceNotice({
  device,
  inConversation,
  hidden,
}: {
  device: TargetDeviceOptions | undefined;
  inConversation?: boolean;
  hidden?: boolean;
}) {
  const t = useTranslations("chat");
  const key = serviceMessage(device);
  if (hidden || !key || !device) return null;
  if (inConversation && (key === "localServiceStopping" || key === "restarting")) return null;
  return (
    <Stack direction="row" align="center" gap={8} wrap>
      <Text variant="small" tone="warn">
        {t(key)}
      </Text>
      {["unauthorized", "retiring", "retiring_offline", "stop_unconfirmed"].includes(
        device.serviceState ?? "",
      ) && (
        <LinkButton
          href={
            device.serviceState === "unauthorized"
              ? `/devices/${encodeURIComponent(device.deviceId)}`
              : "/devices"
          }
        >
          {t("localDeviceSettings")}
        </LinkButton>
      )}
      {(device.serviceState === "not_started" ||
        device.serviceState === "pending" ||
        device.serviceState === "stop_unconfirmed") && (
        <LinkButton
          href={`/p/local-agents/agents?view=setup&deviceId=${encodeURIComponent(device.deviceId)}`}
        >
          {t("localServiceSetup")}
        </LinkButton>
      )}
    </Stack>
  );
}
