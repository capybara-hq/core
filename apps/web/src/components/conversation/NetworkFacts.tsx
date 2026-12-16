"use client";

import {
  type CalloutAction,
  NetworkBlockedFacts,
  type NetworkFact,
  SkeletonGroup,
  SkeletonText,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { deviceHasOwner } from "../../lib/devices";
import { canUpdateOrg } from "../../lib/org-settings";
import { retryOnMountOf } from "../../lib/query/client";
import { conversationDeviceQuery } from "../../lib/query/conversation";
import { orgSettingsQuery } from "../../lib/query/settings";
import { useSession } from "../shell/session";

/**
 * Only org admins can edit the list. The platform kill switch takes precedence.
 *
 * A device with an owner has no org layer (device model simplification §5.2: no platform or org
 * writer reaches its rules): its org-layer hosts are not drawn and the org settings are not read.
 * The org layer waits for the conversation's device read, drawn as a loading line meanwhile so
 * the settings link never flashes (a failed read is a device without one).
 */
export function NetworkFacts({
  orgId,
  conversationId,
  hosts,
}: {
  orgId: string;
  conversationId: string;
  hosts: NetworkFact[];
}) {
  const t = useTranslations("networkAsk");
  const tc = useTranslations("common");
  const { me } = useSession();
  const admin = canUpdateOrg(me);
  const anyOrg = hosts.some((h) => h.layer === "org");
  const deviceQ = conversationDeviceQuery(orgId, conversationId);
  const device = useQuery({
    ...deviceQ,
    enabled: anyOrg,
    retryOnMount: retryOnMountOf(deviceQ.queryKey),
  });
  const orgLayer =
    anyOrg &&
    (device.isError ||
      (device.isSuccess && (device.data === null || !deviceHasOwner(device.data))));
  const shown = orgLayer ? hosts : hosts.filter((h) => h.layer !== "org");
  const settingsQ = orgSettingsQuery(orgId);
  const settings = useQuery({
    ...settingsQ,
    enabled: orgLayer,
    retryOnMount: retryOnMountOf(settingsQ.queryKey),
  }).data;
  // The platform's network kill switch (`sandbox.limits.egress: none`).
  const platformOff = settings?.deployment.deviceNetwork.off === true;
  const action: CalloutAction | undefined =
    admin && orgLayer && !platformOff
      ? { label: t("openSettings"), href: "/settings/sandbox" }
      : undefined;
  if (anyOrg && device.isPending) {
    return (
      <SkeletonGroup label={tc("loading")}>
        <SkeletonText width="55%" size="small" />
      </SkeletonGroup>
    );
  }
  return (
    <Stack gap={4}>
      <NetworkBlockedFacts hosts={shown} {...(action ? { action } : {})} />
      {orgLayer && platformOff && (
        <Text variant="small" tone="muted">
          {t("platformOff")}
        </Text>
      )}
    </Stack>
  );
}
