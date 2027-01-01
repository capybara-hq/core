import { randomUUID } from "node:crypto";
import {
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  decodeLocalObservationMachineFrame,
  encodeLocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { LocalObservationProjection } from "../../src/conversations/external/local-observation-projection.js";
import { confirmTree } from "../../src/devices/grant-lifecycle.js";
import {
  readLocalSessionPlacement,
  readObservationService,
  revalidateObservationService,
} from "../../src/dial-in/observation-authority.js";
import {
  ObservationGenerations,
  observationKeys,
} from "../../src/dial-in/observation-generation.js";
import { ObservationReceipts } from "../../src/dial-in/observation-receipts.js";
import { fullAccessKey } from "../../src/extensions/execution-realm.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import {
  localLaunch,
  observationReservations,
  serveLocal,
} from "../conversations/action-fixture.js";
import { hostCeiling } from "../device-access/host-fixture.js";
import { replicaStatusFor } from "../helpers/extensions.js";
import {
  createOrg,
  enableExtensions,
  gate,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import {
  approveObservationPlugin,
  dialKey,
  installObservationPlugin,
  installObservationProvider,
} from "./observation-plugin.js";

let pg: TestContainer, redis: TestContainer;
let a: TestKernel, b: TestKernel;
let db: KernelDb, reader: KernelDb;
let orgId: string, accountId: string;
const plugin = "local-agents";
const provider = "device-local";
const hostKey = `${DEVICE_HOST_KEY_PREFIX}agents`;
const accessKey = `${DEVICE_ACCESS_KEY_PREFIX}agents`;
const targetKey = "provides:conversation-target@1";
const keys = [hostKey, accessKey, fullAccessKey("device")];
const readKeys = [...keys, targetKey];
const sha256 = "a".repeat(64);
const sha512 = "b".repeat(128);
const version = "1.0.0";

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], db: { rls: "enforce" } },
  );
  a = await startKernel(config);
  b = await startKernel(config);
  db = a.app.get(KernelDb);
  reader = b.app.get(KernelDb);
  accountId = (
    await a.app
      .get(AccountsService)
      .createLocal({ login: "owner", displayName: "Owner", password: PW })
  ).id;
  orgId = await createOrg(await session(a, "owner"));
  await enableExtensions(db.pool, orgId, plugin, provider);
  await withOrgScope(orgId, async () => {
    await installObservationPlugin(db, plugin, sha256, sha512, readKeys);
    await installObservationProvider(db);
  });
});

afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function fixture() {
  const {
    id,
    modeId,
    bindingId,
    who: { deviceId },
    machineId,
    placement_id: placementId,
  } = await localLaunch(db, orgId, accountId);
  await db.updateTable("devices").where("id", "=", deviceId).set({ provider }).execute();
  await db
    .updateTable("device_instances")
    .where("device_id", "=", deviceId)
    .set({ provider })
    .execute();
  const placement = () =>
    db.updateTable("device_service_placements").where("placement_id", "=", placementId);
  const { digest } = await db
    .selectFrom("device_service_placements")
    .select("digest")
    .where("placement_id", "=", placementId)
    .executeTakeFirstOrThrow();
  const plan = (caller: object, overrides: object = {}) =>
    JSON.stringify({
      caller: { extension: plugin, services: ["agents"], hostServices: ["agents"], ...caller },
      digest,
      service: "local-agents.agents",
      ...overrides,
    });
  await placement()
    .set({ spec: plan({ sha256 }) })
    .execute();
  const identity = { accountId, orgId, deviceId, machineId };
  const frame = decodeLocalObservationMachineFrame(
    encodeLocalObservationMachineFrame(
      {
        type: "register",
        generation: 1,
        incarnation: randomUUID(),
        placementId,
        digest,
      },
      1024,
    ),
    1024,
  );
  if (frame.type !== "register") throw Error("Wrong frame");
  const service = {
    ...identity,
    epoch: hostCeiling.epoch,
    instanceId: deviceId,
    placementId,
    digest,
  };
  expect(await readObservationService(reader, identity, frame)).toEqual(service);
  return {
    id,
    modeId,
    bindingId,
    deviceId,
    machineId,
    identity,
    frame,
    service,
    placement,
    plan,
    active: () => readLocalSessionPlacement(reader, identity, frame),
    recheck: () => revalidateObservationService(reader, service),
  };
}

async function running(treeId: string = randomUUID()) {
  const { id, modeId, bindingId, service, placement } = await fixture();
  const { reserve, another } = await observationReservations(
    db,
    a.app.get(OutboxService),
    service,
    id,
    modeId,
    bindingId,
  );
  const { key, row } = await reserve(treeId);
  expect(await confirmTree(db.db, key, 1)).toBe(true);
  return { id, row, service, another, modeId, placement };
}

const viewer = () => ({ orgId, accountId, serving: [plugin] });
type Read = ObservationReceipts["read"];

it("projects only visible owner rows, batching siblings and isolating identical trees across devices", () =>
  withOrgScope(orgId, async () => {
    const first = await running();
    const second = await running(first.row.treeId);
    const sibling = await first.another(randomUUID());
    await first.another(randomUUID());
    let calls = 0;
    const projection = new LocalObservationProjection({
      async read(service, bindings) {
        calls++;
        const primary = service.deviceId === first.service.deviceId;
        expect(service).toEqual(primary ? first.service : second.service);
        expect(new Set(bindings)).toEqual(new Set(primary ? [first.row, sibling] : [second.row]));
        return async (current) =>
          new Map(
            current.map((row) => [
              row.treeId,
              { state: primary ? "running" : "idle", remainingMs: 25000 },
            ]),
          );
      },
    });
    const ids = [first.id, second.id, sibling.conversationId, first.id, randomUUID()];
    expect(await projection.read(reader, { ...viewer(), accountId: randomUUID() }, ids)).toEqual(
      new Map(),
    );
    expect(await projection.read(reader, { ...viewer(), serving: [] }, ids)).toEqual(new Map());
    expect(await withOrgScope(randomUUID(), () => projection.read(reader, viewer(), ids))).toEqual(
      new Map(),
    );
    expect(calls).toBe(0);
    const result = await projection.read(reader, viewer(), ids);
    expect(result.size).toBe(3);
    expect(calls).toBe(2);
    expect(result.get(first.id)?.state).toBe("running");
    expect(result.get(second.id)?.state).toBe("idle");
    expect(result.get(sibling.conversationId)?.state).toBe("running");
    for (const item of result.values()) expect(item.remainingMs).toBeLessThan(25000);
  }));

it("rechecks authority after receipts even when a stale finalizer still has a positive", () =>
  withOrgScope(orgId, async () => {
    for (const change of [
      "death",
      "ack",
      "archive",
      "rebind",
      "revoke",
      "unapproved",
      "replacement",
    ]) {
      const { id, row, modeId, placement, service } = await running();
      let changed = false;
      const read: Read = async () => {
        const launch = () =>
          db.updateTable("device_local_launches").where("conversation_id", "=", id);
        if (change === "death") await launch().set({ death_reported: true }).execute();
        if (change === "ack") await launch().set({ stop_acknowledged: true }).execute();
        if (change === "archive")
          await db
            .updateTable("conversations")
            .set({ archived_at: new Date() })
            .where("id", "=", id)
            .execute();
        if (change === "rebind")
          await db
            .updateTable("device_work_bindings")
            .set({ revision: 2 })
            .where("id", "=", row.bindingId)
            .execute();
        if (change === "revoke")
          await db
            .updateTable("device_person_modes")
            .set({ revoked_at: new Date(), revoked_reason: "archived" })
            .where("id", "=", modeId)
            .execute();
        if (change === "replacement") {
          const digest = `sha256:${"e".repeat(64)}`;
          await placement().set({ digest }).execute();
          await db
            .updateTable("device_host_services")
            .set({ digest })
            .where("placement_id", "=", service.placementId)
            .execute();
          // Isolate the service identity by keeping even the grant revisions
          // and running binding identical across a fixture-only replacement.
          await db
            .updateTable("device_owner_consents")
            .set({ files_digest: digest })
            .where("device_id", "=", service.deviceId)
            .where("kind", "=", "service")
            .execute();
          await launch().set({ digest }).execute();
          const now = await readObservationService(reader, service, { ...service, digest });
          expect(now).toEqual({ ...service, digest });
        }
        if (change === "unapproved")
          await placement()
            .set({
              spec: JSON.stringify({ caller: { extension: plugin, sha256: "f".repeat(64) } }),
            })
            .execute();
        changed = true;
        return async () => new Map([[row.treeId, { state: "idle", remainingMs: 25000 }]]);
      };
      let error: unknown;
      const checkedRead: Read = async (s, b) =>
        read(s, b).catch((e) => {
          error = e;
          throw e;
        });
      expect(
        await new LocalObservationProjection({ read: checkedRead }).read(reader, viewer(), [id]),
        change,
      ).toEqual(new Map());
      if (error) throw error;
      expect(changed, change).toBe(true);
    }
  }));

it("projects a live receipt across replicas and drops it on withdrawal during the read", () =>
  withOrgScope(orgId, async () => {
    const { id, row, service } = await running();
    const c = { deviceId: service.deviceId, token: randomUUID(), connectionId: randomUUID() };
    const f = {
      type: "register",
      generation: 1,
      incarnation: randomUUID(),
      digest: service.digest,
      placementId: service.placementId,
    } as const;
    const read = await session(b, "owner");
    const get = async (suffix: string) => {
      const response = await read({
        method: "GET",
        url: `/api/v1/orgs/${orgId}/conversations${suffix}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const client = new Redis(redis.url);
    const lifecycle = new ObservationGenerations(client);
    const writer = new ObservationReceipts(client);
    const receipts = new ObservationReceipts(client);
    const withdrawal = randomUUID();
    const target = serveLocal(b, orgId);
    try {
      const [lease] = observationKeys(c);
      await client.set(lease, c.token, "PX", 120000);
      expect(await (await lifecycle.reserve(c))?.(() => true)).toBe(true);
      expect(await lifecycle.register(c, service, f)).toBe(true);
      const challenge = await writer.issue(c, service, f, [row]);
      if (!challenge) throw Error("Missing challenge");
      expect(
        await writer.accept(
          c,
          service,
          {
            type: "report",
            generation: f.generation,
            incarnation: f.incarnation,
            challenge,
            seq: 1,
            rows: [{ treeId: row.treeId, state: "idle" }],
          },
          [row],
        ),
      ).toEqual({ changed: true });
      const projection = new LocalObservationProjection(receipts);
      const result = await projection.read(reader, viewer(), [id]);
      expect(result.get(id)?.state).toBe("idle");
      const groups = (await get("/groups")).groups;
      const group = groups.find((g: { conversations: { id: string }[] }) =>
        g.conversations.some((r) => r.id === id),
      );
      const location = `?locationKey=${group.key}&withFacets=true`;
      const overflow = await get(location);
      for (const rows of [group.conversations, overflow.conversations]) {
        const hint = rows.find((r: { id: string }) => r.id === id).localProcess;
        expect(hint).toEqual({ state: "idle", remainingMs: expect.any(Number) });
        expect(hint.remainingMs).toBeGreaterThan(0);
        expect(hint.remainingMs).toBeLessThan(25_000);
      }
      const history = await get("");
      expect(history.conversations.find((r: { id: string }) => r.id === id)).not.toHaveProperty(
        "localProcess",
      );
      const turnId = randomUUID();
      await db
        .updateTable("conversations")
        .set({ external_state: "running" })
        .where("id", "=", id)
        .execute();
      await db
        .insertInto("conversation_events")
        .values({
          org_id: orgId,
          conversation_id: id,
          seq: "1",
          type: "external_user_message",
          payload: JSON.stringify({ messageId: turnId, deliverySeq: 1 }),
        })
        .execute();
      await db
        .insertInto("device_host_decisions")
        .values({
          id: randomUUID(),
          org_id: orgId,
          account_id: accountId,
          device_id: service.deviceId,
          conversation_id: id,
          tree_id: row.treeId,
          placement_id: service.placementId,
          turn_id: turnId,
          kind: "message",
          scope: "{}",
          decision: JSON.stringify({ outcome: "accepted" }),
          dispatched_at: new Date(),
        })
        .execute();
      const turn = async () =>
        (await get(location)).conversations.find((r: { id: string }) => r.id === id).localTurn;
      expect(await turn()).toEqual({ state: "unknown" });
      const report = {
        type: "report",
        generation: f.generation,
        incarnation: f.incarnation,
        challenge,
        seq: 2,
        rows: [{ treeId: row.treeId, state: "running" }],
      } as const;
      await writer.accept(c, service, { ...report, rows: [...report.rows] }, [row]);
      const observed = await turn();
      expect(observed).toMatchObject({ state: "running" });
      // No new frame and a duplicate cannot renew or withdraw the original receipt.
      await writer.accept(c, service, { ...report, rows: [...report.rows] }, [row]);
      expect((await turn()).remainingMs).toBeLessThanOrEqual(observed.remainingMs);
      expect(await projection.read(reader, viewer(), [id], new Map([[id, randomUUID()]]))).toEqual(
        new Map(),
      );
      let withdrawn = false;
      const during = new LocalObservationProjection({
        async read(s, bindings) {
          const finalize = await receipts.read(s, bindings);
          await db
            .insertInto("device_withdrawals")
            .values({ org_id: orgId, id: withdrawal, scope: "org-provider", provider })
            .execute();
          withdrawn = true;
          return finalize;
        },
      });
      expect(await during.read(reader, viewer(), [id])).toEqual(new Map());
      expect(withdrawn).toBe(true);
      expect(await turn()).toEqual({ state: "unknown" });
      const after = await get(location);
      expect(after.conversations.find((r: { id: string }) => r.id === id)).not.toHaveProperty(
        "localProcess",
      );
    } finally {
      target.mockRestore();
      receipts.close();
      writer.close();
      lifecycle.close();
      client.disconnect();
      await db.deleteFrom("device_withdrawals").where("id", "=", withdrawal).execute();
    }
  }));

it("subtracts page latency, expires short receipts and ignores unavailable evidence", () =>
  withOrgScope(orgId, async () => {
    const { id, row, another } = await running();
    const short = await another(randomUUID());
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      const page = new LocalObservationProjection({
        async read() {
          vi.advanceTimersByTime(100);
          return async () => {
            vi.advanceTimersByTime(100);
            return new Map([
              [row.treeId, { state: "idle", remainingMs: 23000 }],
              [short.treeId, { state: "running", remainingMs: 199 }],
            ]);
          };
        },
      });
      expect(await page.read(reader, viewer(), [id, short.conversationId])).toEqual(
        new Map([[id, { state: "idle", remainingMs: 22799 }]]),
      );
      const fail = new LocalObservationProjection({
        async read() {
          throw Error("Unavailable");
        },
      });
      expect(await fail.read(reader, viewer(), [id])).toEqual(new Map());
    } finally {
      vi.useRealTimers();
    }
  }));

it("bounds concurrent services and keeps timed-out slots until pending I/O settles", () =>
  withOrgScope(orgId, async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await running()).id);
    const release = gate();
    const started = gate();
    let reads = 0,
      finalized = 0;
    const projection = new LocalObservationProjection({
      async read() {
        if (++reads === 8) started.open();
        await release.promise;
        return async () => {
          finalized++;
          return new Map();
        };
      },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      const run = () => projection.read(reader, viewer(), ids);
      const pages = [run(), run()];
      await started.promise;
      expect(reads).toBe(8);
      vi.advanceTimersByTime(501);
      expect(await Promise.all(pages)).toEqual([new Map(), new Map()]);
      expect(await run()).toEqual(new Map());
      release.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(8);
      expect(finalized).toBe(0);
    } finally {
      release.open();
      vi.useRealTimers();
    }
  }));

it("accepts only a canonical registration on the authenticated owner and device", () =>
  withOrgScope(orgId, async () => {
    const { identity, frame, service, recheck } = await fixture();
    expect(await recheck()).toEqual(service);
    for (const field of Object.keys(identity))
      expect(
        await readObservationService(reader, { ...identity, [field]: randomUUID() }, frame),
      ).toBeUndefined();
    expect(await withOrgScope(randomUUID(), () => recheck())).toBeUndefined();
    expect(
      await readObservationService(reader, identity, { ...frame, placementId: randomUUID() }),
    ).toBeUndefined();
    for (const digest of [
      frame.digest.slice(7),
      frame.digest.toUpperCase(),
      `sha256:${"c".repeat(64)}`,
    ])
      expect(await readObservationService(reader, identity, { ...frame, digest })).toBeUndefined();
    for (const field of ["instanceId", "epoch"])
      expect(
        await revalidateObservationService(reader, { ...service, [field]: randomUUID() }),
      ).toBeUndefined();
  }));

it("waits for the committed start even if the process already advertised its digest", () =>
  withOrgScope(orgId, async () => {
    const { placement, deviceId, identity, frame, service } = await fixture();
    const host = () => db.updateTable("device_host_services").where("device_id", "=", deviceId);
    await placement().set({ status: "installing" }).execute();
    await host().set({ digest: null, started_at: null }).execute();
    const read = () => readObservationService(reader, identity, frame);
    expect(await read()).toBeUndefined();
    await host().set({ digest: frame.digest, started_at: new Date() }).execute();
    expect(await read()).toBeUndefined();
    await placement().set({ status: "ready" }).execute();
    expect(await read()).toEqual(service);
    await host().set({ digest: null, started_at: null }).execute();
    expect(await read()).toBeUndefined();
  }));

it("drops a replaced placement, owed stop and retiring host on the next replica read", () =>
  withOrgScope(orgId, async () => {
    const { placement, deviceId, recheck, service } = await fixture();
    const host = () => db.updateTable("device_host_services").where("device_id", "=", deviceId);
    await placement().set({ status: "sealed" }).execute();
    expect(await recheck()).toEqual(service);
    await placement().set({ status: "retiring" }).execute();
    expect(await recheck()).toBeUndefined();
    await placement().set({ status: "ready" }).execute();
    await host().set({ stop_owed_at: new Date() }).execute();
    expect(await recheck()).toBeUndefined();
    await host().set({ stop_owed_at: null, placement_id: randomUUID() }).execute();
    expect(await recheck()).toBeUndefined();
  }));

it("withdraws on a stale ceiling, revoked service approval or changed enrollment", () =>
  withOrgScope(orgId, async () => {
    const { deviceId, machineId, recheck } = await fixture();
    const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
    await machine()
      .set({ consent_revision: hostCeiling.revision + 1 })
      .execute();
    expect(await recheck()).toBeUndefined();
    await machine().set({ consent_revision: hostCeiling.revision }).execute();
    const service = () =>
      db
        .updateTable("device_owner_consents")
        .where("device_id", "=", deviceId)
        .where("kind", "=", "service");
    await service().set({ revoked_at: new Date(), revoked_reason: "withdrawn" }).execute();
    expect(await recheck()).toBeUndefined();
    await service().set({ revoked_at: null, revoked_reason: null }).execute();
    await machine().set({ revoked_at: new Date() }).execute();
    expect(await recheck()).toBeUndefined();
  }));

it("rejects a different package, missing realm, disabled service key and disabled provider", () =>
  withOrgScope(orgId, async () => {
    const { placement, plan, recheck, service } = await fixture();
    await placement()
      .set({ spec: plan({ sha256: "c".repeat(64) }) })
      .execute();
    expect(await recheck()).toBeUndefined();
    await placement()
      .set({ spec: plan({ sha256 }) })
      .execute();
    const grant = () => db.updateTable("extension_revision_grants").where("plugin", "=", plugin);
    const toggle = () =>
      db
        .updateTable("component_org_switches")
        .where("org_id", "=", orgId)
        .where("component_id", "=", provider);
    try {
      for (const key of keys) {
        await grant()
          .set({ state: "partially_revoked", disabled_keys: JSON.stringify([key]) })
          .execute();
        expect(await recheck()).toBeUndefined();
      }
      await grant().set({ state: "approved", disabled_keys: "[]" }).execute();
      expect(await recheck()).toEqual(service);
      await toggle().set({ enabled: false }).execute();
      expect(await recheck()).toBeUndefined();
    } finally {
      await grant().set({ state: "approved", disabled_keys: "[]" }).execute();
      await toggle().set({ enabled: true }).execute();
    }
  }));

it("requires an active dial-in provider and a running instance", () =>
  withOrgScope(orgId, async () => {
    const { deviceId, recheck, service } = await fixture();
    const providerGrant = () =>
      db.updateTable("extension_revision_grants").where("plugin", "=", provider);
    try {
      await providerGrant()
        .set({ state: "partially_revoked", disabled_keys: JSON.stringify([dialKey]) })
        .execute();
      expect(await recheck()).toBeUndefined();
    } finally {
      await providerGrant().set({ state: "approved", disabled_keys: "[]" }).execute();
    }
    expect(await recheck()).toEqual(service);
    await db
      .updateTable("device_instances")
      .where("device_id", "=", deviceId)
      .set({ status: "suspended" })
      .execute();
    expect(await recheck()).toBeUndefined();
  }));

const isolated = { generation: 1, realm: "isolated" };
const installedGrant = { ...isolated, version, sha256, sha512 };

it("keeps passive observation available without exact persisted local read authority", () =>
  withOrgScope(orgId, async () => {
    const { placement, plan, active, recheck, service } = await fixture();
    for (const localReadGrant of [
      undefined,
      null,
      [],
      "isolated",
      {},
      { generation: 1 },
      { realm: "isolated" },
      { ...isolated, generation: "1" },
      { ...isolated, generation: 1.5 },
      { ...isolated, realm: "server" },
      { ...isolated, extra: true },
    ]) {
      await placement()
        .set({ spec: plan({ sha256, localReadGrant }) })
        .execute();
      expect(await recheck()).toEqual(service);
      expect(await active(), JSON.stringify(localReadGrant)).toBeUndefined();
    }
    for (const revision of [{}, { version: null, sha512: null }, { version, sha512 }]) {
      await placement()
        .set({ spec: plan({ sha256, revision, localReadGrant: isolated }) })
        .execute();
      expect(await active()).toBeUndefined();
    }
    await placement()
      .set({ spec: plan({ sha256, localReadGrant: isolated }) })
      .execute();
    expect(await active()).toEqual({
      service,
      ceilingRevision: hostCeiling.revision,
      grant: installedGrant,
    });
  }));

it("requires the config-declared revision's exact live serving digest", () =>
  withOrgScope(orgId, async () => {
    const { placement, plan, recheck, service, active } = await fixture();
    const replicaId = randomUUID();
    const status = replicaStatusFor(db.pool, replicaId);
    const write = (servingSha512: string) =>
      status.write({
        plugin,
        version,
        sha256: null,
        source: "config",
        state: "loaded",
        reason: null,
        detail: null,
        servingSha512,
      });
    await placement()
      .set({ spec: plan({ revision: { version, sha512 }, localReadGrant: isolated }) })
      .execute();
    expect(await recheck()).toBeUndefined();
    expect(await active()).toBeUndefined();
    const installed = await db
      .deleteFrom("extension_installs")
      .where("name", "=", plugin)
      .returningAll()
      .executeTakeFirstOrThrow();
    try {
      await write("e".repeat(128));
      expect(await recheck()).toBeUndefined();
      expect(await active()).toBeUndefined();
      await write(sha512);
      expect(await recheck()).toEqual(service);
      expect(await active()).toEqual({
        service,
        ceilingRevision: hostCeiling.revision,
        grant: { ...installedGrant, sha256: null },
      });
      await placement()
        .set({
          spec: plan({ revision: { version, sha512, extra: true }, localReadGrant: isolated }),
        })
        .execute();
      expect(await active()).toBeUndefined();
      await placement()
        .set({ spec: plan({ revision: { version, sha512 }, localReadGrant: isolated }) })
        .execute();
      await db
        .updateTable("extension_replica_status")
        .where("replica_id", "=", replicaId)
        .set({ heartbeat_at: new Date(0) })
        .execute();
      expect(await recheck()).toBeUndefined();
      expect(await active()).toBeUndefined();
    } finally {
      await db.deleteFrom("extension_replica_status").where("replica_id", "=", replicaId).execute();
      await db.insertInto("extension_installs").values(installed).execute();
    }
  }));

it("binds a config archive to both served digests on one fresh replica without an install", () =>
  withOrgScope(orgId, async () => {
    const { placement, plan, active, service, recheck } = await fixture();
    const revision = { version, sha512 };
    const archive = { revision, sha256, localReadGrant: isolated };
    const setCaller = (overrides: object = {}) =>
      placement()
        .set({ spec: plan({ ...archive, ...overrides }) })
        .execute();
    const first = randomUUID();
    const second = randomUUID();
    const write = (id: string, servingSha256: string, servingSha512: string) =>
      replicaStatusFor(db.pool, id).write({
        plugin,
        version,
        sha256,
        source: "config",
        state: "loaded",
        reason: null,
        detail: null,
        servingSha256,
        servingSha512,
      });
    await setCaller();
    await write(first, sha256, sha512);
    expect(await active()).toBeUndefined();
    const installed = await db
      .deleteFrom("extension_installs")
      .where("name", "=", plugin)
      .returningAll()
      .executeTakeFirstOrThrow();
    try {
      const expected = {
        service,
        ceilingRevision: hostCeiling.revision,
        grant: { ...installedGrant, sha256: null },
      };
      expect(await active()).toEqual(expected);
      expect(await recheck()).toBeUndefined();
      for (const overrides of [
        { revision: { ...revision, extra: true } },
        { revision: { ...revision, version: "2.0.0" } },
        { revision: null },
        { sha256: null },
        { sha256: "e".repeat(64) },
        { localReadGrant: { ...isolated, generation: 2 } },
      ]) {
        await setCaller(overrides);
        expect(await active(), JSON.stringify(overrides)).toBeUndefined();
      }
      // JSONB text extraction expands 1e63 into a valid-looking 64-digit digest.
      const numeric = `1${"0".repeat(63)}`;
      await write(first, numeric, sha512);
      await setCaller({ sha256: numeric });
      expect(await active()).toEqual(expected);
      await setCaller({ sha256: 1e63 });
      expect(await active()).toBeUndefined();
      await setCaller();
      await write(first, sha256, "e".repeat(128));
      await write(second, "f".repeat(64), sha512);
      expect(await active()).toBeUndefined();
      await write(first, sha256, sha512);
      expect(await active()).toEqual(expected);
      await db
        .updateTable("extension_replica_status")
        .where("replica_id", "=", first)
        .set({ heartbeat_at: new Date(0) })
        .execute();
      expect(await active()).toBeUndefined();
    } finally {
      await db
        .deleteFrom("extension_replica_status")
        .where("replica_id", "in", [first, second])
        .execute();
      await db.insertInto("extension_installs").values(installed).execute();
    }
  }));

async function activeFixture() {
  const f = await fixture();
  const setProof = (localReadGrant: typeof isolated, overrides?: object) =>
    f
      .placement()
      .set({ spec: f.plan({ sha256, localReadGrant }, overrides) })
      .execute();
  await setProof(isolated);
  expect(await f.active()).toEqual({
    service: f.service,
    ceilingRevision: hostCeiling.revision,
    grant: installedGrant,
  });
  return { ...f, setProof };
}

it("requires the authenticated placement and a matching ready plan with no pending rotation", () =>
  withOrgScope(orgId, async () => {
    const { placement, identity, frame, active, setProof, recheck, service } =
      await activeFixture();
    for (const field of Object.keys(identity))
      expect(
        await readLocalSessionPlacement(reader, { ...identity, [field]: randomUUID() }, frame),
      ).toBeUndefined();
    expect(await withOrgScope(randomUUID(), active)).toBeUndefined();
    expect(
      await readLocalSessionPlacement(reader, identity, { ...frame, placementId: randomUUID() }),
    ).toBeUndefined();
    expect(
      await readLocalSessionPlacement(reader, identity, {
        ...frame,
        digest: `sha256:${"e".repeat(64)}`,
      }),
    ).toBeUndefined();
    for (const overrides of [
      { digest: `sha256:${"e".repeat(64)}` },
      { service: "local-agents.other" },
    ]) {
      await setProof(isolated, overrides);
      expect(await active()).toBeUndefined();
    }
    await setProof(isolated);
    for (const change of [
      { status: "sealed" },
      { next_spec: "{}" },
      { rotation_from: randomUUID() },
    ] as const) {
      await placement().set(change).execute();
      expect(await active()).toBeUndefined();
      expect(await recheck()).toEqual(service);
      await placement().set({ status: "ready", next_spec: null, rotation_from: null }).execute();
    }
    expect(await active()).toEqual({
      service,
      ceilingRevision: hostCeiling.revision,
      grant: installedGrant,
    });
  }));

const localGrant = () => db.updateTable("extension_revision_grants").where("plugin", "=", plugin);

it("does not lend a new approval generation to a placement of the identical package", () =>
  withOrgScope(orgId, async () => {
    const { active, recheck, service, setProof } = await activeFixture();
    const pointer = () => db.updateTable("extension_installs").where("name", "=", plugin);
    const replacement = { ...isolated, generation: 2 };
    try {
      await localGrant().set({ state: "revoked" }).execute();
      await approveObservationPlugin(db, plugin, sha512, readKeys, 2);
      await setProof(replacement);
      expect(await active()).toBeUndefined();
      await setProof(isolated);
      await pointer().set({ approved_generation: 2 }).execute();
      expect(await recheck()).toEqual(service);
      expect(await active()).toBeUndefined();
      await setProof(replacement);
      expect(await active()).toEqual({
        service,
        ceilingRevision: hostCeiling.revision,
        grant: { ...installedGrant, generation: 2 },
      });
    } finally {
      await pointer().set({ approved_generation: 1 }).execute();
      await db
        .deleteFrom("extension_revision_grants")
        .where("plugin", "=", plugin)
        .where("generation", "=", 2)
        .execute();
      await localGrant().set({ state: "approved" }).execute();
    }
  }));

it("requires live org approval, device realm and every active service key on each replica read", () =>
  withOrgScope(orgId, async () => {
    const { active, service, recheck } = await activeFixture();
    try {
      for (const key of readKeys) {
        await localGrant()
          .set({ state: "partially_revoked", disabled_keys: JSON.stringify([key]) })
          .execute();
        expect(await active(), key).toBeUndefined();
      }
      expect(await recheck()).toEqual(service);
      await localGrant()
        .set({ state: "approved", disabled_keys: "[]", retired_keys: JSON.stringify([targetKey]) })
        .execute();
      expect(await active()).toBeUndefined();
      expect(await recheck()).toEqual(service);
      await localGrant().set({ retired_keys: "[]", approval_scope: "named" }).execute();
      expect(await active()).toBeUndefined();
      await localGrant()
        .set({ approval_scope: "all", realms: JSON.stringify({ device: [hostKey, 1] }) })
        .execute();
      expect(await active()).toBeUndefined();
      await localGrant().set({ realms: "{}" }).execute();
      expect(await active()).toBeUndefined();
    } finally {
      await localGrant()
        .set({
          state: "approved",
          disabled_keys: "[]",
          retired_keys: "[]",
          approval_scope: "all",
          realms: JSON.stringify({ device: [hostKey] }),
        })
        .execute();
    }
  }));

it.each(["host.no-isolation", "execution.config.unsupported"])(
  "requires live server full access and the reviewed reason %s for in-process reads",
  (reason) =>
    withOrgScope(orgId, async () => {
      const { active, service, setProof, recheck } = await activeFixture();
      const inProcess = { ...isolated, realm: "in-process" };
      const server = fullAccessKey("server");
      const realms = JSON.stringify({ device: [hostKey], server: [reason] });
      await setProof(inProcess);
      expect(await active()).toBeUndefined();
      try {
        await localGrant().set({ realms }).execute();
        expect(await active()).toBeUndefined();
        await localGrant()
          .set({
            keys: JSON.stringify([...readKeys, server]),
            realms: JSON.stringify({ device: [hostKey], server: [] }),
          })
          .execute();
        expect(await active()).toBeUndefined();
        await localGrant().set({ realms }).execute();
        expect(await active()).toEqual({
          service,
          ceilingRevision: hostCeiling.revision,
          grant: { ...installedGrant, ...inProcess },
        });
        await localGrant()
          .set({ retired_forcing: JSON.stringify({ server: [reason] }) })
          .execute();
        expect(await active()).toBeUndefined();
        expect(await recheck()).toEqual(service);
        await localGrant()
          .set({
            retired_forcing: "{}",
            state: "partially_revoked",
            disabled_keys: JSON.stringify([server]),
          })
          .execute();
        expect(await active()).toBeUndefined();
      } finally {
        await localGrant()
          .set({
            keys: JSON.stringify(readKeys),
            realms: JSON.stringify({ device: [hostKey] }),
            state: "approved",
            retired_forcing: "{}",
            disabled_keys: "[]",
          })
          .execute();
      }
    }),
);

it("stops active reads on the other replica as soon as withdrawal begins", () =>
  withOrgScope(orgId, async () => {
    const { active } = await activeFixture();
    const id = randomUUID();
    try {
      await db
        .insertInto("device_withdrawals")
        .values({ org_id: orgId, id, scope: "org-provider", provider })
        .execute();
      expect(await active()).toBeUndefined();
    } finally {
      await db.deleteFrom("device_withdrawals").where("id", "=", id).execute();
    }
  }));
