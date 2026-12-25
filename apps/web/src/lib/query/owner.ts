import type { QueryClient } from "@tanstack/react-query";
import { apiFetch } from "../api";
import type { PermissionProfile } from "../permissions";
import { retryOnMountOf } from "./client";
import { defineQuery } from "./define";
import { keys } from "./keys";

export type Gate = "outsideSandbox" | "hostServices";
export interface Machine {
  machineId: string | null;
  ceiling: ({ epoch: string; revision: number } & Record<Gate, boolean>) | null;
  pending: boolean;
  retirementRequiresSignIn?: boolean;
  retirementUnsupported?: boolean;
  retirementGroup?: {
    origin: "enrollment" | "unknown-at-cutover" | "cloud";
    hasUnknownEpoch: boolean;
    operations: number;
    debts: number;
    services: number;
    privateHosts: number;
  };
  retirement?: { machineId: string | null; fence: string };
  consents: {
    id: string;
    revision: number;
    kind: string;
    service: string | null;
    filesDigest: string | null;
    revokedAt: string | null;
  }[];
}
export interface Scope {
  kinds: ("outside-sandbox" | "host-service" | "private-host" | "directory")[];
  directories: string[];
  hosts: string[];
  services: string[];
  serviceScopes: Record<string, unknown>;
}
export interface Grant {
  id: string;
  revision: number;
  conversationId: string | null;
  taskId: string | null;
  profile: PermissionProfile | null;
  profileRevision: number | null;
  targetTitle: string | null;
  stopPending: boolean;
  revokedAt: string | null;
  scope: Scope;
}
export const activeGrant = (g: Grant | undefined): g is Grant & { revokedAt: null } =>
  !!g && !g.revokedAt;
export type GrantInput = {
  machineId: string;
  epoch: string;
  ceilingRevision: number;
  expectedRevision: number;
  outsideConsent?:
    | { enabled: false; revision: number; enable: true }
    | { enabled: true; revision: number };
  scope: Scope;
};
export type TaskTarget = { taskId: string; taskUpdatedAt: string; expectedTaskRevision: number };
export type Target = { conversationId: string } | TaskTarget;
const base = (org: string, id: string) =>
  `/api/v1/orgs/${encodeURIComponent(org)}/devices/${encodeURIComponent(id)}`;
export const machineQuery = (org: string, id: string) => {
  const key = keys.org(org).deviceOwner(id, "machine-consents");
  return {
    ...defineQuery({
      key,
      freshness: "live",
      fn: async ({ client, signal }: { client?: QueryClient; signal: AbortSignal }) => {
        const next = await apiFetch<Machine>(`${base(org, id)}/machine-consents`, { signal });
        // Other consumers can observe both sides of a pending reduction while Overview
        // is unmounted. Its acknowledgment need not change the ceiling revision.
        const previous = client?.getQueryState<Machine>(key);
        if (
          !signal.aborted &&
          (previous?.status === "error" || (previous?.data && !hostBinding(previous.data)))
        ) {
          const hosts = hostDecisionsQuery(org, id, next);
          if (hosts.enabled) client?.removeQueries({ queryKey: hosts.queryKey, exact: true });
        }
        return next;
      },
    }),
    retryOnMount: retryOnMountOf(key),
  };
};
export const delegationsQuery = (org: string, id: string) =>
  defineQuery({
    key: keys.org(org).deviceOwner(id, "delegations"),
    freshness: "live",
    fn: () => apiFetch<{ delegations: Grant[] }>(`${base(org, id)}/delegations`),
  });
export const hasOldWork = (m?: Machine) => Boolean(m?.retirement || m?.retirementUnsupported);
const hostBinding = (machine: Machine | undefined) =>
  machine && !machine.pending && !hasOldWork(machine) ? enrollment(machine) : undefined;
export const hostDecisionsQuery = (org: string, id: string, machine: Machine | undefined) => {
  const binding = hostBinding(machine);
  return {
    ...defineQuery({
      key: keys.org(org).deviceHostDecisions(id, binding),
      freshness: "live",
      fn: () =>
        apiFetch<{
          pending: { intentId: string; service: string; digest: string; expiresAt?: number }[];
        }>(`${base(org, id)}/host-decisions`),
    }),
    enabled: !!binding,
  };
};
export const issueTaskGrant = (
  org: string,
  id: string,
  { scope, ...input }: GrantInput,
  target: TaskTarget,
) =>
  apiFetch(`${base(org, id)}/delegations`, {
    method: "POST",
    body: JSON.stringify({ ...input, ...scope, ...target }),
  });
export type ConversationTarget = {
  conversationId: string;
  profile: PermissionProfile;
  expectedProfileRevision: number;
  consentScopeRevision?: string;
};
/** Edits the scope of a conversation's grant from the device page (the same server transition). */
export const issueConversationGrant = (
  org: string,
  id: string,
  { scope, ...input }: GrantInput,
  target: ConversationTarget,
) =>
  apiFetch(`${base(org, id)}/delegations`, {
    method: "POST",
    body: JSON.stringify({ ...input, ...scope, ...target }),
  });
export type DroppedScope = {
  hosts: string[];
  services: string[];
  outsideSandbox: boolean;
};

export type SandboxGrantPlan = {
  grant: GrantInput;
  dropped: DroppedScope;
};

/**
 * The grant a mode switch sends: sandbox access only, or the conversation's current scope when it
 * already has an active grant (a switch never widens it), along with any kept extras dropped
 * because they no longer fit the machine's ceiling, server switch or provider declarations.
 * Undefined while the machine is not in a state to bind a grant (unread, pending, retiring, or a
 * stop under way): the switch waits.
 */
export const sandboxGrant = (
  m: Machine | undefined,
  latest: Grant | undefined,
  declarations?: {
    outsideSandbox?: boolean;
    privateHosts?: boolean;
    hostServices?: boolean;
  } | null,
): SandboxGrantPlan | undefined => {
  const binding = hostBinding(m);
  if (!binding || latest?.stopPending) return undefined;
  const consent = m?.consents.find((c) => c.kind === "outsideSandbox");
  // kept only while its server switch and ceiling are on: a switch never turns one on again
  const outside =
    m?.ceiling?.outsideSandbox === true &&
    declarations?.outsideSandbox !== false &&
    consent?.revokedAt === null;
  const keepHosts = declarations?.privateHosts !== false;
  const keepServices = Boolean(m?.ceiling?.hostServices) && declarations?.hostServices !== false;
  const active = activeGrant(latest) ? latest : undefined;
  const dropped: DroppedScope = active
    ? {
        hosts: keepHosts ? [] : [...active.scope.hosts],
        services: keepServices ? [] : [...active.scope.services],
        outsideSandbox: active.scope.kinds.includes("outside-sandbox") && !outside,
      }
    : { hosts: [], services: [], outsideSandbox: false };
  const scope: Scope = active
    ? {
        kinds: active.scope.kinds.filter(
          (k) =>
            (k !== "outside-sandbox" || outside) &&
            (k !== "private-host" || keepHosts) &&
            (k !== "host-service" || keepServices),
        ),
        directories: [...active.scope.directories],
        hosts: keepHosts ? [...active.scope.hosts] : [],
        services: keepServices ? [...active.scope.services] : [],
        serviceScopes: keepServices ? { ...active.scope.serviceScopes } : {},
      }
    : { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} };
  return {
    grant: {
      ...binding,
      scope,
      expectedRevision: latest?.revision ?? 0,
      ...(scope.kinds.includes("outside-sandbox") &&
        consent && { outsideConsent: { enabled: true, revision: consent.revision } }),
    },
    dropped,
  };
};
export const revokeGrant = (org: string, id: string, grant: Grant) =>
  apiFetch(`${base(org, id)}/delegations/${encodeURIComponent(grant.id)}`, {
    method: "DELETE",
    body: JSON.stringify({
      expectedRevision: grant.revision,
      ...(grant.conversationId &&
        grant.profileRevision != null && { expectedProfileRevision: grant.profileRevision }),
    }),
  });
export const enrollment = (m: Machine) =>
  m.machineId && m.ceiling
    ? { machineId: m.machineId, epoch: m.ceiling.epoch, ceilingRevision: m.ceiling.revision }
    : undefined;
export const lower = (org: string, id: string, m: Machine, gate: Gate) =>
  apiFetch(`${base(org, id)}/lower-ceiling`, {
    method: "POST",
    body: JSON.stringify({ ...enrollment(m), [gate]: false }),
  });
export const retire = (org: string, id: string, decision: NonNullable<Machine["retirement"]>) =>
  apiFetch(`${base(org, id)}/retire-old-work`, { method: "POST", body: JSON.stringify(decision) });
export const decideHost = (org: string, id: string, intentId: string, allow: boolean) =>
  apiFetch(`${base(org, id)}/host-decisions`, {
    method: "POST",
    body: JSON.stringify({ intentId, allow }),
  });
export const changeConsent = (
  org: string,
  id: string,
  m: Machine,
  kind: Gate | "service",
  enable: boolean,
  service?: string,
) =>
  apiFetch(`${base(org, id)}/machine-consents`, {
    method: enable ? "POST" : "DELETE",
    body: JSON.stringify({
      ...enrollment(m),
      kind,
      service,
      expectedRevision:
        m.consents.find((c) => c.kind === kind && c.service === (service ?? null))?.revision ?? 0,
    }),
  });
