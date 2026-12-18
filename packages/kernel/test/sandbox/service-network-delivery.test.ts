import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ServiceNetworkSnapshot } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { oweHostServicesStopOfExtension } from "../../src/device-access/host-service-stop.js";
import type { ExtensionRegistry } from "../../src/extensions/registry.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { narrowEntryOf } from "../../src/sandbox/device-call-authority.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import type { RunningInstance, SandboxService } from "../../src/sandbox/sandbox.service.js";
import { ServiceNetworkAuthority } from "../../src/sandbox/service-network-authority.js";
import { ServiceNetworkDelivery } from "../../src/sandbox/service-network-delivery.js";
import { NetworkLedger } from "../../src/sandbox/service-network-ledger.js";
import { ServiceNetworks } from "../../src/sandbox/service-networks.js";

vi.mock("../../src/sandbox/sandbox.service.js", () => ({ SandboxService: class {} }));

vi.mock("../../src/sandbox/permission-facts.js", () => ({ PermissionFacts: class {} }));
let pg: TestContainer, raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pg.url, 5);
  await sql`
 INSERT INTO capybara.orgs(id,slug,name) VALUES ('o','one','One');
 INSERT INTO capybara.accounts(id,display_name) VALUES ('a','Alice');
 INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('o','a','owner');
 INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES ('d','o','personal','a','device-local');
 INSERT INTO capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch,consent_revision,consent)
 VALUES ('o','d','a','hash','Test','linux','arm64',1,'{"epoch":"test","revision":1,"outsideSandbox":false,"hostServices":false}');
 INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version) VALUES ('agent','o','org','a',1);
 INSERT INTO capybara.conversations(id,org_id,account_id,agent_id,device_id,kind) SELECT id,'o','a','agent','d','chat' FROM unnest(ARRAY['one','two','other']) id;
 INSERT INTO capybara.runs(id,conversation_id,status,agent_version,trigger_account_id) SELECT id,id,'running',1,'a' FROM capybara.conversations;
 INSERT INTO capybara.approvals(id,org_id,conversation_id,run_id,call_id,tool_key,spec_hash,requested_for,expires_at,kind,status,scope,decided_by,decided_at,detail)
 SELECT r.id,'o',r.id,r.id,'call','browser_navigate','spec','a',now()+interval '1 hour','network','approved','once','a',now(),
 jsonb_build_object('class','private','sessionConfirmed',true,'deviceId','d','machineId',m.id,'epoch','test','grantedHosts',ARRAY['10.0.0.1:443'])
 FROM capybara.runs r CROSS JOIN capybara.device_machines m WHERE r.id <> 'other';
 INSERT INTO capybara.component_org_switches(kind,component_id,org_id,enabled) VALUES ('extension','browser','o',true);
 INSERT INTO capybara.extension_revision_grants(plugin,version,sha512,generation,keys,purposes,purposes_digest,review_hash,approval_scope,source,authority,publisher_evidence)
 VALUES ('browser','1',repeat('a',128),1,'["permissions.deviceaccess:browser"]','[]',repeat('a',64),'review','all','operator_config','operator','none');
 `.execute(raw);
});
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});

it("binds the authenticated owner to live approvals, retries a lost receipt and retires a stopped conversation", () =>
  withOrgScope("o", async () => {
    const tx = new TransactionHost(raw, createLogger("error"));
    const db = new KernelDb(raw, tx);
    const outbox = new OutboxService(tx, db, async () => {});
    const networks = new ServiceNetworks(db, tx, outbox);
    const store = new NetworkLedger(db, tx, outbox);
    const revision = { version: "1", sha512: "a".repeat(128) };
    const signal = new AbortController().signal;
    const registry = {
      current: () => ({
        revisionKey: `rev:browser@1#${revision.sha512}`,
        sha256: null,
        signal,
        permissions: {
          permissions: { deviceAccess: { services: ["browser"], loopbackPorts: true } },
        },
      }),
    } as unknown as ExtensionRegistry;
    const authority = new ServiceNetworkAuthority(
      db,
      tx,
      new PermissionAuthorityLock(db, tx, new XactLock(db, tx)),
      {
        deviceSandboxFacts: async () => ({ box: { loopbackPorts: true, outsideSandbox: true } }),
      } as unknown as import("../../src/sandbox/permission-facts.js").PermissionFacts,
      registry,
      createLogger("error"),
    );
    const sent: ServiceNetworkSnapshot[] = [];
    let lose = true;
    const status = {
      name: "browser.browser",
      state: "running" as const,
      filesDigest: "files",
      stateDir: "/",
      startedAt: null,
    };
    const provider = {
      declarations: {
        owner: true,
        privateHosts: true,
        outsideSandbox: false,
        hostServices: false,
        egressAllowlist: false,
      },
      serviceStatus: async () => status,
      syncServiceNetwork: async (
        _h: unknown,
        snapshot: ServiceNetworkSnapshot,
        _active: AbortSignal,
      ) => {
        expect(tx.current()).toBeUndefined();
        sent.push(snapshot);
        if (lose) throw Error("lost");
        const { epoch, service, revision } = snapshot;
        return { epoch, service, revision };
      },
    };
    const sandbox = {
      currentInstance: async () => ({ createdAt: new Date() }),
      ifRunning: async (
        _d: string,
        instance: RunningInstance,
        run: (p: typeof provider, h: { id: string }, s: AbortSignal) => Promise<void>,
        workerSignal: AbortSignal,
      ) => {
        entries.push(narrowEntryOf(instance.authority)?.entry ?? "worker");
        return run(provider, { id: "h" }, workerSignal);
      },
    } as unknown as SandboxService;
    /** The narrow entry (or the worker) each delivery handed its lease call. */
    const entries: string[] = [];
    let barrier: Promise<void> | undefined;
    let queued: (key: string) => void = () => {};
    const locks = {
      run: async (_k: string, _o: unknown, run: (held: { lost: AbortSignal }) => Promise<void>) => {
        queued(_k);
        await barrier;
        return run({ lost: signal });
      },
    } as unknown as LockService;
    const delivery = new ServiceNetworkDelivery(tx, store, authority, sandbox, locks, db);
    const target = { orgId: "o", deviceId: "d" };
    const call = {
      ...target,
      accountId: "a",
      attended: true,
      trusted: () => true,
      activity: true,
      conversationId: "one",
      caller: { extension: "browser", services: ["browser"], loopbackPorts: false, revision },
    };
    const ensure = (conversationId: string) =>
      delivery.ensured({ ...call, conversationId }, status, "files", provider, { id: "h" }, signal);
    const job = async () => ({
      ...target,
      generation: (await tx.run(() => store.locked(target)))?.generation ?? "",
    });
    provider.declarations.privateHosts = false;
    await expect(ensure("one")).rejects.toThrow();
    expect(await tx.run(() => store.locked(target))).toBeUndefined();
    provider.declarations.privateHosts = true;
    await expect(ensure("one")).rejects.toThrow("lost");
    await expect(tx.run(() => delivery.route(call))).rejects.toThrow();
    lose = false;
    // Abort the real prepare transaction at the authority read. Only retry bookkeeping
    // may change. The next delivery must read authority again and publish the same scope.
    const pendingRow = await tx.run(() => store.locked(target));
    if (!pendingRow) throw new Error("expected a pending network replacement");
    const read = vi.spyOn(authority, "provenance").mockImplementationOnce(async () => {
      await sql`DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`.execute(
        db.db,
      );
      throw new Error("expected PostgreSQL to abort");
    });
    try {
      await expect(delivery.deliver(await job())).rejects.toMatchObject({ code: "40P01" });
    } finally {
      read.mockRestore();
    }
    expect(sent).toHaveLength(1);
    expect(await tx.run(() => store.locked(target))).toMatchObject({
      generation: expect.not.stringContaining(pendingRow.generation),
      attempts: pendingRow.attempts + 1,
      pending: true,
      provenance: pendingRow.provenance,
      scopes: pendingRow.scopes,
      confirmed: pendingRow.confirmed,
      revision: pendingRow.revision,
    });
    const retry = await job();
    // Model slow admission and a slow device without real sleeps or changing PG timers.
    const timers: { deadline: number; controller: AbortController }[] = [];
    let elapsed = 0;
    const elapse = (ms: number) => {
      elapsed += ms;
      for (const timer of timers) if (timer.deadline <= elapsed) timer.controller.abort();
    };
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      timers.push({ deadline: elapsed + ms, controller });
      return controller.signal;
    });
    const statusRead = vi.spyOn(provider, "serviceStatus").mockImplementationOnce(async () => {
      elapse(8000);
      return status;
    });
    const sync = provider.syncServiceNetwork;
    const control = vi
      .spyOn(provider, "syncServiceNetwork")
      .mockImplementationOnce(async (h, snapshot, active) => {
        // Transport, sealed runtime, readiness and publish can exceed the old 12 s job budget.
        elapse(27000);
        active.throwIfAborted();
        return sync(h, snapshot, active);
      });
    try {
      await delivery.deliver(retry);
    } finally {
      timeout.mockRestore();
      statusRead.mockRestore();
      control.mockRestore();
    }
    await delivery.deliver(retry);
    expect(sent.map((s) => s.revision)).toEqual([1, 2]);
    expect(sent[1]?.scopes).toEqual(sent[0]?.scopes);
    // A renewal is the narrow network delivery entry, never the worker.
    expect(entries.at(-1)).toBe("networkDelivery");
    // An owner disabled meanwhile drops the renewal: nothing is sent as the worker instead.
    await sql`UPDATE capybara.accounts SET status = 'disabled' WHERE id = 'a'`.execute(raw);
    try {
      const before = entries.length;
      await delivery.deliver(await job());
      expect(entries).toHaveLength(before);
      expect(sent).toHaveLength(2);
    } finally {
      await sql`UPDATE capybara.accounts SET status = 'active' WHERE id = 'a'`.execute(raw);
    }
    const machine = await db
      .selectFrom("device_machines")
      .select("id")
      .where("org_id", "=", "o")
      .executeTakeFirstOrThrow();
    const who = { ...target, accountId: "a", machineId: machine.id };
    const scope = sent[0]?.scopes[0];
    const clockNow = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const access = {
      type: "service.network.access" as const,
      epoch: "test",
      service: "browser.browser",
      revision: 1,
      scopeId: scope?.scopeId ?? "",
      hostIndex: 0,
      operationId: randomUUID(),
    };
    expect(await networks.access({ ...who, accountId: "other" }, access)).toBe(false);
    expect(await networks.access({ ...who, machineId: randomUUID() }, access)).toBe(false);
    for (const change of [
      { scopeId: randomUUID() },
      { hostIndex: 1 },
      { epoch: "old" },
      { revision: 99 },
      { url: "private" },
    ])
      expect(await networks.access(who, { ...access, ...change })).toBe(false);
    expect(await Promise.all([networks.access(who, access), networks.access(who, access)])).toEqual(
      [true, true],
    );
    expect(await networks.access(who, { ...access, revision: 2 })).toBe(false);
    expect(await networks.access(who, { ...access, operationId: randomUUID() })).toBe(true);
    const minute = await db
      .selectFrom("device_service_access_minutes")
      .select("minute")
      .where("org_id", "=", "o")
      .executeTakeFirstOrThrow();
    const at = Number(minute.minute);
    clockNow.mockReturnValue(at + 61_000);
    try {
      await Promise.all([
        networks.flushAccessMinute({ ...target, minute: at }),
        networks.flushAccessMinute({ ...target, minute: at }),
      ]);
      clockNow.mockReturnValue(at + 26 * 3600_000);
      expect(await networks.access(who, access)).toBe(false);
      await networks.pruneHistory(target);
      expect(
        await db
          .selectFrom("device_service_network_history")
          .select("epoch")
          .where("org_id", "=", "o")
          .execute(),
      ).toEqual([]);
    } finally {
      clockNow.mockRestore();
    }
    const audits = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("org_id", "=", "o")
      .where("action", "=", "device.private_host_accessed")
      .execute();
    expect(audits).toEqual([
      {
        detail: {
          host: "10.0.0.1:443",
          conversationId: "one",
          scopeId: access.scopeId,
          minute: at,
          count: 2,
        },
      },
    ]);
    const route = await tx.run(() => delivery.route(call));
    expect(route?.conversationId).toBe("one");
    await expect(tx.run(() => delivery.route({ ...call, accountId: "other" }))).rejects.toThrow();
    expect(await tx.run(() => delivery.route({ ...call, attended: false }))).toEqual(route);
    await expect(
      tx.run(() => delivery.route({ ...call, attended: false, trusted: () => false })),
    ).rejects.toThrow();
    const viewer = {
      ...target,
      accountId: "a",
      conversationId: "one",
      attended: true as const,
      viewerScopeId: route?.scopeId ?? "",
    };
    const usage = async () => (await tx.run(() => store.locked(target)))?.scopes[0]?.lastUsedAt;
    const before = await usage();
    const simulated = vi.spyOn(Date, "now").mockReturnValue((before ?? 0) + 1000);
    try {
      await tx.run(() => delivery.route(viewer));
      await tx.run(() => delivery.route({ ...call, activity: false }));
      await expect(
        tx.run(() => delivery.route({ ...viewer, activity: true, viewerScopeId: randomUUID() })),
      ).rejects.toThrow();
      expect(await usage()).toBe(before);
      await tx.run(() => delivery.route({ ...viewer, activity: true }));
      expect(await usage()).toBe((before ?? 0) + 1000);
    } finally {
      simulated.mockRestore();
    }
    const sentBefore = sent.length;
    await delivery.ensured(
      { ...call, attended: false, conversationId: "two" },
      status,
      "files",
      provider,
      { id: "h" },
      signal,
    );
    expect(sent).toHaveLength(sentBefore);
    await expect(
      tx.run(() => delivery.route({ ...call, caller: { ...call.caller, extension: "other" } })),
    ).rejects.toThrow();
    expect(
      await tx.run(() => delivery.route({ ...call, conversationId: "other" })),
    ).toBeUndefined();
    await expect(
      tx.run(() => delivery.route({ ...call, caller: { ...call.caller, superseded: () => true } })),
    ).rejects.toThrow();
    await expect(
      tx.run(() =>
        delivery.route({ ...call, caller: { ...call.caller, hostServices: ["browser"] } }),
      ),
    ).rejects.toThrow();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const syncing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const paused = vi
      .spyOn(provider, "syncServiceNetwork")
      .mockImplementationOnce(async (h, state, s) => {
        started();
        await gate;
        return sync(h, state, s);
      });
    const waiting = new Promise<string>((resolve) => {
      queued = resolve;
    });
    const adding = ensure("two");
    barrier = adding;
    await Promise.race([syncing, adding]);
    const concurrent = delivery.deliver(await job());
    try {
      expect(await Promise.race([waiting, concurrent])).toBe("service-rules-d-browser.browser");
      expect(
        await tx.run(() =>
          delivery.route({ ...target, accountId: "a", conversationId: "one", attended: true }),
        ),
      ).toEqual(route);
      expect(
        await tx.run(() => delivery.route({ ...call, conversationId: "other" })),
      ).toBeUndefined();
      await expect(
        tx.run(() => delivery.route({ ...call, conversationId: "two" })),
      ).rejects.toThrow();
    } finally {
      release();
      paused.mockRestore();
      await Promise.all([adding, concurrent]);
      barrier = undefined;
    }
    expect(sent).toHaveLength(sentBefore + 1);
    expect(sent.at(-1)?.scopes.map((s) => s.conversationId)).toEqual(["one", "two"]);
    const ids = () => sent.at(-1)?.scopes.map((s) => s.scopeId);
    expect(sent.at(-1)?.scopes[0]?.idleExpiresAt).toBe((before ?? 0) + 1000 + 1800000);
    const original = ids();
    const ports = () => sent.at(-1)?.scopes.map((s) => s.loopbackPorts?.map((p) => p.port));
    await sql`
      INSERT INTO capybara.device_loopback_grants(id,org_id,device_id,service_id,conversation_id,port,source,expires_at)
      VALUES ('g','o','d','browser.browser','one',3999,'owner-panel',now()+interval '1 hour'),
      ('h','o','d','browser.browser','one',4000,'owner-panel',now()+interval '2 hours'),
      ('expired','o','d','browser.browser','two',4010,'owner-panel',now()-interval '1 second'),
      ('other','o','d','other.browser','two',4001,'owner-panel',now()+interval '1 hour');
      UPDATE capybara.extension_revision_grants SET keys='["permissions.deviceaccess:browser","permissions.deviceaccess.loopbackports"]' WHERE plugin='browser';
    `.execute(raw);
    await delivery.deliver(await job());
    expect(ports()).toEqual([undefined, undefined]);
    await sql`
      UPDATE capybara.device_machines SET consent=jsonb_set(consent,'{outsideSandbox}','true') WHERE device_id='d';
      INSERT INTO capybara.device_owner_consents(id,org_id,device_id,account_id,machine_id,epoch,kind,decision)
      SELECT 'consent','o','d','a',id,'test','outsideSandbox','{}' FROM capybara.device_machines WHERE device_id='d';
    `.execute(raw);
    await delivery.deliver(await job());
    expect(ports()).toEqual([[3999, 4000], undefined]);
    const expiries = sent.at(-1)?.scopes[0]?.loopbackPorts?.map((p) => p.expiresAt) ?? [];
    expect(expiries[1]).toBeGreaterThan(expiries[0] ?? 0);
    expect(ids()).toEqual(original);
    const generation = await job();
    await tx.run(async () => {
      const ended = await db
        .updateTable("device_loopback_grants")
        .set({ revoked_at: new Date(), revoke_reason: "revoked" })
        .where("org_id", "=", "o")
        .where("id", "=", "g")
        .returningAll()
        .execute();
      const { endedGrants } = await import("../../src/sandbox/loopback-grant-records.js");
      await endedGrants(db.db, outbox, ended, "revoked", "a");
    });
    expect(await job()).not.toEqual(generation);
    await delivery.deliver(await job());
    expect(ports()).toEqual([[4000], undefined]);
    expect(ids()).toEqual(original);
    await sql`UPDATE capybara.extension_revision_grants SET keys='["permissions.deviceaccess:browser"]' WHERE plugin='browser'`.execute(
      raw,
    );
    await delivery.deliver(await job());
    expect(ports()).toEqual([undefined, undefined]);
    expect(ids()).toEqual(original);
    // A deferred trigger fails at COMMIT, after the history writer returned.
    const beforeRollback = sent.length;
    await sql`
      CREATE FUNCTION capybara.fail_history_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'history commit failed'; END $$;
      CREATE CONSTRAINT TRIGGER fail_history_commit AFTER INSERT OR UPDATE ON capybara.device_service_network_history
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION capybara.fail_history_commit();
    `.execute(raw);
    try {
      await expect(delivery.deliver(await job())).rejects.toThrow("history commit failed");
      expect(sent).toHaveLength(beforeRollback);
    } finally {
      await sql`DROP TRIGGER fail_history_commit ON capybara.device_service_network_history`.execute(
        raw,
      );
    }
    await delivery.deliver(await job());
    expect(sent).toHaveLength(beforeRollback + 1);
    const slowJob = await job();
    const start = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(start);
    const slow = vi.spyOn(provider, "serviceStatus").mockImplementationOnce(async () => {
      clock.mockReturnValue(start + 11_000);
      return status;
    });
    const beforeSlow = sent.length;
    try {
      await expect(delivery.deliver(slowJob)).rejects.toThrow("Browser network authority changed");
    } finally {
      slow.mockRestore();
      clock.mockRestore();
    }
    expect(sent).toHaveLength(beforeSlow);
    await delivery.deliver(await job());
    expect(await tx.run(() => delivery.route(call))).toEqual(route);
    const atBoundary = Date.now();
    const freeze = vi.spyOn(Date, "now").mockReturnValue(atBoundary);
    try {
      const current = await tx.run(() => store.locked(target));
      if (!current) throw Error("missing published scopes");
      const cutoff = atBoundary + 2000;
      await db
        .updateTable("device_service_networks")
        .set({
          confirmed: JSON.stringify(
            current.confirmed.map((c) =>
              c.conversationId === "one" ? { ...c, idleExpiresAt: cutoff } : c,
            ),
          ),
          scopes: JSON.stringify(
            current.scopes.map((c) =>
              c.conversationId === "one"
                ? { ...c, idleExpiresAt: cutoff, lastUsedAt: cutoff - 1800000 }
                : c,
            ),
          ),
        })
        .where("org_id", "=", "o")
        .where("device_id", "=", "d")
        .execute();
      await tx.run(() => delivery.route({ ...viewer, activity: true }));
      const urgent = await job();
      expect(urgent.generation).not.toBe(current.generation);
      await tx.run(() => delivery.route(call));
      expect(await job()).toEqual(urgent);
      const immediate = await db
        .selectFrom("outbox")
        .select("run_at")
        .where("org_id", "=", "o")
        .where("job_id", "=", `service-network-${urgent.generation}`)
        .executeTakeFirstOrThrow();
      expect(immediate.run_at === null || immediate.run_at.getTime() <= cutoff).toBe(true);
      const delayed = vi
        .spyOn(provider, "syncServiceNetwork")
        .mockImplementationOnce(async (h, state, active) => {
          expect(state.scopes[0]?.idleExpiresAt).toBe(atBoundary + 1800000);
          const receipt = await sync(h, state, active);
          freeze.mockReturnValue(cutoff);
          return receipt;
        });
      try {
        await expect(delivery.deliver(urgent)).rejects.toThrow("Browser network authority changed");
      } finally {
        delayed.mockRestore();
      }
      await expect(tx.run(() => delivery.route(call))).rejects.toThrow();
      await delivery.deliver(await job());
      expect(sent.at(-1)?.scopes.map((s) => s.conversationId)).toEqual(["two"]);
      await ensure("one");
      expect(sent.at(-1)?.scopes[0]?.scopeId).not.toEqual(route?.scopeId);
    } finally {
      freeze.mockRestore();
    }
    await tx.run(async () => {
      await db.updateTable("runs").set({ status: "completed" }).where("id", "=", "one").execute();
      await networks.invalidate("o", "d", "one");
    });
    await delivery.deliver(await job());
    expect(sent.at(-1)?.scopes.map((s) => s.conversationId)).toEqual(["two"]);
    // Remembering the destination in a completed run permits a new conversation's
    // first navigation without another approval. Each viewer still has its own route.
    await sql`
      INSERT INTO capybara.device_private_hosts(id, org_id, device_id, host, approval_id, granted_by)
      VALUES ('remembered','o','d','10.0.0.1:443','one','a');
      UPDATE capybara.approvals SET scope='always',
        detail=detail || '{"rememberedHostId":"remembered"}'::jsonb WHERE id='one';
    `.execute(raw);
    await ensure("one");
    await ensure("other");
    const first = await tx.run(() => delivery.route(call));
    const other = { ...call, conversationId: "other" };
    const second = await tx.run(() => delivery.route(other));
    expect(first?.scopeId).toBeTruthy();
    expect(second).toMatchObject({ conversationId: "other", scopeId: expect.any(String) });
    expect(second?.scopeId).not.toBe(first?.scopeId);
    expect(sent.at(-1)?.scopes.find((s) => s.scopeId === second?.scopeId)?.hosts).toEqual([
      "10.0.0.1:443",
    ]);
    await expect(
      tx.run(() =>
        delivery.route({ ...viewer, conversationId: "other", viewerScopeId: first?.scopeId ?? "" }),
      ),
    ).rejects.toThrow();
    await sql`UPDATE capybara.device_private_hosts SET revoked_at=now() WHERE id='remembered'`.execute(
      raw,
    );
    await delivery.deliver(await job());
    expect(sent.at(-1)?.scopes.map((s) => s.conversationId)).toEqual(["two"]);
    expect(await tx.run(() => delivery.route(other))).toBeUndefined();
    await tx.run(async () => {
      await db
        .updateTable("device_machines")
        .set({
          consent: JSON.stringify({
            epoch: "other",
            revision: 1,
            outsideSandbox: false,
            hostServices: false,
          }),
        })
        .where("org_id", "=", "o")
        .where("device_id", "=", "d")
        .execute();
      await networks.invalidate("o", "d");
    });
    const count = sent.length;
    await expect(delivery.deliver(await job())).rejects.toThrow();
    expect(sent).toHaveLength(count);
    await db
      .updateTable("device_machines")
      .set({
        consent: JSON.stringify({
          epoch: "test",
          revision: 1,
          outsideSandbox: false,
          hostServices: false,
        }),
      })
      .where("org_id", "=", "o")
      .where("device_id", "=", "d")
      .execute();
    await db
      .updateTable("extension_revision_grants")
      .set({ state: "revoked" })
      .where("plugin", "=", "browser")
      .execute();
    await delivery.deliver(await job());
    expect(sent.at(-1)?.scopes).toEqual([]);
    await sql`
     UPDATE capybara.extension_revision_grants SET state='approved',source='review',authority='super_admin',approval_scope='named' WHERE plugin='browser';
     INSERT INTO capybara.extension_packages(sha256,sha512,name,package_name,version,size,section,blob_store,source,source_ref)
     VALUES(repeat('b',64),repeat('a',128),'browser','@fixture/browser','1',1,'{}','pg','file','fixture');
     INSERT INTO capybara.extension_installs(name,sha256,version,source,desired_state,approved_version,approved_sha512,approved_generation)
     VALUES('browser',repeat('b',64),'1','file','enabled','1',repeat('a',128),1);
    `.execute(raw);
    const pkg = () => tx.run(() => authority.provenance("o"));
    const sha = "b".repeat(64);
    const live = registry.current("browser");
    vi.spyOn(registry, "current").mockReturnValue({
      ...live,
      sha256: sha,
      revisionKey: sha,
    } as NonNullable<typeof live>);
    expect(await pkg()).toBeUndefined();
    await sql`INSERT INTO capybara.extension_revision_grant_orgs(plugin,version,sha512,generation,org_id)
     VALUES('browser','1',repeat('a',128),1,'o')`.execute(raw);
    expect(await pkg()).toBeTruthy();
    // Upgrade twice. Only the installed generation is named by the install.
    await sql`
      INSERT INTO capybara.extension_revision_grants(plugin,version,sha512,generation,keys,purposes,purposes_digest,review_hash,approval_scope,source,authority,publisher_evidence)
      SELECT plugin,v,sha512,1,keys,purposes,purposes_digest,review_hash,'all',source,authority,publisher_evidence
      FROM capybara.extension_revision_grants CROSS JOIN (VALUES ('middle'),('root')) AS versions(v)
      WHERE plugin='browser' AND version='1';
      UPDATE capybara.extension_revision_grants SET source='continuity', continued_version='middle',
        continued_sha512=sha512, continued_generation=1 WHERE plugin='browser' AND version='1';
    `.execute(raw);
    expect(await pkg()).toBeTruthy();
    await sql`UPDATE capybara.extension_revision_grants SET source='continuity', continued_version='root',
        continued_sha512=sha512, continued_generation=1 WHERE plugin='browser' AND version='middle'`.execute(
      raw,
    );
    expect(await pkg()).toBeTruthy();
    // Interleave a grant writer after enrollment but before the ancestor share locks.
    await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service)
      VALUES ('o','d','browser','other')`.execute(raw);
    await tx.run(async () => {
      expect(await authority.enrollment(target)).toBeTruthy();
      await store.locked(target);
      await tx.run(
        async () => {
          await sql`SET LOCAL lock_timeout = '1s'`.execute(db.db);
          await db
            .selectFrom("extension_revision_grants")
            .select("generation")
            .where("plugin", "=", "browser")
            .where("version", "=", "root")
            .forNoKeyUpdate()
            .executeTakeFirstOrThrow();
          await oweHostServicesStopOfExtension(db.db, outbox, "o", "browser", "grant revoked", [
            "other",
          ]);
          const host = await db
            .selectFrom("device_host_services")
            .select("stop_owed_at")
            .where("org_id", "=", "o")
            .where("device_id", "=", "d")
            .where("service", "=", "other")
            .executeTakeFirstOrThrow();
          expect(host.stop_owed_at).not.toBeNull();
        },
        { propagation: "requires_new" },
      );
      expect(await authority.provenance("o")).toBeTruthy();
    });
    await tx.run(async () => {
      expect(await authority.provenance("o")).toBeTruthy();
      for (const version of ["root", "middle"]) {
        await expect(
          sql`SELECT generation FROM capybara.extension_revision_grants
          WHERE plugin='browser' AND version=${version} FOR UPDATE NOWAIT`.execute(raw),
        ).rejects.toMatchObject({ code: "55P03" });
      }
    });
    for (const version of ["root", "middle"]) {
      await db
        .updateTable("extension_revision_grants")
        .set({ state: "revoked" })
        .where("plugin", "=", "browser")
        .where("version", "=", version)
        .execute();
      expect(await pkg()).toBeUndefined();
      await db
        .updateTable("extension_revision_grants")
        .set({ state: "approved" })
        .where("plugin", "=", "browser")
        .where("version", "=", version)
        .execute();
    }
    expect(await pkg()).toBeTruthy();
    await sql`UPDATE capybara.component_org_switches SET enabled=false WHERE component_id='browser' AND org_id='o'`.execute(
      raw,
    );
    expect(await pkg()).toBeUndefined();
    await sql`
     UPDATE capybara.component_org_switches SET enabled=true WHERE component_id='browser' AND org_id='o';
     INSERT INTO capybara.catalog_items(id,name,publisher,description,latest_version,scope,owner_org_id)
      VALUES(gen_random_uuid(),'owned','Fixture','','1.0.0','named','o');
     INSERT INTO capybara.extension_catalog_sources(plugin,item_id) SELECT 'browser',id FROM capybara.catalog_items WHERE name='owned';
    `.execute(raw);
    expect(await pkg()).toBeUndefined();
  }));
