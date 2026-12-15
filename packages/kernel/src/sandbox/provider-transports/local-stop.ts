import { isDeepStrictEqual } from "node:util";
import { parseHostServiceStop, parseMachineConsent, parseTreeStop } from "@capybara-hq/plugin-sdk";
import { isDeviceBootId, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import type { DialInRelay } from "../../dial-in/relay.js";
import type { DeviceTargets } from "../../dial-in/targets.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { untilAborted } from "../../until-aborted.js";
import { verifiedTag } from "../operation-revoke.js";
import { LOCAL_DEVICE_PROVIDER } from "../providers.js";
import type { StopObligation } from "./contracts.js";

export type LocalDebt = {
  orgId: string;
  deviceId: string;
  accountId: string;
  machineId: string;
  epoch: string;
  obligation: Extract<StopObligation, { kind: "kill" | "stopTree" | "stopHostService" }>;
};
function refused(): never {
  throw new Error("Unverified local stop");
}

// A live authenticated lease is a route, never evidence of process death.
// The device supervisor checks its durable process journal before replying.
export async function sendLocalStop(
  db: KernelDb,
  targets: DeviceTargets,
  relay: DialInRelay,
  debt: LocalDebt,
  signal: AbortSignal,
  active: () => void,
) {
  const { orgId, deviceId, accountId, machineId, epoch, obligation } = debt;
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId || !machineId || !epoch) refused();
  async function pin() {
    active();
    const c = await untilAborted(targets.cleanup(deviceId, machineId), signal);
    if (!c) refused();
    active();
    const m = await untilAborted(
      db
        .selectFrom("device_machines as m")
        .innerJoin("devices as d", (j) =>
          j
            .onRef("d.id", "=", "m.device_id")
            .onRef("d.org_id", "=", "m.org_id")
            .onRef("d.owner_account_id", "=", "m.account_id"),
        )
        .select(["m.boot_id", "m.consent", "m.consent_revision"])
        .where("d.provider", "=", LOCAL_DEVICE_PROVIDER)
        .where("d.owner_kind", "=", "personal")
        .where("m.org_id", "=", orgId)
        .where("m.device_id", "=", deviceId)
        .where("m.account_id", "=", accountId)
        .where("m.id", "=", machineId)
        .where("m.program_run_id", "=", c.programRunId)
        .where("m.revoked_at", "is", null)
        .where("m.legacy_settlement_fence", "is", null)
        .executeTakeFirstOrThrow(),
      signal,
    );
    const consent = parseMachineConsent(m.consent);
    if (
      consent.epoch !== epoch ||
      consent.revision !== m.consent_revision ||
      !m.boot_id ||
      !isDeviceBootId(m.boot_id)
    )
      refused();
    active();
    return { ...c, bootId: m.boot_id };
  }
  const route = await pin();
  let body: unknown;
  switch (obligation.kind) {
    case "stopHostService": {
      if (obligation.machineId !== machineId) refused();
      body = {
        op: "service.stopHost",
        ...parseHostServiceStop({
          service: obligation.service,
          placementId: obligation.placementId,
          machineId,
        }),
      };
      break;
    }
    case "stopTree": {
      const { service, placementId, treeId } = obligation;
      body = parseDeviceFrame({ op: "stopTree", args: { service, placementId, treeId } }, "req");
      break;
    }
    case "kill":
      body = parseDeviceFrame({ op: "kill", args: { tags: [obligation.tag] } }, "req");
      break;
    default:
      return refused();
  }
  active();
  const reply = parseDeviceFrame(
    await untilAborted(
      relay.request(deviceId, body, {
        expectedConnectionId: route.connectionId,
        connection: { connectionId: route.connectionId, maxFrameBytes: route.maxFrameBytes },
        timeoutMs: 4000,
        signal,
      }),
      signal,
    ),
    "res",
  );
  if (!reply.ok) refused();
  switch (obligation.kind) {
    case "stopHostService":
      parseHostServiceStop(reply.result, obligation);
      break;
    case "stopTree":
      parseTreeStop(reply.result, obligation);
      break;
    case "kill":
      verifiedTag(obligation.tag, reply.result);
      break;
  }
  if (!isDeepStrictEqual(route, await pin())) refused();
  return route;
}
