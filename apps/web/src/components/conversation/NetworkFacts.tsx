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
import { canUpdateOrg } from "../../lib/org-settings";
import { retryOnMountOf } from "../../lib/query/client";
import { conversationDeviceQuery } from "../../lib/query/conversation";
import { orgSettingsQuery } from "../../lib/query/settings";
import { useSession } from "../shell/session";

/** Only an available provider declaring no owner can use the organization settings. */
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
    device.isSuccess &&
    device.data?.available === true &&
    device.data.provider?.declarations?.owner === false;
  const shown = orgLayer ? hosts : hosts.filter((h) => h.layer !== "org");
  const settingsQ = orgSettingsQuery(orgId);
  const settings = useQuery({
    ...settingsQ,
    enabled: orgLayer,
    retryOnMount: retryOnMountOf(settingsQ.queryKey),
  }).data;
  const policy = settings?.deployment.deviceNetwork;
  const platformOff = policy?.mode === "allowlist" && policy.hosts.length === 0;
  const action: CalloutAction | undefined =
    admin && orgLayer && policy && !platformOff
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
