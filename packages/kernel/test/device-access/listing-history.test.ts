import { randomUUID } from "node:crypto";
import { prepareRlsTestDb, startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  grantRowsKey,
  ListingHistoryReader,
  type ListingHistoryScope,
} from "../../src/device-access/listing-history.js";
import { ListingHistorySweepJob } from "../../src/device-access/listing-history-sweep.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { handlesFor } from "../helpers/identity.js";

/**
 * The listing change history (isolated device access routes design, "Change history in PG";
 * migration 0290): the triggers advance a key's seq on every watched change and never on a no-op,
 * the binding digest is a vector (never a sum), writes stay within the writer's org under enforced
 * RLS, and the sweep removes gone entities' rows only past an hour.
 */

let pgc: TestContainer;
/** The superuser pool: seeds and inspects past RLS. */
let admin: ReturnType<typeof createDb>;
/** The runtime login with RLS enforced, as the kernel runs. */
let scoped: ReturnType<typeof createDb>;
let reader: ListingHistoryReader;
let sweep: ListingHistorySweepJob;
const accountId = "listing-owner";

beforeAll(async () => {
  pgc = await startTestPostgres();
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pgc.url, rls: "enforce" }),
  );
  admin = createDb(pgc.url, 2);
  scoped = createDb(config.url, 3, undefined, { rls: "enforce" });
  const handles = handlesFor(scoped);
  reader = new ListingHistoryReader(handles.db);
  sweep = new ListingHistorySweepJob(
    handles.db,
    {} as LockService,
    createLogger("error", { write: () => {} }),
  );
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${accountId}, 'Owner'),
    ('listing-other', 'Other')`.execute(admin);
});

afterAll(async () => {
  await scoped?.destroy();
  await admin?.destroy();
  await pgc?.stop();
});

async function org(): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES (${id}, ${id}, 'Org')`.execute(admin);
  return id;
}

async function device(orgId: string, provider = "fake-dial-in"): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
    VALUES (${id}, ${orgId}, 'personal', ${accountId}, ${provider})`.execute(admin);
  return id;
}

async function conversation(
  orgId: string,
  deviceId: string | null,
  parent: string | null = null,
): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.conversations
      (id, org_id, account_id, kind, external, device_id, parent_conversation_id)
    VALUES (${id}, ${orgId}, ${accountId}, 'external', '{}', ${deviceId}, ${parent})`.execute(
    admin,
  );
  return id;
}

/** The key's seq, read past RLS; null when it has no row. */
async function seq(orgId: string, kind: string, key: string): Promise<string | null> {
  const { rows } = await sql<{ seq: string }>`SELECT seq::text AS seq
    FROM capybara.device_listing_changes WHERE org_id = ${orgId} AND kind = ${kind} AND key = ${key}`.execute(
    admin,
  );
  return rows[0]?.seq ?? null;
}

/** Runs a raw statement as the runtime login in `orgId`'s scope (enforced RLS). */
const inOrg = (orgId: string, statement: ReturnType<typeof sql>) =>
  withOrgScope(orgId, () => statement.execute(scoped));

describe("triggers", () => {
  it("advance a conversation on each watched column and its delete, never on a no-op", async () => {
    const o = await org();
    const d1 = await device(o);
    const d2 = await device(o);
    const parent = await conversation(o, d1);
    const c = await conversation(o, d1);
    expect(await seq(o, "conversation", c)).toBeNull();
    const steps: [ReturnType<typeof sql>, string | null][] = [
      [
        sql`UPDATE capybara.conversations SET device_policy='auto',device_id = ${d2} WHERE id = ${c}`,
        "1",
      ],
      [
        sql`UPDATE capybara.conversations SET device_policy='auto',device_id = ${d2} WHERE id = ${c}`,
        "1",
      ],
      [sql`UPDATE capybara.conversations SET title = 'renamed' WHERE id = ${c}`, "1"],
      [sql`UPDATE capybara.conversations SET account_id = 'listing-other' WHERE id = ${c}`, "2"],
      [
        sql`UPDATE capybara.conversations SET parent_conversation_id = ${parent} WHERE id = ${c}`,
        "3",
      ],
      [sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${c}`, "4"],
      [sql`DELETE FROM capybara.conversations WHERE id = ${c}`, "5"],
    ];
    for (const [statement, expected] of steps) {
      await inOrg(o, statement);
      expect(await seq(o, "conversation", c)).toBe(expected);
    }
  });

  it("advance a conversation when its root gains or loses an automation (#2271 F2)", async () => {
    const o = await org();
    const c = await conversation(o, await device(o));
    const agent = randomUUID();
    const automation = randomUUID();
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agent}, ${o}, ${accountId}, 'org', 1)`.execute(admin);
    await sql`INSERT INTO capybara.automations (id, org_id, account_id, agent_id, name, prompt, trigger, mode)
      VALUES (${automation}, ${o}, ${accountId}, ${agent}, 'Nightly', 'Run', '{}', 'new')`.execute(
      admin,
    );
    await inOrg(
      o,
      sql`UPDATE capybara.conversations SET automation_id = ${automation} WHERE id = ${c}`,
    );
    expect(await seq(o, "conversation", c)).toBe("1");
    await inOrg(o, sql`UPDATE capybara.conversations SET automation_id = NULL WHERE id = ${c}`);
    expect(await seq(o, "conversation", c)).toBe("2");
  });

  it("advance the grant epoch on every deployment config save of a provider (#2271 item 3)", async () => {
    const epoch = async () =>
      (
        await sql<{ epoch: string }>`SELECT epoch::text AS epoch
          FROM capybara.extension_grant_epoch`.execute(admin)
      ).rows[0]?.epoch;
    const plugin = `provider-${randomUUID()}`;
    const steps = [
      sql`INSERT INTO capybara.extension_deployment_configs (plugin, config) VALUES (${plugin}, '{"a":1}')`,
      // a save that rewrites the same config (a secret-only save) still advances
      sql`UPDATE capybara.extension_deployment_configs SET updated_at = now() WHERE plugin = ${plugin}`,
      sql`DELETE FROM capybara.extension_deployment_configs WHERE plugin = ${plugin}`,
    ];
    for (const statement of steps) {
      const before = BigInt((await epoch()) ?? "0");
      await asPlatform("Save a provider's deployment config in a test", () =>
        statement.execute(scoped),
      );
      expect(BigInt((await epoch()) ?? "0")).toBeGreaterThan(before);
    }
  });

  it("advance a device on its columns and on its instance row", async () => {
    const o = await org();
    const d = await device(o);
    const steps: [ReturnType<typeof sql>, string | null][] = [
      [sql`UPDATE capybara.devices SET owner_kind = 'personal' WHERE id = ${d}`, null],
      [sql`UPDATE capybara.devices SET name = 'renamed' WHERE id = ${d}`, null],
      [sql`UPDATE capybara.devices SET provider = 'other-provider' WHERE id = ${d}`, "1"],
      [sql`UPDATE capybara.devices SET owner_account_id = 'listing-other' WHERE id = ${d}`, "2"],
      [sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${d}`, "3"],
      [
        sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status)
          VALUES (${d}, ${o}, 'other-provider', 'none')`,
        "4",
      ],
      [sql`UPDATE capybara.device_instances SET status = 'running' WHERE device_id = ${d}`, "4"],
      [
        sql`UPDATE capybara.device_instances SET provider = 'other-provider' WHERE device_id = ${d}`,
        "4",
      ],
      [sql`UPDATE capybara.device_instances SET provider = 'third' WHERE device_id = ${d}`, "5"],
      [sql`DELETE FROM capybara.device_instances WHERE device_id = ${d}`, "6"],
      [sql`DELETE FROM capybara.devices WHERE id = ${d}`, "7"],
    ];
    for (const [statement, expected] of steps) {
      await inOrg(o, statement);
      expect(await seq(o, "device", d)).toBe(expected);
    }
  });

  it("advance a grant-rows key on every grant row write, and on the conversation's cascade", async () => {
    const o = await org();
    const d = await device(o);
    const root = await conversation(o, d);
    const key = grantRowsKey(root, d, "browser.browser");
    const id = randomUUID();
    await inOrg(
      o,
      sql`INSERT INTO capybara.device_loopback_grants
        (id, org_id, device_id, service_id, conversation_id, port, source, expires_at)
        VALUES (${id}, ${o}, ${d}, 'browser.browser', ${root}, 3000, 'owner-panel', now() + interval '1 day')`,
    );
    expect(await seq(o, "grant-rows", key)).toBe("1");
    await inOrg(o, sql`UPDATE capybara.device_loopback_grants SET port = port WHERE id = ${id}`);
    expect(await seq(o, "grant-rows", key)).toBe("1");
    await inOrg(
      o,
      sql`UPDATE capybara.device_loopback_grants SET revoked_at = now(), revoke_reason = 'revoked'
        WHERE id = ${id}`,
    );
    expect(await seq(o, "grant-rows", key)).toBe("2");
    await inOrg(o, sql`DELETE FROM capybara.conversations WHERE id = ${root}`);
    expect(await seq(o, "grant-rows", key)).toBe("3");
    expect(await seq(o, "conversation", root)).toBe("1");
  });

  it("advance a provider on the org's extension switch and config copy only", async () => {
    const o = await org();
    const p = "fake-dial-in";
    const steps: [ReturnType<typeof sql>, string | null][] = [
      [
        sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
          VALUES ('skill', ${p}, ${o}, true)`,
        null,
      ],
      [
        sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
          VALUES ('extension', ${p}, ${o}, true)`,
        "1",
      ],
      [
        sql`UPDATE capybara.component_org_switches SET enabled = true, updated_at = now()
          WHERE kind = 'extension' AND org_id = ${o}`,
        "1",
      ],
      [
        sql`UPDATE capybara.component_org_switches SET enabled = false
          WHERE kind = 'extension' AND org_id = ${o}`,
        "2",
      ],
      [
        sql`DELETE FROM capybara.component_org_switches WHERE kind = 'extension' AND org_id = ${o}`,
        "3",
      ],
      [
        sql`INSERT INTO capybara.extension_org_overrides (plugin, org_id, config)
          VALUES (${p}, ${o}, '{}')`,
        "4",
      ],
      [
        sql`UPDATE capybara.extension_org_overrides SET config = '{"a":1}' WHERE org_id = ${o}`,
        "5",
      ],
      [sql`DELETE FROM capybara.extension_org_overrides WHERE org_id = ${o}`, "6"],
    ];
    for (const [statement, expected] of steps) {
      await inOrg(o, statement);
      expect(await seq(o, "provider", p)).toBe(expected);
    }
  });

  it("advance under platform scope and never write another org's rows", async () => {
    const a = await org();
    const b = await org();
    const da = await device(a);
    const db_ = await device(b);
    const ca = await conversation(a, da);
    const cb = await conversation(b, db_);
    await inOrg(b, sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${cb}`);
    expect(await seq(b, "conversation", cb)).toBe("1");
    await inOrg(a, sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${ca}`);
    // an org-scoped write in org A: org B's rows are unchanged, and org A has no row of B's keys
    expect(await seq(b, "conversation", cb)).toBe("1");
    expect(await seq(a, "conversation", ca)).toBe("1");
    expect(await seq(a, "conversation", cb)).toBeNull();
    // org A's scope sees nothing of org B's row (and cannot touch the entity)
    const seen = await inOrg(
      a,
      sql`SELECT count(*)::int AS n FROM capybara.device_listing_changes WHERE org_id = ${b}`,
    );
    expect(seen.rows).toEqual([{ n: 0 }]);
    // a delete under platform scope (a sweep, a cascade) still advances
    await asPlatform("test: platform delete", () =>
      sql`DELETE FROM capybara.conversations WHERE id IN (${ca}, ${cb})`.execute(scoped),
    );
    expect(await seq(a, "conversation", ca)).toBe("2");
    expect(await seq(b, "conversation", cb)).toBe("2");
  });

  it("let an org deletion cascade over its conversations and devices", async () => {
    const o = await org();
    const d = await device(o);
    await conversation(o, d);
    await inOrg(o, sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${d}`);
    await sql`DELETE FROM capybara.orgs WHERE id = ${o}`.execute(admin);
    const { rows } = await sql<{ n: number }>`SELECT count(*)::int AS n
      FROM capybara.device_listing_changes WHERE org_id = ${o}`.execute(admin);
    expect(rows).toEqual([{ n: 0 }]);
  });
});

describe("reader", () => {
  async function tree() {
    const o = await org();
    const d = await device(o);
    const root = await conversation(o, d);
    const child = await conversation(o, null, root);
    const scope: ListingHistoryScope = {
      orgId: o,
      chain: [child, root],
      deviceId: d,
      provider: "fake-dial-in",
      rootConversationId: root,
      serviceId: "browser.browser",
    };
    return { o, d, root, child, scope };
  }

  const read = (scope: ListingHistoryScope, orgId = scope.orgId) =>
    withOrgScope(orgId, () => reader.read(scope));

  it("reads zeros for missing rows, and the grant epoch", async () => {
    const { scope } = await tree();
    const r = await read(scope);
    const { rows } = await sql<{ epoch: string }>`SELECT epoch::text AS epoch
      FROM capybara.extension_grant_epoch`.execute(admin);
    expect(r.rows).toBe("0");
    expect(r.permission).toBe(rows[0]?.epoch);
    expect(r.binding).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes the binding when a device is replaced and restored", async () => {
    const { o, root, scope } = await tree();
    const other = await device(o);
    const before = await read(scope);
    await inOrg(
      o,
      sql`UPDATE capybara.conversations SET device_policy='auto',device_id = ${other} WHERE id = ${root}`,
    );
    await inOrg(
      o,
      sql`UPDATE capybara.conversations SET device_policy='auto',device_id = ${scope.deviceId}
      WHERE id = ${root}`,
    );
    const after = await read(scope);
    expect(after.binding).not.toBe(before.binding);
  });

  it("compares the vector, not a sum, across a reparent", async () => {
    const o = await org();
    const d = await device(o);
    const root = await conversation(o, d);
    const p1 = await conversation(o, null, root);
    const p2 = await conversation(o, null, root);
    const c = await conversation(o, null, p1);
    // P1 at seq 3, P2 at seq 2 (P2.seq = P1.seq - 1)
    for (let i = 0; i < 3; i++)
      await inOrg(
        o,
        sql`UPDATE capybara.conversations SET deleted_at = ${i % 2 ? null : sql`now()`}
        WHERE id = ${p1}`,
      );
    for (let i = 0; i < 2; i++)
      await inOrg(
        o,
        sql`UPDATE capybara.conversations SET deleted_at = ${i % 2 ? null : sql`now()`}
        WHERE id = ${p2}`,
      );
    expect(await seq(o, "conversation", p1)).toBe("3");
    expect(await seq(o, "conversation", p2)).toBe("2");
    const base = { orgId: o, deviceId: d, provider: "fake-dial-in", rootConversationId: root };
    const service = { serviceId: "browser.browser" };
    const before = await read({ ...base, ...service, chain: [c, p1, root] });
    // the reparent advances C by one: the seq sum over the chain stays equal (3 + 0 = 2 + 1)
    await inOrg(
      o,
      sql`UPDATE capybara.conversations SET parent_conversation_id = ${p2}
      WHERE id = ${c}`,
    );
    expect(await seq(o, "conversation", c)).toBe("1");
    const after = await read({ ...base, ...service, chain: [c, p2, root] });
    expect(after.binding).not.toBe(before.binding);
  });

  it("reads the grant-rows key, and nothing of another org's rows", async () => {
    const { o, d, root, scope } = await tree();
    await inOrg(
      o,
      sql`INSERT INTO capybara.device_loopback_grants
        (id, org_id, device_id, service_id, conversation_id, port, source, expires_at)
        VALUES (${randomUUID()}, ${o}, ${d}, 'browser.browser', ${root}, 3000, 'owner-panel',
          now() + interval '1 day')`,
    );
    await inOrg(o, sql`UPDATE capybara.devices SET provider = 'fake-dial-in-2' WHERE id = ${d}`);
    const own = await read(scope);
    expect(own.rows).toBe("1");
    // the same keys read in another org's scope: RLS hides org A's rows, every seq reads 0
    const other = await org();
    const foreign = await read(scope, other);
    expect(foreign.rows).toBe("0");
    expect(foreign.binding).not.toBe(own.binding);
    const zero = await read({ ...scope, deviceId: d, orgId: other }, other);
    expect(foreign.binding).toBe(zero.binding);
  });

  it("refuses a chain that does not end at the root", async () => {
    const { scope } = await tree();
    await expect(read({ ...scope, chain: [scope.chain[0] as string] })).rejects.toThrow(/root/);
  });
});

describe("sweep", () => {
  it("removes gone entities' rows only past an hour and keeps live and provider rows", async () => {
    const o = await org();
    const live = await device(o);
    const gone = await device(o);
    const liveConv = await conversation(o, live);
    const goneConv = await conversation(o, gone);
    const recentGone = await conversation(o, live);
    const grantId = randomUUID();
    await inOrg(
      o,
      sql`INSERT INTO capybara.device_loopback_grants
        (id, org_id, device_id, service_id, conversation_id, port, source, expires_at)
        VALUES (${grantId}, ${o}, ${live}, 'browser.browser', ${liveConv}, 3000, 'owner-panel',
          now() + interval '1 day')`,
    );
    const goneGrant = grantRowsKey(goneConv, gone, "browser.browser");
    await inOrg(
      o,
      sql`INSERT INTO capybara.device_loopback_grants
        (id, org_id, device_id, service_id, conversation_id, port, source, expires_at)
        VALUES (${randomUUID()}, ${o}, ${gone}, 'browser.browser', ${goneConv}, 3000, 'owner-panel',
          now() + interval '1 day')`,
    );
    await inOrg(
      o,
      sql`UPDATE capybara.conversations SET deleted_at = now() WHERE id = ${liveConv}`,
    );
    await inOrg(o, sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${live}`);
    await inOrg(
      o,
      sql`DELETE FROM capybara.conversations WHERE id IN (${goneConv}, ${recentGone})`,
    );
    await inOrg(o, sql`DELETE FROM capybara.devices WHERE id = ${gone}`);
    await inOrg(
      o,
      sql`INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
        VALUES ('extension', 'fake-dial-in', ${o}, false)`,
    );
    const liveGrant = grantRowsKey(liveConv, live, "browser.browser");
    const keys: [string, string][] = [
      ["conversation", liveConv],
      ["conversation", goneConv],
      ["conversation", recentGone],
      ["device", live],
      ["device", gone],
      ["grant-rows", liveGrant],
      ["grant-rows", goneGrant],
      ["provider", "fake-dial-in"],
    ];
    for (const [kind, key] of keys)
      expect(await seq(o, kind, key), `${kind} ${key}`).not.toBeNull();
    // everything but the recently deleted conversation is two hours old
    await sql`UPDATE capybara.device_listing_changes SET changed_at = now() - interval '2 hours'
      WHERE org_id = ${o} AND key <> ${recentGone}`.execute(admin);
    await sweep.runOnce();
    const left = new Map<string, boolean>();
    for (const [kind, key] of keys) left.set(`${kind} ${key}`, (await seq(o, kind, key)) !== null);
    expect(Object.fromEntries(left)).toEqual({
      [`conversation ${liveConv}`]: true,
      [`conversation ${goneConv}`]: false,
      [`conversation ${recentGone}`]: true,
      [`device ${live}`]: true,
      [`device ${gone}`]: false,
      [`grant-rows ${liveGrant}`]: true,
      [`grant-rows ${goneGrant}`]: false,
      "provider fake-dial-in": true,
    });
  });
});
