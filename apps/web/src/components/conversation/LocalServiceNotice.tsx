"use client";
import { LinkButton, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { TargetDeviceOptions } from "../../lib/conversation-targets";

export function serviceMessage(device: TargetDeviceOptions | undefined) {
  if (device?.restarting) return "restarting";
  switch (device?.serviceState) {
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

export function LocalServiceNotice({ device }: { device: TargetDeviceOptions | undefined }) {
  const t = useTranslations("chat");
  const key = serviceMessage(device);
  if (!key || !device) return null;
  return (
    <Stack direction="row" align="center" gap={8} wrap>
      <Text variant="small" tone="warn">
        {t(key)}
      </Text>
      {(device.serviceState === "not_started" || device.serviceState === "pending") && (
        <LinkButton
          href={`/p/local-agents/agents?view=setup&deviceId=${encodeURIComponent(device.deviceId)}`}
        >
          {t("localServiceSetup")}
        </LinkButton>
      )}
    </Stack>
  );
}
