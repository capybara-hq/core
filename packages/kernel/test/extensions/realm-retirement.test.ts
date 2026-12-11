import { createHash } from "node:crypto";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { HostIsolation } from "../../src/extensions/execution-realm.js";
import { HOST_NO_ISOLATION_KEY } from "../../src/extensions/execution-realm.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { HostReasonRetirement } from "../../src/extensions/realm-retirement.js";
import {
  type ExecutionRealm,
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { GRANT_REVOKED_TOPIC } from "../../src/extensions/revocation.js";
import { leaseStateOf, realmAfterRevocation } from "../../src/extensions/revocation-leases.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles, NO_OUTBOX } from "../helpers/database.js";

/**
 * Retiring `host.no-isolation` when the isolation supervisor becomes available (plan task 1.3b).
 * The retirement and its audit commit in one transaction that advances the grant epoch once; the
 * local fence and the hint follow the commit. Racing replicas end with one writer per grant
 * generation. With no other forcing key the server realm retires and the revision belongs in the
 * isolated tier (1.3e's lease path, enforced from 1.5a); another forcing key keeps the reviewed
 * exception. The lifecycle retires only on a positive readiness signal.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
let grants: ExtensionRevisionGrants;
let retirement: HostReasonRetirement;
const fenceRevocation = vi.fn(async (_plugin: string) => {});
const publish = vi.fn(async (_topic: string, _payload: unknown) => {});

const revision = (plugin: string): RevisionIdentity => ({
  plugin,
  version: "1.0.0",
  sha512: createHash("sha512").update(plugin).digest("hex"),
});

const ROUTE_KEY = "permissions.http.member:GET /probe";

const record = (
  rev: RevisionIdentity,
  realms: Partial<Record<ExecutionRealm, string[]>> = { server: [HOST_NO_ISOLATION_KEY] },
) =>
  grants.record({
    revision: rev,
    purposes: [
      { key: "permissions.kv", zh: "缓存结果", en: "Caches results" },
      ...(Object.keys(realms) as ExecutionRealm[]).map((realm) => ({
        key: fullAccessKey(realm),
        zh: "完全访问",
        en: "Full access",
      })),
      ...((realms.server ?? []).includes(ROUTE_KEY)
        ? [{ key: ROUTE_KEY, zh: "提供探测路由", en: "Serves a probe route" }]
        : []),
    ],
    realms,
    reviewHash: `review-${rev.plugin}`,
    approvalScope: { mode: "all" },
    source: "review",
    publisher: { evidence: "pin_only" },
    approvedBy: "admin",
  });

const epoch = async () =>
  BigInt(
    (
      await sql<{
        epoch: string;
      }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
    ).rows[0]?.epoch ?? "0",
  );

const audits = (plugin: string) =>
  kernelDb(raw)
    .selectFrom("audit_events")
    .select(["action", "actor_account_id", "detail"])
    .where("target", "=", plugin)
    .where("action", "=", "extension.full_access_retired")
    .execute();

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 6);
  const log = createLogger("error");
  const handles = databaseHandles(raw, log);
  grants = new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX);
  retirement = new HostReasonRetirement(
    handles.db,
    handles.txHost,
    grants,
    { fenceRevocation },
    { publish },
    log,
  );
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES ('admin', 'Admin')`.execute(
    raw,
  );
});

afterAll(async () => {
  await raw?.destroy();
  await pgc?.stop();
});

describe("HostReasonRetirement", () => {
  it("retires the host reason with its audit, bumps the epoch once, then fences and hints", async () => {
    const rev = revision("only-host");
    const granted = await record(rev);
    fenceRevocation.mockClear();
    publish.mockClear();
    const before = await epoch();
    const out = await retirement.retire(rev, granted.generation);
    expect((await epoch()) - before).toBe(1n);
    expect(out).toEqual({
      revision: rev,
      generation: granted.generation,
      realmRetired: true,
      remaining: [],
    });
    const after = await grants.live(rev);
    expect(after?.state).toBe("approved");
    expect(after?.retiredForcing).toEqual({ server: [HOST_NO_ISOLATION_KEY] });
    expect(after?.retiredKeys).toEqual([fullAccessKey("server")]);
    const [row] = await audits(rev.plugin);
    expect(row).toMatchObject({ action: "extension.full_access_retired", actor_account_id: null });
    expect(row?.detail).toMatchObject({
      forcingKey: HOST_NO_ISOLATION_KEY,
      realm: "server",
      realmRetired: true,
      generation: granted.generation,
    });
    expect(fenceRevocation).toHaveBeenCalledWith(rev.plugin);
    expect(publish).toHaveBeenCalledWith(GRANT_REVOKED_TOPIC, { plugin: rev.plugin });
  });

  it("hands the revision to the isolated tier through the lease path (1.3e)", async () => {
    const rev = revision("swap");
    const granted = await record(rev);
    await retirement.retire(rev, granted.generation);
    const surface = await grants.live(rev);
    expect(surface).toBeDefined();
    if (!surface) return;
    // the lease sees the lost server full access; the tier after it is isolated
    expect(leaseStateOf(surface).realmsRevoked).toEqual(["server"]);
    expect(realmAfterRevocation(surface, "server")).toBe("isolated");
  });

  it("keeps the reviewed exception when another forcing key still applies", async () => {
    const rev = revision("route");
    const granted = await record(rev, { server: [ROUTE_KEY, HOST_NO_ISOLATION_KEY] });
    const out = await retirement.retire(rev, granted.generation);
    expect(out).toMatchObject({ realmRetired: false, remaining: [ROUTE_KEY] });
    const after = await grants.live(rev);
    expect(after?.retiredKeys).toEqual([]);
    if (after) expect(leaseStateOf(after).realmsRevoked).toEqual([]);
  });

  it("has one writer per grant generation: racing replicas retire once", async () => {
    const rev = revision("race");
    const granted = await record(rev);
    const before = await epoch();
    const results = await Promise.all([
      retirement.retire(rev, granted.generation),
      retirement.retire(rev, granted.generation),
      retirement.retire(rev, granted.generation),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await epoch()) - before).toBe(1n);
    expect(await audits(rev.plugin)).toHaveLength(1);
    // again later: nothing to do, no write
    const again = await epoch();
    expect(await retirement.retire(rev, granted.generation)).toBeUndefined();
    expect(await epoch()).toBe(again);
  });

  it("is keyed by the grant generation: a stale or revoked generation is left alone", async () => {
    const rev = revision("stale");
    const granted = await record(rev);
    expect(await retirement.retire(rev, granted.generation + 1)).toBeUndefined();
    await grants.revoke(rev, "admin");
    expect(await retirement.retire(rev, granted.generation)).toBeUndefined();
    expect(await audits(rev.plugin)).toHaveLength(0);
  });

  it("retireAll retires every live grant still carrying the host reason, and only those", async () => {
    const a = revision("all-a");
    const b = revision("all-b");
    const browser = revision("all-browser");
    await record(a);
    await record(b, { server: [ROUTE_KEY, HOST_NO_ISOLATION_KEY] });
    await record(browser, { browser: ["permissions.client"] });
    const out = await retirement.retireAll();
    const names = out.map((r) => r.revision.plugin);
    expect(names).toEqual(expect.arrayContaining(["all-a", "all-b"]));
    expect(names).not.toContain("all-browser");
    // nothing left to retire: a second pass writes nothing
    const before = await epoch();
    expect(await retirement.retireAll()).toEqual([]);
    expect(await epoch()).toBe(before);
  });
});

describe("ExtensionLifecycle host-reason retirement", () => {
  const lifecycle = (probe: () => HostIsolation) => {
    const retireAll = vi.fn(async () => []);
    const probeIsolation = vi.fn(async () => probe());
    const subject = new ExtensionLifecycle(
      {
        converge: async () => {},
        probeIsolation,
        configurablePlugins: () => [],
        declared: () => new Map(),
      } as never,
      { publish: async () => {}, subscribe: async () => async () => {} },
      { heartbeat: async () => {}, prune: async () => {}, replicaId: "r1" } as never,
      { installedNames: async () => [] } as never,
      { get: () => ({ extensionHost: { reconcileIntervalSeconds: 60 } }) } as never,
      createLogger("error"),
      { invalidate: () => {} },
      { on: () => () => {} } as never,
      { retireAll },
    );
    return { subject, retireAll, probeIsolation };
  };

  it("retires only on a stable positive readiness signal, never on configuration alone", async () => {
    for (const probe of ["not_configured", "failing"] as const) {
      const { subject, retireAll, probeIsolation } = lifecycle(() => probe);
      await subject.start();
      await subject.reconcile("start");
      await subject.reconcile("periodic");
      await subject.reconcile("periodic");
      expect(probeIsolation).toHaveBeenCalledTimes(3);
      expect(retireAll).not.toHaveBeenCalled();
      await subject.stop();
    }
    // a failing probe inside the window starts it again
    const results: HostIsolation[] = [
      "available",
      "available",
      "failing",
      "available",
      "available",
    ];
    const flaky = lifecycle(() => results.shift() ?? "available");
    await flaky.subject.start();
    await flaky.subject.reconcile("start");
    for (let i = 0; i < 4; i++) await flaky.subject.reconcile("periodic");
    expect(flaky.retireAll).not.toHaveBeenCalled();
    await flaky.subject.reconcile("periodic");
    expect(flaky.retireAll).toHaveBeenCalledTimes(1);
    await flaky.subject.stop();

    const { subject, retireAll, probeIsolation } = lifecycle(() => "available");
    await subject.start();
    await subject.reconcile("start");
    // an ordinary change does not probe; periodic ones fill the window
    await subject.reconcile("changed:x");
    expect(probeIsolation).toHaveBeenCalledTimes(1);
    await subject.reconcile("periodic");
    expect(retireAll).not.toHaveBeenCalled();
    await subject.reconcile("periodic");
    expect(retireAll).toHaveBeenCalledTimes(1);
    await subject.stop();
  });
});
