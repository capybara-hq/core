import { describe, expect, it } from "vitest";
import { networkJob } from "../../src/sandbox/service-networks.js";

describe("Browser network delivery", () => {
  it("has one deterministic job per fenced service replacement", () => {
    const data = {
      orgId: "org",
      deviceId: "a:b",
      generation: "c9cf9ad4-66c3-4086-bcfb-e91226a71578",
    };
    const job = networkJob(data);
    expect(job.jobId).not.toContain(":");
    expect(job).toEqual(networkJob(data));
    expect(job.jobId).not.toBe(networkJob({ ...data, generation: "new" }).jobId);
    expect(job.data).toEqual(data);
  });
});

import {
  type BrowserGrant,
  boundedInputs,
  buildReplacement,
  exactRoute,
  MAX_BROWSER_HOPS,
  reviewedBrowser,
} from "../../src/sandbox/service-network-snapshot.js";

const binding = { epoch: "test", machineId: "machine", provenance: "approved" };
const alice = { conversationId: "one", decisions: [{ id: "decision", host: "10.0.0.1:443" }] };
const bob = { conversationId: "two", decisions: [{ id: "second", host: "office.internal:80" }] };
const now = 100000;
describe("full service replacement", () => {
  it("rejects excess new authority and retires oversized scopes without blocking others", () => {
    const many = {
      ...alice,
      decisions: Array.from({ length: 65 }, (_, i) => ({
        id: String(i),
        host: `host${i}:80`,
      })),
    };
    expect(() => boundedInputs([many, bob], "one")).toThrow("Revoke unused");
    expect(boundedInputs([many, bob])).toEqual([bob]);
    expect(() =>
      boundedInputs(
        Array.from({ length: 65 }, (_, i) => ({ ...alice, conversationId: String(i) })),
        "64",
      ),
    ).toThrow("Close one");
  });
  it("never reuses an idle scope after thirty minutes", () => {
    const a = buildReplacement(binding, [alice], now);
    for (const scope of a.scopes) scope.lastUsedAt = now - 30 * 60_000;
    const b = buildReplacement(binding, [alice], now + 1, a);
    expect(b.scopes).toEqual([]);
    const fresh = buildReplacement(binding, [alice], now + 1, a, "one");
    expect(fresh.scopes[0]?.scopeId).not.toEqual(a.scopes[0]?.scopeId);
  });
  it("carries the original idle clock across a narrowed host set and drops it at cutoff", () => {
    const first = buildReplacement(
      binding,
      [{ ...alice, decisions: [...alice.decisions, ...bob.decisions] }],
      now,
    );
    const cutoff = now + 30 * 60_000;
    first.snapshot = { ...first.snapshot, expiresAt: cutoff + 5000 };
    const narrowed = buildReplacement(binding, [alice], cutoff - 1000, first);
    expect(narrowed.scopes[0]?.scopeId).not.toBe(first.scopes[0]?.scopeId);
    expect(narrowed.scopes[0]).toMatchObject({ lastUsedAt: now, idleExpiresAt: cutoff });
    expect(buildReplacement(binding, [alice], cutoff, narrowed).scopes).toEqual([]);
  });
  it("renews simultaneous conversations without sharing or changing their scope IDs", () => {
    const a = buildReplacement(binding, [alice, bob], now);
    const b = buildReplacement(binding, [bob, alice], now + 20000, a);
    expect(b.scopes).toEqual(a.scopes);
    expect(b.snapshot.revision).toBe(2);
    expect(b.snapshot.expiresAt - now - 20000).toBeLessThan(60000);
    expect(b.snapshot.scopes).toHaveLength(2);
    expect(b.snapshot.scopes[0]).not.toHaveProperty("authority");
    expect(b.scopes[0]?.scopeId).not.toBe(b.scopes[1]?.scopeId);
  });
  it("retires removed scopes, rotates on an approval replacement and never trusts request contents", () => {
    const a = buildReplacement(binding, [alice, bob], now);
    const changed = { ...alice, decisions: [{ host: "10.0.0.1:443", id: "replacement" }] };
    const b = buildReplacement(binding, [changed], now + 1, a);
    expect(b.scopes).toHaveLength(1);
    expect(b.scopes[0]?.scopeId).not.toBe(a.scopes[0]?.scopeId);
    const request = { ...changed, body: { conversationId: "two", scopeId: a.scopes[1]?.scopeId } };
    expect(exactRoute(b.scopes, request)).toEqual({
      conversationId: "one",
      scopeId: b.scopes[0]?.scopeId,
    });
    expect(() => exactRoute(b.scopes, bob)).toThrow();
    expect(() => exactRoute(b.scopes, alice)).toThrow();
    expect(() => exactRoute(b.scopes, { conversationId: "one", decisions: [] })).toThrow();
    expect(exactRoute(b.scopes, { conversationId: "other", decisions: [] })).toBeUndefined();
    expect(buildReplacement(binding, [], now + 2, b).snapshot.scopes).toEqual([]);
  });
  it("does not resume expired, replaced or superseded authority", () => {
    const a = buildReplacement(binding, [alice], now);
    for (const b of [
      buildReplacement(binding, [alice], now + 60000, a),
      buildReplacement({ ...binding, machineId: "other" }, [alice], now + 1, a),
      buildReplacement({ ...binding, provenance: "other" }, [alice], now + 1, a),
    ]) {
      expect(b.scopes[0]?.scopeId).not.toBe(a.scopes[0]?.scopeId);
    }
  });
  it.each(["169.254.169.254:80", "127.0.0.1:80", "[fe80::1]:80", "*.internal:80"])(
    "refuses %s",
    (host) => {
      expect(() =>
        buildReplacement(binding, [{ ...alice, decisions: [{ id: "bad", host }] }], now),
      ).toThrow();
    },
  );
  it("requires reviewed platform sandbox Browser provenance", () => {
    const good = {
      plugin: "browser",
      version: "root",
      sha512: "digest",
      generation: 1,
      state: "approved",
      continued_version: null,
      continued_generation: null,
      continued_sha512: null,
      service: "browser.browser",
      platform: true,
      authority: "super_admin",
      source: "review",
      keys: ["permissions.deviceaccess:browser"],
      disabled_keys: [] as string[],
      retired_keys: [] as string[],
    } satisfies BrowserGrant & { platform: boolean; service: string };
    const check = (
      change: Partial<BrowserGrant & { platform: boolean; service: string }>,
      rows: BrowserGrant[] = [],
    ) =>
      reviewedBrowser({ ...good, ...change }, rows, () => {
        throw new Error("unexpected depth limit");
      });
    expect(check({})).toBe(true);
    for (const change of [
      { service: "browser.other" },
      { plugin: "other" },
      { platform: false },
      { authority: "auto" },
      { source: "auto" },
      { keys: [...good.keys, "permissions.deviceaccess.host:browser"] },
      { disabled_keys: good.keys },
      { retired_keys: good.keys },
    ] satisfies Parameters<typeof check>[0][])
      expect(check(change)).toBe(false);

    const next = (version: string, parent: string): BrowserGrant => ({
      ...good,
      version,
      source: "continuity",
      continued_version: parent,
      continued_sha512: good.sha512,
      continued_generation: 1,
    });
    const leaf = next("leaf", "middle");
    const middle = next("middle", "root");
    expect(check(leaf, [middle, good])).toBe(true);
    for (const source of ["operator_config", "operator_cli"] as const) {
      expect(
        check({ ...leaf, authority: "operator" }, [
          { ...middle, authority: "operator" },
          { ...good, authority: "operator", source },
        ]),
      ).toBe(true);
    }
    expect(check(leaf, [middle])).toBe(false);
    expect(check(leaf, [middle, { ...good, generation: 2 }])).toBe(false);
    expect(check(leaf, [middle, next("root", "middle")])).toBe(false);
    const auto = { ...good, source: "auto", authority: "auto" } as const;
    expect(check(leaf, [middle, auto])).toBe(false);
    expect(check({ ...leaf, authority: "auto" }, [{ ...middle, authority: "auto" }, auto])).toBe(
      false,
    );
    for (const change of [
      { keys: [] },
      { keys: [...good.keys, "permissions.deviceaccess.host:browser"] },
      { disabled_keys: good.keys },
      { retired_keys: good.keys },
      { authority: "operator" },
      { state: "retired" },
    ] satisfies Partial<BrowserGrant>[])
      expect(check(leaf, [{ ...middle, ...change }, good])).toBe(false);
    const chain = Array.from({ length: MAX_BROWSER_HOPS }, (_, i) =>
      next(String(i), String(i + 1)),
    );
    let warned = false;
    expect(
      reviewedBrowser({ ...good, ...next("leaf", "0") }, chain, () => {
        warned = true;
      }),
    ).toBe(false);
    expect(warned).toBe(true);
  });
});

import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { NetworkLedger } from "../../src/sandbox/service-network-ledger.js";
import { ServiceNetworks } from "../../src/sandbox/service-networks.js";

describe("durable replacements", () => {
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
 INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id) VALUES ('d','o','personal','a');
 `.execute(raw);
  });
  afterAll(async () => {
    await raw?.destroy();
    await pg?.stop();
  });
  it("rolls debt back with revocation, fences late receipts and keeps only one retry generation", () =>
    withOrgScope("o", async () => {
      const tx = new TransactionHost(raw, createLogger("error"));
      const db = new KernelDb(raw, tx);
      const outbox = new OutboxService(tx, db, async () => {});
      const networks = new ServiceNetworks(db, tx, outbox);
      const store = new NetworkLedger(db, tx, outbox);
      const who = { orgId: "o", deviceId: "d", accountId: "a" };
      const replacement = buildReplacement(binding, [alice, bob], Date.now());
      const staged = await tx.run(() => store.stage(who, replacement));
      const read = () => tx.run(() => store.locked(who));
      expect((await read())?.pending).toBe(true);
      await expect(
        tx.run(async () => {
          await networks.invalidate("o", "d");
          throw Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect((await read())?.generation).toBe(staged.generation);
      const ack = { epoch: "test", service: "browser.browser", revision: 1 };
      await expect(tx.run(() => store.ack(staged, { ...ack, revision: 2 }))).rejects.toThrow();
      await tx.run(() => networks.invalidate("o", "d", "one"));
      await expect(tx.run(() => store.ack(staged, ack))).rejects.toThrow();
      const invalidated = await read();
      expect(invalidated?.pending).toBe(true);
      const next = await tx.run(() =>
        store.stage(who, buildReplacement(binding, [bob], Date.now(), replacement)),
      );
      await tx.run(() => store.ack(next, { ...ack, revision: 2 }));
      await expect(tx.run(() => store.ack(next, { ...ack, revision: 2 }))).rejects.toThrow();
      const live = await read();
      expect(live?.pending).toBe(false);
      await tx.run(() => networks.invalidate("o", "another-device"));
      expect((await read())?.generation).toBe(live?.generation);
      expect(live?.scopes.map((s) => s.conversationId)).toEqual(["two"]);
      const jobs = await db
        .selectFrom("outbox")
        .selectAll()
        .where("org_id", "=", "o")
        .where("job_name", "=", "service-network")
        .execute();
      expect(jobs).toHaveLength(4);
      await db
        .updateTable("device_service_networks")
        .set({ expires_at: new Date(0), confirmed_until: new Date(0), pending: true })
        .where("org_id", "=", "o")
        .where("device_id", "=", "d")
        .execute();
      await store.defer({ ...who, generation: live?.generation ?? "" });
      expect(await read()).toMatchObject({
        scopes: [],
        confirmed: [],
        pending: false,
        revision: "2",
      });
      const renewal = jobs.find((j) => j.job_id === `service-network-${live?.generation}`);
      const recovery = jobs.find((j) => j.job_id === `service-network-${next.generation}`);
      // Leave 10 s for admission, 25 s for the control, 5 s for transport and the
      // device's 5 s guard. The crash backstop must not fence that live operation.
      expect(
        (live?.expires_at.getTime() ?? 0) - (renewal?.run_at?.getTime() ?? 0),
      ).toBeGreaterThanOrEqual(45000);
      expect((recovery?.run_at?.getTime() ?? 0) - next.expires_at.getTime()).toBeGreaterThanOrEqual(
        -15000,
      );
      expect(jobs.filter((j) => j.job_id === `service-network-${live?.generation}`)).toHaveLength(
        1,
      );
    }));
});

import { viewerActivity } from "../../src/device-access/viewer-activity.js";

it("recognizes only well-shaped interactive viewer input without authority fields", () => {
  const input = (m: unknown) => viewerActivity(Buffer.from(JSON.stringify(m)));
  const page = { frameSeq: 3, controlEpoch: 1 };
  const mouse = { t: "mouse", kind: "down", x: 5, y: 6, ...page };
  for (const frame of [
    mouse,
    { ...mouse, kind: "wheel" },
    { ...mouse, kind: "up" },
    { t: "key", kind: "char", key: "k", ...page },
    { t: "touch", kind: "start", points: [{ id: 1, x: 2, y: 3 }], ...page },
    { t: "nav", action: "back" },
    { t: "tab", action: "open" },
    { t: "takeover" },
    { t: "handback" },
    { t: "dialog", id: "d", action: "dismiss" },
    { t: "permission", origin: "https://example.org", permission: "camera", allow: true },
    { t: "viewport", profile: "phone" },
  ])
    expect(input(frame)).toBe(true);
  for (const frame of [
    { ...mouse, kind: "move" },
    { ...mouse, controlEpoch: -1 },
    { ...mouse, scopeId: "fake" },
    { t: "hello" },
    { t: "show", tabId: "a" },
    { t: "resize" },
    { t: "frame-ack", seq: 1 },
    { t: "pong", id: 1 },
    { t: "takeover", control: true },
    { t: "nav" },
    { t: "key" },
    null,
  ])
    expect(input(frame)).toBe(false);
  expect(viewerActivity(Buffer.from("{"))).toBe(false);
});

import { bindViewerStream } from "../../src/device-access/viewer-handshake.js";

describe("Browser viewer admission", () => {
  const id = "00112233-4455-4677-8899-aabbccddeeff";
  const shared = {
    extension: "browser",
    service: "browser",
    conversationId: "one",
    rootConversationId: "root",
  };
  it("rejects shared-to-private and private-to-private swaps during open or the first send", async () => {
    for (const ticket of [shared, { ...shared, browserScopeId: id }]) {
      const sent: unknown[] = [];
      const send = async (bytes: Uint8Array) => {
        sent.push(JSON.parse(Buffer.from(bytes).toString()));
      };
      await expect(bindViewerStream(ticket, async () => false, send)).rejects.toThrow();
      expect(sent).toEqual([]);
      let live = true;
      await expect(
        bindViewerStream(
          ticket,
          async () => live,
          async (bytes) => {
            await send(bytes);
            live = false;
          },
        ),
      ).rejects.toThrow();
      expect(sent).toEqual([
        {
          kind: "viewer",
          conversationId: "one",
          rootConversationId: "root",
          browserScopeId: "browserScopeId" in ticket ? ticket.browserScopeId : null,
        },
      ]);
    }
  });
  it("omits Browser binding on unrelated services", async () => {
    await bindViewerStream(
      { ...shared, service: "echo" },
      async () => false,
      async (bytes) => {
        expect(JSON.parse(Buffer.from(bytes).toString())).not.toHaveProperty("browserScopeId");
      },
    );
  });
});
