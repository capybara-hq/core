import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  DeviceAccessError,
  parseServiceNetworkSnapshot,
  SERVICE_NETWORK_MAX_HOSTS,
  SERVICE_NETWORK_MAX_SCOPES,
  type ServiceNetworkLoopbackPort,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
} from "@capybara-hq/plugin-sdk";
import type { Selectable } from "kysely";
import type { DeviceServiceNetworksTable } from "../db/kernel-schema.js";
import { NETWORK_LEASE_MS } from "./service-network-timing.js";
import { BROWSER_SERVICE } from "./service-networks.js";

export type NetworkRow = Selectable<DeviceServiceNetworksTable>;
export interface Decisions {
  loopbackPorts?: ServiceNetworkLoopbackPort[];
  conversationId: string;
  decisions: { id: string; host: string }[];
}
export interface NetworkBinding {
  epoch: string;
  machineId: string;
  provenance: string;
}
export interface Replacement extends NetworkBinding {
  scopes: NetworkRow["scopes"];
  snapshot: ServiceNetworkSnapshot;
}

export function unavailable() {
  return new DeviceAccessError(
    "not_running",
    "Browser network authority changed. Ensure the reviewed Browser service and retry.",
  );
}

export function reviewedBrowser(grant: {
  extension: string;
  service: string;
  platform: boolean;
  authority: string;
  source: string;
  keys: string[];
  disabled_keys: string[];
  retired_keys: string[];
}) {
  const key = "permissions.deviceaccess:browser";
  return (
    grant.platform &&
    grant.extension === "browser" &&
    grant.service === BROWSER_SERVICE &&
    ((grant.authority === "super_admin" && grant.source === "review") ||
      (grant.authority === "operator" &&
        ["operator_config", "operator_cli"].includes(grant.source))) &&
    grant.keys.includes(key) &&
    !grant.keys.includes("permissions.deviceaccess.host:browser") &&
    !grant.disabled_keys.includes(key) &&
    !grant.retired_keys.includes(key)
  );
}

function destinations({ decisions }: Decisions) {
  return [...new Set(decisions.map((d) => d.host))].sort();
}

function authority({ decisions }: Decisions) {
  return createHash("sha256")
    .update(JSON.stringify(decisions.map(({ id, host }) => JSON.stringify([id, host])).sort()))
    .digest("hex");
}

/** No body parameter. Missing or retired private authority must never select the shared profile. */
export function exactRoute(
  scopes: NetworkRow["scopes"],
  input: Decisions,
): ServiceNetworkRoute | undefined {
  const scope = scopes.find((s) => s.conversationId === input.conversationId);
  if (!scope && !input.decisions.length) return undefined;
  if (
    !scope ||
    !input.decisions.length ||
    scope.authority !== authority(input) ||
    !isDeepStrictEqual(scope.hosts, destinations(input))
  )
    throw unavailable();
  return { conversationId: input.conversationId, scopeId: scope.scopeId };
}

export const NETWORK_IDLE_MS = 30 * 60_000;

/** Reject new excess authority locally. Renewal must still retire a now-oversized
 * conversation and keep serving the rest of the device. */
export function boundedInputs(inputs: Decisions[], requested?: string) {
  const live = inputs.filter((input) => {
    if (destinations(input).length <= SERVICE_NETWORK_MAX_HOSTS) return input.decisions.length > 0;
    if (input.conversationId !== requested) return false;
    throw new DeviceAccessError(
      "not_running",
      "Too many private Browser hosts. Revoke unused destinations before retrying.",
    );
  });
  if (live.length > SERVICE_NETWORK_MAX_SCOPES)
    throw new DeviceAccessError(
      "not_running",
      "Too many active private Browser conversations. Close one before retrying.",
    );
  return live;
}

export function buildReplacement(
  binding: NetworkBinding,
  inputs: Decisions[],
  now: number,
  prior?: Replacement,
  requested?: string,
): Replacement {
  const reusable =
    prior &&
    prior.snapshot.expiresAt > now &&
    prior.epoch === binding.epoch &&
    prior.machineId === binding.machineId &&
    prior.provenance === binding.provenance
      ? prior.scopes
      : [];
  const scopes = inputs
    .filter((i) => i.decisions.length)
    .flatMap((input) => {
      const digest = authority(input);
      const previous = reusable.find((s) => s.conversationId === input.conversationId);
      const live =
        previous && previous.idleExpiresAt > now && previous.lastUsedAt > now - NETWORK_IDLE_MS
          ? previous
          : undefined;
      // Approval rotation changes credentials, never the conversation's activity clock.
      // A maintenance read can cross the cutoff while awaiting the last decision.
      if (prior && !live && input.conversationId !== requested) return [];
      const lastUsedAt = live?.lastUsedAt ?? now;
      return [
        {
          conversationId: input.conversationId,
          scopeId: live?.authority === digest ? live.scopeId : randomUUID(),
          authority: digest,
          lastUsedAt,
          idleExpiresAt: lastUsedAt + NETWORK_IDLE_MS,
          hosts: destinations(input),
          ...(input.loopbackPorts && { loopbackPorts: input.loopbackPorts }),
        },
      ];
    })
    .sort((a, b) =>
      a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0,
    );
  const snapshot = parseServiceNetworkSnapshot({
    service: BROWSER_SERVICE,
    epoch: binding.epoch,
    revision: (prior?.snapshot.revision ?? 0) + 1,
    expiresAt: now + NETWORK_LEASE_MS,
    scopes: scopes.map(wireScope),
  });
  return { ...binding, scopes, snapshot };
}

export function wireScope({
  idleExpiresAt,
  conversationId,
  scopeId,
  hosts,
  loopbackPorts,
}: NetworkRow["scopes"][number]) {
  return { idleExpiresAt, conversationId, scopeId, hosts, ...(loopbackPorts && { loopbackPorts }) };
}
