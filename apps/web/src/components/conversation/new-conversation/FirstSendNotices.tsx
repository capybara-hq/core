"use client";

import { type AgentRowItem, Button, LinkButton, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { Agent } from "../../../lib/agents";
import type { ConversationTargetItem } from "../../../lib/conversation-targets";
import type { Device } from "../../../lib/devices";
import { DeviceCreateDialog } from "../../DeviceCreateDialog";
import { FormError } from "../../form-error";
import { type FirstMessageAttempt, isRecoverable } from "../first-message-attempt";
import { LaunchReview } from "../LocalMode";
import { LocalServiceNotice, serviceMessage } from "../LocalServiceNotice";
import type { useDraftLocation } from "../useDraftLocation";
import type { useDeviceChoice, useDraftDiscovery } from "../useSelection";
import type { ActiveLaunchReview } from "./useLocalLaunchReview";

function AttemptRecoveryRow({
  attempt,
  summary,
  currentControls,
  onRetry,
}: {
  attempt: FirstMessageAttempt;
  summary: string;
  currentControls: string | undefined;
  onRetry: (a: FirstMessageAttempt) => void;
}) {
  const t = useTranslations("chat");
  if (isRecoverable(attempt)) {
    return (
      <Stack direction="row" gap={8} align="center" wrap>
        <Text variant="small" tone="muted">
          {t(attempt.conflict ? "firstSend.conflict" : "firstSend.unconfirmed")} {summary}{" "}
          {t(
            currentControls !== undefined && currentControls !== attempt.controlsKey
              ? "firstSend.changed"
              : "firstSend.newRequest",
          )}
        </Text>
        <Button variant="ghost" onClick={() => onRetry(attempt)}>
          {t("firstSend.retryOriginal")}
        </Button>
      </Stack>
    );
  }
  if (attempt.state === "resolved" && attempt.result) {
    // resolved by Retry original: its own conversation, the newer draft stays here
    return (
      <LinkButton href={`/chat/${encodeURIComponent(attempt.result.conversationId)}`}>
        {t("firstSend.open")}
      </LinkButton>
    );
  }
  return null;
}

export function FirstSendNotices({
  orgId,
  error,
  sent,
  sending,
  attempts,
  summaryOf,
  currentControls,
  retryOriginal,
  agents,
  usableCount,
  location,
  local,
  pickedTarget,
  device,
  review,
  reviewKey,
  chosenDevice,
  nameOf,
  settleReview,
  missingAgent,
  alternative,
  selectAgent,
  permissionDialog,
  devices,
  blocked,
  draftSource,
}: {
  orgId: string;
  error: string | undefined;
  sent: boolean;
  sending: boolean;
  attempts: readonly FirstMessageAttempt[];
  summaryOf: (a: FirstMessageAttempt) => string;
  currentControls: string | undefined;
  retryOriginal: (a: FirstMessageAttempt) => void;
  agents: readonly Agent[] | undefined;
  usableCount: number;
  location: ReturnType<typeof useDraftLocation>;
  local: boolean;
  pickedTarget: ConversationTargetItem | undefined;
  device: ReturnType<typeof useDeviceChoice>;
  review: ActiveLaunchReview | undefined;
  reviewKey: string;
  chosenDevice: Device | undefined;
  nameOf: (d: Device) => string;
  settleReview: (accepted: boolean) => void;
  missingAgent: boolean;
  alternative: AgentRowItem | undefined;
  selectAgent: (id: string) => void;
  permissionDialog: ReactNode;
  devices: ReturnType<typeof useDraftDiscovery>["devicesRead"]["data"];
  blocked: boolean;
  draftSource: "onboarding" | null;
}) {
  const t = useTranslations("chat");
  const unavailable =
    !device.deviceId &&
    !location.unavailable &&
    pickedTarget?.target.devices.find(
      (d) => (!location.picked || d.deviceId === location.picked) && serviceMessage(d),
    );
  return (
    <>
      {error !== undefined && <FormError message={error} />}
      {!sent && !sending
        ? attempts.map((a) => (
            <AttemptRecoveryRow
              key={a.clientMessageId}
              attempt={a}
              summary={summaryOf(a)}
              currentControls={currentControls}
              onRetry={retryOriginal}
            />
          ))
        : null}
      {agents !== undefined && usableCount === 0 ? <FormError message={t("noAgents")} /> : null}
      {!sent && location.unavailable && !location.pending && (
        <Text tone="warn">{t("draftLocationUnavailable")}</Text>
      )}
      {!sent &&
        !location.unavailable &&
        (!local || pickedTarget) &&
        !unavailable &&
        device.unavailable !== undefined && (
          <Text variant="small" tone="muted">
            {device.unavailable}
          </Text>
        )}
      {review && review.key === reviewKey && (
        <LaunchReview
          launch={review.launch}
          label={review.label}
          full
          name={chosenDevice ? nameOf(chosenDevice) : review.launch.deviceId}
          cancel={() => settleReview(false)}
          confirm={() => settleReview(true)}
        />
      )}
      {unavailable && <LocalServiceNotice device={unavailable} />}
      {missingAgent && (
        <Stack direction="row" align="center" gap={8} wrap>
          <Text tone="warn">{t("targetNotReady")}</Text>
          {alternative && (
            <Button variant="secondary" onClick={() => selectAgent(alternative.id)}>
              {t("switchTarget", { name: alternative.name })}
            </Button>
          )}
        </Stack>
      )}
      {permissionDialog}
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
    </>
  );
}
