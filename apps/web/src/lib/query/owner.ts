import { apiFetch } from "../api";
import { defineQuery } from "./define";
import { keys } from "./keys";

export type Gate = "outsideSandbox" | "hostServices";
export interface Machine {
  machineId: string | null;
  ceiling: ({ epoch: string; revision: number } & Record<Gate, boolean>) | null;
  pending: boolean;
  retirementRequiresSignIn?: boolean;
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
  expiresAt: number;
  revokedAt: string | null;
  scope: Scope;
}
export type GrantInput = Scope & {
  machineId: string;
  epoch: string;
  ceilingRevision: number;
  expectedRevision: number;
  expiresAt: number;
};
export type Target = { conversationId: string } | { taskId: string; taskUpdatedAt: string };
const base = (org: string, id: string) =>
  `/api/v1/orgs/${encodeURIComponent(org)}/devices/${encodeURIComponent(id)}`;
export const machineQuery = (org: string, id: string) =>
  defineQuery({
    key: keys.org(org).deviceOwner(id, "machine-consents"),
    freshness: "live",
    fn: () => apiFetch<Machine>(`${base(org, id)}/machine-consents`),
  });
export const delegationsQuery = (org: string, id: string) =>
  defineQuery({
    key: keys.org(org).deviceOwner(id, "delegations"),
    freshness: "live",
    fn: () => apiFetch<{ delegations: Grant[] }>(`${base(org, id)}/delegations`),
  });
export const hostDecisionsQuery = (org: string, id: string) =>
  defineQuery({
    key: keys.org(org).deviceOwner(id, "host-decisions"),
    freshness: "live",
    fn: () =>
      apiFetch<{
        pending: { intentId: string; service: string; digest: string; expiresAt?: number }[];
      }>(`${base(org, id)}/host-decisions`),
  });
export const issueGrant = (org: string, id: string, input: GrantInput, target: Target) =>
  apiFetch(`${base(org, id)}/delegations`, {
    method: "POST",
    body: JSON.stringify({ ...input, ...target }),
  });
export const revokeGrant = (org: string, id: string, grant: Grant) =>
  apiFetch(`${base(org, id)}/delegations/${encodeURIComponent(grant.id)}`, {
    method: "DELETE",
    body: JSON.stringify({ expectedRevision: grant.revision }),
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
