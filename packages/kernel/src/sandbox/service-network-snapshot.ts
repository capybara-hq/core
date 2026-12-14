import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  DeviceAccessError,
  parseServiceNetworkSnapshot,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
} from "@capybara-hq/plugin-sdk";
import type { Selectable } from "kysely";
import type { DeviceServiceNetworksTable } from "../db/kernel-schema.js";
import { NETWORK_LEASE_MS } from "./service-network-timing.js";
import { BROWSER_SERVICE } from "./service-networks.js";

export type NetworkRow = Selectable<DeviceServiceNetworksTable>;
export interface Decisions {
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

export function buildReplacement(
  binding: NetworkBinding,
  inputs: Decisions[],
  now: number,
  prior?: Replacement,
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
    .map((input) => {
      const digest = authority(input);
      const old = reusable.find(
        (s) => s.conversationId === input.conversationId && s.authority === digest,
      );
      return {
        conversationId: input.conversationId,
        scopeId: old?.scopeId ?? randomUUID(),
        authority: digest,
        hosts: destinations(input),
      };
    })
    .sort((a, b) =>
      a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0,
    );
  const snapshot = parseServiceNetworkSnapshot({
    service: BROWSER_SERVICE,
    epoch: binding.epoch,
    revision: (prior?.snapshot.revision ?? 0) + 1,
    expiresAt: now + NETWORK_LEASE_MS,
    scopes: scopes.map(({ conversationId, scopeId, hosts }) => ({
      conversationId,
      scopeId,
      hosts,
    })),
  });
  return { ...binding, scopes, snapshot };
}
