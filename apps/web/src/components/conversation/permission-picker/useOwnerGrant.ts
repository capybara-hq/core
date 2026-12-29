"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { PermissionPreview } from "../../../lib/permissions";
import {
  activeGrant,
  delegationsQuery,
  type GrantInput,
  hasOldWork,
  machineQuery,
  sandboxGrant,
} from "../../../lib/query/owner";
import { useServiceName } from "../../Grant";
import type { Reason } from "./constants";

function resolveGrantReason(opts: {
  ownerGrant: GrantInput | undefined;
  stopPending: boolean | undefined;
  hasOld: boolean;
  machinePending: boolean | undefined;
  isLoading: boolean;
}): Reason | undefined {
  if (opts.ownerGrant !== undefined) return undefined;
  if (opts.stopPending || opts.hasOld) return "pendingStop";
  if (opts.machinePending) return "pending";
  return opts.isLoading ? "checking" : "checkFailed";
}

export function useOwnerGrant(opts: {
  orgId: string;
  deviceId: string | undefined;
  ownerDevice: boolean | undefined;
  conversationId: string | undefined;
  shown: PermissionPreview | undefined;
}) {
  const ownerT = useTranslations("owner");
  const { orgId, deviceId, ownerDevice, conversationId, shown } = opts;
  // On the owner's own device an automatic profile is one transition carrying the sandbox-only
  // grant, built from the machine and the conversation's delegation as read now.
  const grantRead = Boolean(ownerDevice) && deviceId !== undefined;
  const machine = useQuery({
    ...machineQuery(orgId, deviceId ?? ""),
    enabled: grantRead,
    retry: false,
  });
  const delegationRead = useQuery({
    ...delegationsQuery(orgId, deviceId ?? ""),
    enabled: grantRead && conversationId !== undefined,
    retry: false,
  });
  const latestGrant = delegationRead.data?.delegations.find(
    (g) => g.conversationId === conversationId,
  );
  const declarations =
    shown?.availability.state === "supported" ? shown.availability.declarations : undefined;
  const ownerGrantPlan =
    grantRead && (conversationId === undefined || delegationRead.isSuccess)
      ? sandboxGrant(machine.data, latestGrant, declarations)
      : undefined;
  const ownerGrant = ownerGrantPlan?.grant;
  const droppedServices = ownerGrantPlan?.dropped.services ?? [];
  const serviceName = useServiceName(
    orgId,
    droppedServices.length > 0 ||
      (ownerGrant?.scope.services.length ?? 0) > 0 ||
      (activeGrant(latestGrant) && (latestGrant?.scope.services.length ?? 0) > 0),
  );
  const droppedItems = ownerGrantPlan
    ? [
        ...ownerGrantPlan.dropped.hosts,
        ...droppedServices.map(serviceName),
        ...(ownerGrantPlan.dropped.outsideSandbox ? [ownerT("outsideSandbox")] : []),
      ]
    : [];
  const droppedNote =
    droppedItems.length > 0
      ? ownerT("droppedCeiling", { items: droppedItems.join(", ") })
      : undefined;
  const grantReason = resolveGrantReason({
    ownerGrant,
    stopPending: latestGrant?.stopPending,
    hasOld: hasOldWork(machine.data),
    machinePending: machine.data?.pending,
    isLoading: machine.isPending || (conversationId !== undefined && delegationRead.isPending),
  });

  return {
    ownerT,
    latestGrant,
    ownerGrant,
    serviceName,
    droppedNote,
    grantReason,
  };
}
