import { randomUUID } from "node:crypto";
import type { LocalSessionReadReady, LocalSessionReadRequest } from "@capybara-hq/plugin-sdk";
import type { ReadPermit } from "../../src/dial-in/gateway/session-read-exchange.js";

export function sessionRequest(
  ready: LocalSessionReadReady,
  owner: { orgId: string; accountId: string; deviceId: string },
) {
  const { placementId, launchId, readConnectionId, digest } = ready;
  const { orgId, accountId, deviceId } = owner;
  return {
    placementId,
    launchId,
    readConnectionId,
    digest,
    orgId,
    accountId,
    deviceId,
    kind: "read",
    requestId: randomUUID(),
    treeId: randomUUID(),
    turnId: null,
    method: "readLocalCommands",
    conversationId: randomUUID(),
    agent: "codex",
    mode: "read-only",
    modeDigest: "b".repeat(64),
    root: "~/demo",
    cwd: "~/demo",
    model: null,
    effort: null,
    remainingMs: 5000,
    expiresAt: Date.now() + 30000,
  } as const satisfies LocalSessionReadRequest;
}
export function sessionEcho(req: LocalSessionReadRequest) {
  const { placementId, launchId, readConnectionId, requestId, treeId, turnId } = req;
  return {
    placementId,
    launchId,
    readConnectionId,
    requestId,
    treeId,
    turnId,
    method: "readLocalCommands",
    revision: randomUUID(),
  } as const;
}
export function permit(): ReadPermit & { control: AbortController } {
  const control = new AbortController();
  return {
    control,
    signal: control.signal,
    transitMs: 50,
    remaining: () => 5000,
    confirm: async () => true,
    check: () => true,
  };
}
