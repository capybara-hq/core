import { randomUUID } from "node:crypto";
import type { LocalSessionReadRequest } from "@capybara-hq/plugin-sdk";
import { vi } from "vitest";
import type { LocalReadBinding } from "../../src/conversations/external/service/local-read-binding.js";
import type { LocalReadRoute } from "../../src/conversations/external/service/local-read-permit.js";
import type { LocalReadSlot } from "../../src/conversations/external/service/local-read-slot.js";
import type { LocalOwner } from "../../src/device-access/host-decisions.js";
import { captureSessionReadOffer } from "../../src/dial-in/gateway/session-read-binding.js";
import type { ExtensionPointServing } from "../../src/extensions/point-serving.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { currentStore } from "../../src/infra/database/transaction-host.js";
import { restartSocket } from "../dial-in/restart-binding-fixture.js";
import { sessionEcho } from "../dial-in/session-read-request.js";

export function readSocket(route: LocalReadRoute, slot: LocalReadSlot) {
  const s = restartSocket();
  const { deviceId, accountId, orgId } = slot;
  const { machineId, connectionId, epoch, consentRevision } = route;
  Object.assign(s.conn.identity, { deviceId, accountId, orgId, machineId });
  Object.assign(s.conn, { deviceId, connectionId, helloEpoch: epoch });
  Object.assign((s.hello.body as { consent: object }).consent, {
    epoch,
    revision: consentRevision,
  });
  s.features.splice(1, 1, "localSessionReadV1");
  const bind = captureSessionReadOffer(s.conn, s.hello);
  const lane = bind?.({ ...s.start(), machineId, connectionId, localSessionReadV1: true });
  if (!lane) throw new Error("missing lane");
  lane.register(route.ready);
  const frames: LocalSessionReadRequest[] = [];
  const nested: boolean[] = [];
  const revision = randomUUID();
  s.conn.socket.send = (text) => {
    const req: LocalSessionReadRequest = JSON.parse(text).body;
    frames.push(req);
    nested.push(!!currentStore());
    const echo = { ...sessionEcho(req), method: "readLocalGoal" as const, revision };
    if (req.kind === "read")
      lane.receive({ ...echo, kind: "result", observation: { state: "absent" } });
    else lane.receive({ ...echo, kind: "checked", current: true });
  };
  return {
    socket: s.conn,
    conn: { identity: s.conn.identity, sessionReads: lane },
    frames,
    nested,
  };
}

export function gatewayBinding(who: LocalOwner) {
  const binding = {
    ...who,
    machineId: randomUUID(),
    epoch: "original",
    instanceId: "instance",
    placementId: randomUUID(),
    digest: `sha256:${"b".repeat(64)}`,
    treeId: randomUUID(),
    bindingId: randomUUID(),
    bindingRevision: 2,
    modeId: randomUUID(),
    modeRevision: 7,
    hostConsentId: randomUUID(),
    hostConsentRevision: 1,
    serviceConsentId: randomUUID(),
    serviceConsentRevision: 1,
    agent: "codex",
    mode: "read-only",
    root: "~/demo",
    cwd: "~/demo",
    modeDigest: "c".repeat(64),
    model: null,
    effort: null,
    turnId: null,
    deliveredSeq: "9007199254740993",
    ceilingRevision: 4,
    grant: {
      generation: 1,
      realm: "isolated",
      sha256: null,
      sha512: "a".repeat(128),
      version: "1",
    },
  } as const satisfies LocalReadBinding;
  const route = {
    machineId: binding.machineId,
    epoch: binding.epoch,
    consentRevision: binding.ceilingRevision,
    connectionId: randomUUID(),
    ready: {
      kind: "ready",
      placementId: binding.placementId,
      digest: binding.digest,
      launchId: randomUUID(),
      readConnectionId: randomUUID(),
    },
  } as const;
  return { binding, route };
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function withBlockedSlot(
  slot: LocalReadSlot,
  run: (fn: (db: KernelDb) => Promise<void>) => Promise<void>,
  check: () => Promise<void>,
) {
  const release = barrier();
  const held = barrier();
  const blocker = run(async (db) => {
    await db
      .selectFrom("conversation_local_read_slots")
      .where("org_id", "=", slot.orgId)
      .where("request_id", "=", slot.requestId)
      .select("request_id")
      .forUpdate()
      .executeTakeFirstOrThrow();
    held.resolve();
    await release.promise;
  });
  try {
    await Promise.race([held.promise, blocker]);
    await check();
  } finally {
    release.resolve();
    await blocker;
  }
}

export function gatewayTarget() {
  const readLocalGoal = vi.fn<() => void>();
  const impl = { localReadInputV1: { readLocalGoal: true }, readLocalGoal };
  const effective = {
    ok: true,
    source: "copy",
    config: { privateValue: "hidden-config" },
  } as const;
  const refresh = vi.fn(
    async (): Promise<{ ok: true; source: "copy" | "platform"; config: unknown } | undefined> =>
      effective,
  );
  const check = vi.fn(() => true);
  const pinLocalRead = vi.fn<ExtensionPointServing["pinLocalRead"]>(() => ({
    impl: impl as never,
    refresh,
    check,
  }));
  return { points: { pinLocalRead }, readLocalGoal, impl, refresh, check, effective };
}

export function changeConfigDuring(
  run: (fn: (db: KernelDb) => Promise<void>) => Promise<void>,
  orgId: string,
  kind: "restore" | "copy" | "deployment",
) {
  const ready = barrier();
  const changed = ready.promise.then(async () => {
    if (kind === "deployment") {
      await run(async (db) => {
        await db
          .insertInto("extension_deployment_configs")
          .values({ plugin: "local-agents", config: "{}" })
          .onConflict((c) => c.column("plugin").doUpdateSet({ updated_at: new Date() }))
          .execute();
      });
      return;
    }
    await run(async (db) => {
      await db
        .insertInto("extension_org_overrides")
        .values({ org_id: orgId, plugin: "local-agents" })
        .onConflict((c) => c.columns(["plugin", "org_id"]).doUpdateSet({ updated_at: new Date() }))
        .execute();
    });
    if (kind === "restore")
      await run(async (db) => {
        await db
          .deleteFrom("extension_org_overrides")
          .where("org_id", "=", orgId)
          .where("plugin", "=", "local-agents")
          .execute();
      });
  });
  return async () => {
    ready.resolve();
    await changed;
  };
}
