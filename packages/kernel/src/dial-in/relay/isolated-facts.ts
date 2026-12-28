import { createHash } from "node:crypto";
import {
  type MachineConsent,
  parseLowerCeiling,
  parseMachineConsent,
  parseServiceAdmission,
  parseServiceNetworkSnapshot,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { z } from "zod";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import { wireScope } from "../../sandbox/service-network-snapshot.js";
import { dispatchPair, type IsolatedPin, isolatedWorkBody } from "../envelope.js";
import { leaseDigest, refused, type Transport } from "./isolated-scripts.js";

/** `work` carries a host-built ordinary request (5.1b T13); `null` reads the pin facts only. */
export type Operation =
  | "lowerCeiling"
  | { networkService: string }
  | { work: unknown }
  /** A bound isolated stream to one service (`stream-binding.ts`): facts only, no request. */
  | { stream: string };

/**
 * The work a suspended instance still takes. A resume must first settle the stops owed to the
 * instance and repeat the suspension of an earlier resume with an unknown outcome, so refusing
 * either would leave the device suspended for good. Trees and host services run outside it.
 */
const SUSPENDED_WORK: ReadonlySet<unknown> = new Set([
  "resume",
  "suspend",
  "destroy",
  "kill",
  "stopTree",
  "service.stopHost",
]);

// The host service outlives local sandbox suspension. At both capture and gateway
// recheck, accept only its status and the exact canonical stop built by withTargetStop.
// No routed request, admission, alternate encoding or other daemon operation qualifies.
function localTurnStop(work: unknown): boolean {
  const frame = work as {
    op?: unknown;
    name?: unknown;
    body?: unknown;
    admission?: unknown;
    route?: unknown;
  };
  if (frame.name !== "local-agents.agents") return false;
  if (frame.op === "service.status") return true;
  if (
    frame.op !== "service.request" ||
    frame.admission !== undefined ||
    frame.route !== undefined ||
    typeof frame.body !== "string" ||
    frame.body.length > 128
  )
    return false;
  try {
    const { conversationId } = JSON.parse(Buffer.from(frame.body, "base64").toString("utf8"));
    return (
      z.uuid().safeParse(conversationId).success &&
      frame.body === Buffer.from(JSON.stringify({ op: "stop", conversationId })).toString("base64")
    );
  } catch {
    return false;
  }
}

/** The instance states each isolated work request may target. */
function workStatuses(op: Operation): ("creating" | "running" | "suspended")[] {
  if (typeof op === "string" || !("work" in op)) return ["running"];
  // Capture reads the pin before the host hands over a body; send narrows it.
  if (!op.work) return ["creating", "running", "suspended"];
  const name = (op.work as { op?: unknown }).op;
  if (name === "create") return ["creating"];
  return (name !== undefined && SUSPENDED_WORK.has(name)) || localTurnStop(op.work)
    ? ["running", "suspended"]
    : ["running"];
}

type PinBase = Omit<IsolatedPin, "targetDigest">;

async function queryIsolatedDevice(
  db: KernelDb,
  orgId: string,
  deviceId: string,
  op: Operation,
  transport: Transport,
) {
  const rows = await db.db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", "d.id", "m.device_id")
    .innerJoin("device_instances as i", "i.device_id", "m.device_id")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .innerJoin("accounts as a", "a.id", "m.account_id")
    .innerJoin("memberships as ms", (j) =>
      j.onRef("ms.account_id", "=", "m.account_id").onRef("ms.org_id", "=", "m.org_id"),
    )
    .leftJoin("permission_authority_epochs as e", (j) =>
      j.on("e.kind", "=", "device").onRef("e.id", "=", "m.device_id"),
    )
    .leftJoin("device_service_networks as n", (j) =>
      j
        .onRef("n.org_id", "=", "m.org_id")
        .onRef("n.device_id", "=", "m.device_id")
        .onRef("n.account_id", "=", "m.account_id")
        .on("n.machine_id", "=", sql<string>`m.id::text`)
        .on(
          "n.service",
          "=",
          typeof op === "object" && "networkService" in op ? op.networkService : "",
        )
        .on("n.expires_at", ">", sql<Date>`clock_timestamp()`),
    )
    .where("m.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .where("i.org_id", "=", orgId)
    .where("m.device_id", "=", deviceId)
    .where("m.revoked_at", "is", null)
    .where("a.status", "=", "active")
    .where("o.deleted_at", "is", null)
    .where("d.deleted_at", "is", null)
    .where("d.owner_kind", "=", "personal")
    .whereRef("d.owner_account_id", "=", "m.account_id")
    .where("d.provider", "=", "device-local")
    .where("i.provider", "=", "device-local")
    .where("i.status", "in", workStatuses(op))
    .where("i.abandoned_at", "is", null)
    .select([
      "m.account_id",
      "m.id",
      "m.consent",
      "m.consent_revision",
      "m.program_run_id",
      "m.pending_ceiling_reductions",
      "i.handle",
      "i.created_at",
      "e.revision as authority",
      "n.service",
      "n.epoch",
      "n.scopes",
      "n.generation as network_generation",
      "n.revision",
      "n.expires_at",
      sql<string>`extract(epoch from i.created_at)::text`.as("created"),
    ])
    .limit(2)
    .execute();
  const [row] = rows;
  if (
    !row ||
    rows.length !== 1 ||
    row.id !== transport.machineId ||
    row.program_run_id !== transport.programRunId ||
    // A device-local instance is the device itself. Only create precedes its handle.
    (row.handle ? row.handle.id !== deviceId : workStatuses(op)[0] !== "creating")
  )
    refused();
  const consent = parseMachineConsent(row.consent);
  if (consent.revision !== row.consent_revision) refused();
  return { row, consent };
}

type QueriedDeviceRow = Awaited<ReturnType<typeof queryIsolatedDevice>>["row"];

function buildWorkFacts(
  base: PinBase,
  generation: string,
  accountId: string,
  orgId: string,
  deviceId: string,
  work: unknown,
) {
  // The relay never derives this body from kernel rows: the host built it from the
  // admitted call. Bind its exact bytes so the gateway sends nothing else.
  const body = work === null ? null : isolatedWorkBody(work);
  // A command runs as the acting owner on their own device, never as another account.
  const command = body as { op: string; args: { actor?: { accountId?: unknown } } } | null;
  if (
    (command?.op === "exec" || command?.op === "backgroundStart") &&
    command.args.actor?.accountId !== accountId
  )
    refused();
  // A service admission acts for the same owner, on this org's device (the host's build()
  // checks it too; the relay is the second check).
  const request = body as { op: string; admission?: unknown } | null;
  if (request?.op === "service.request" && request.admission !== undefined) {
    const admission = parseServiceAdmission(request.admission);
    if (
      admission.accountId !== accountId ||
      admission.orgId !== orgId ||
      admission.deviceId !== deviceId
    )
      refused();
  }
  const pin: IsolatedPin = {
    ...base,
    targetDigest: createHash("sha256")
      .update("isolated-work-v1\0")
      .update(JSON.stringify(body))
      .digest("hex"),
  };
  return { pin, generation, body, expected: undefined };
}

function buildLowerCeilingFacts(
  base: PinBase,
  generation: string,
  row: QueriedDeviceRow,
  consent: MachineConsent,
) {
  const head = row.pending_ceiling_reductions[0];
  if (!head) refused();
  const args = parseLowerCeiling(head.lower);
  const expected = parseMachineConsent(head.expected);
  if (
    args.epoch !== base.epoch ||
    expected.epoch !== args.epoch ||
    expected.revision !== args.revision ||
    args.revision > consent.revision ||
    (args.outsideSandbox === false && expected.outsideSandbox) ||
    (args.hostServices === false && expected.hostServices)
  )
    refused();
  const pin: IsolatedPin = {
    ...base,
    targetDigest: createHash("sha256").update(JSON.stringify(expected)).digest("hex"),
  };
  return { pin, generation, body: { op: "lowerCeiling" as const, args }, expected };
}

function buildNetworkFacts(
  base: PinBase,
  generation: string,
  row: QueriedDeviceRow,
): {
  pin: IsolatedPin;
  generation: string;
  body: { op: "service.network" } & ReturnType<typeof parseServiceNetworkSnapshot>;
  expected?: undefined;
} {
  if (!row.service || !row.expires_at || !row.scopes || row.epoch !== base.epoch) refused();
  const snapshot = parseServiceNetworkSnapshot({
    service: row.service,
    epoch: row.epoch,
    // The ledger keeps authority and activity metadata that the machine must never receive.
    scopes: row.scopes.map(wireScope),
    revision: Number(row.revision),
    expiresAt: row.expires_at.getTime(),
  });
  if (!row.network_generation) refused();
  const pin: IsolatedPin = {
    ...base,
    targetDigest: createHash("sha256").update(row.network_generation).digest("hex"),
  };
  return { pin, generation, body: { op: "service.network" as const, ...snapshot } };
}

/** One scoped snapshot. The consumer still needs credential, target and drain checks. */
export async function isolatedFacts(
  db: KernelDb,
  deviceId: string,
  op: Operation,
  transport: Transport,
  holder: string,
) {
  const scope = currentScope();
  if (scope?.kind !== "org" || currentStore()) refused();
  const orgId = scope.orgId;
  const { row, consent } = await queryIsolatedDevice(db, orgId, deviceId, op, transport);
  const base: PinBase = {
    ...transport,
    role: "gateway" as const,
    orgId,
    accountId: row.account_id,
    deviceId,
    instanceId: deviceId,
    epoch: consent.epoch,
    createdAt: row.created,
    dispatchGeneration: dispatchPair(row.authority, row.consent_revision),
    leaseGeneration: leaseDigest(holder),
  };
  const generation = String(row.created_at.getTime());
  if (typeof op === "object" && "work" in op) {
    return buildWorkFacts(base, generation, row.account_id, orgId, deviceId, op.work);
  }
  if (typeof op === "object" && "stream" in op) {
    // A stream sends no request through the relay: the pin binds the service it opens.
    const pin: IsolatedPin = {
      ...base,
      targetDigest: createHash("sha256")
        .update("isolated-stream-v1\0")
        .update(op.stream)
        .digest("hex"),
    };
    return { pin, generation, body: null, expected: undefined };
  }
  if (op === "lowerCeiling") {
    return buildLowerCeilingFacts(base, generation, row, consent);
  }
  return buildNetworkFacts(base, generation, row);
}
