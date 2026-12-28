import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { type AppendEvent, EventLog } from "../../src/conversations/event-log.js";
import { TARGET_POINT } from "../../src/conversations/external/external-calls.js";
import { ReadPositions } from "../../src/conversations/read-positions.js";
import { ExtensionPointDefaults } from "../../src/extensions/point-defaults.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { acctTopic } from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { PLATFORM_EXCLUSIONS } from "../../src/platform/exclusions.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import {
  createAgent,
  createOrg,
  createOrgWithProviders,
  enableExtensions,
  observeFixtureGrants,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

const extension = "fake-conversation-target";
let pg: TestContainer, redis: TestContainer;
let a: TestKernel, b: TestKernel;
let readA: Req, readB: Req, other: Req;
let db: KernelDb;
let orgId: string, accountId: string, otherId: string, otherOrg: string, agent: string;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const base = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], db: { rls: "enforce" } },
  );
  const config = { ...base, extensions: [...base.extensions, fakeExtensionEntry(extension)] };
  a = await startKernel(config);
  b = await startKernel(config);
  const account = await a.app.get(AccountsService).createLocal({
    login: "owner",
    displayName: "Owner",
    password: PW,
  });
  accountId = account.id;
  readA = await session(a, "owner");
  readB = await session(b, "owner");
  orgId = await createOrgWithProviders(a, readA);
  db = a.app.get(KernelDb);
  const accounts = a.app.get(AccountsService);
  otherId = (await accounts.createLocal({ login: "other", displayName: "Other", password: PW })).id;
  otherOrg = await createOrg(readA, "Second");
  await withOrgScope(orgId, () =>
    db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: otherId, role: "member" })
      .execute(),
  );

  await enableExtensions(db.pool, orgId, extension);
  for (const k of [a, b]) {
    await observeFixtureGrants(k);
    const points = k.app.get(ExtensionPointDefaults);
    await waitFor(
      () => withOrgScope(orgId, () => points.serves(orgId, TARGET_POINT, extension)),
      30_000,
      "the external target serves on both replicas",
    );
  }
  other = await session(b, "other");
  agent = await createAgent(readA, orgId);
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const base = (org = orgId) => `/api/v1/orgs/${org}/conversations`;
const url = (id: string, org = orgId) => `${base(org)}/${id}/read-position`;
const ack = (req: Req, id: string, seq: number, org = orgId) =>
  req({ method: "POST", url: url(id, org), payload: { seq } });
const answer: AppendEvent = {
  type: "assistant_message",
  payload: { step: 0, content: [{ type: "text", text: "reply" }], stopReason: "end_turn" },
};
const external: AppendEvent = {
  type: "external_message",
  payload: { messageId: "message", role: "assistant", text: "reply" },
};
async function seed(kind: "chat" | "external" = "chat", owner = accountId, plugin = extension) {
  const id = randomUUID();
  await db
    .insertInto("conversations")
    .values({
      id,
      org_id: orgId,
      account_id: owner,
      kind,
      source: "web",
      agent_id: kind === "chat" ? agent : null,
      external:
        kind === "external"
          ? JSON.stringify({ extension: plugin, targetKey: "echo", label: "Echo" })
          : null,
    })
    .execute();
  return id;
}
const position = (id: string) =>
  db
    .selectFrom("conversation_output_reads")
    .select(["latest_seq", "read_seq"])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", id)
    .executeTakeFirst();
const snapshot = async (id: string) => ({
  row: await db
    .selectFrom("conversations")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow(),
  events: await db
    .selectFrom("conversation_events")
    .selectAll()
    .where("conversation_id", "=", id)
    .orderBy("seq")
    .execute(),
});
type Row = { id: string; unread?: boolean };
async function rows(req: Req, suffix = "") {
  const result = await req({ method: "GET", url: base() + suffix });
  expect(result.statusCode, result.body).toBe(200);
  const page = result.json() as { groups?: { conversations: Row[] }[]; conversations?: Row[] };
  return page.groups?.flatMap((g) => g.conversations) ?? page.conversations ?? [];
}
for (const kind of ["chat", "external"] as const) {
  it(`only acknowledges the latest committed ${kind} output, without moving or editing the conversation`, () =>
    withOrgScope(orgId, async () => {
      const id = await seed(kind);
      const log = a.app.get(EventLog);
      expect((await ack(readB, id, 1)).statusCode).toBe(204);
      expect(await position(id)).toBeUndefined();
      await log.append(id, [kind === "chat" ? answer : external]);
      const before = await snapshot(id);
      const hint = vi.spyOn(b.app.get(InvalidationHints), "publish");
      for (const seq of [2, Number.MAX_SAFE_INTEGER]) {
        const response = await ack(readB, id, seq);
        expect(response.statusCode, response.body).toBe(204);
        expect(response.body).toBe("");
      }
      expect(hint).not.toHaveBeenCalled();
      for (const suffix of ["", "/groups"])
        expect(await rows(readB, suffix)).toContainEqual(
          expect.objectContaining({ id, unread: true }),
        );
      for (let i = 0; i < 2; i++) {
        const response = await ack(readB, id, 1);
        expect(response.statusCode, response.body).toBe(204);
        expect(response.body).toBe("");
      }
      expect(hint.mock.calls).toEqual([[[acctTopic(accountId)], { kind: "conversation-state" }]]);
      expect(await position(id)).toEqual({ latest_seq: "1", read_seq: "1" });
      expect(await snapshot(id)).toEqual(before);
      expect(await rows(readA, "/groups")).toContainEqual(
        expect.objectContaining({ id, unread: false }),
      );
    }));
}

it("rejects non-interactive callers, mismatched identities and malformed receipts", () =>
  withOrgScope(orgId, async () => {
    const id = await seed();
    await a.app.get(EventLog).append(id, [answer]);
    const route = "POST /api/v1/orgs/:orgId/conversations/:id/read-position";
    const mirrors = a.app
      .get(PlatformOperations)
      .all()
      .flatMap((op) => op.mirrors);
    expect(mirrors).toContain("GET /api/v1/orgs/:orgId/conversations");
    expect(mirrors).not.toContain(route);
    expect(PLATFORM_EXCLUSIONS.find((entry) => entry.route === route)?.category).toBe("human-only");
    const tokens = a.app.get(ApiTokenService);
    const { token: pat } = await tokens.createPersonal(accountId, { name: "no receipts" });
    const { token: service } = await tokens.createService(orgId, {
      name: "service",
      role: "admin",
      createdBy: accountId,
    });
    for (const token of [pat, service]) {
      const res = await b.http.inject({
        method: "POST",
        url: url(id),
        headers: { authorization: `Bearer ${token}` },
        payload: { seq: 1 },
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({
        error: { code: token === pat ? "auth.session_required" : "forbidden" },
      });
    }
    for (const suffix of ["?interactive=true", "/groups?interactive=true"]) {
      const res = await b.http.inject({
        method: "GET",
        url: base() + suffix,
        headers: { authorization: `Bearer ${pat}` },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain(id);
      expect(res.body).not.toContain('"unread"');
    }
    expect((await ack(other, id, 1)).statusCode).toBe(404);
    expect((await ack(readB, id, 1, otherOrg)).statusCode).toBe(404);
    expect(
      (await readA({ method: "POST", url: url(id), csrf: false, payload: { seq: 1 } })).statusCode,
    ).toBe(403);
    for (const payload of [
      {},
      { seq: -1 },
      { seq: 0 },
      { seq: 1.1 },
      { seq: Number.MAX_SAFE_INTEGER + 1 },
      { seq: "1" },
      { seq: 1, accountId },
      { seq: 1, orgId },
    ]) {
      const res = await readA({ method: "POST", url: url(id), payload });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect(await position(id)).toMatchObject({ read_seq: "0" });
  }));

it("rechecks membership, deletion, agent visibility and external target service before acknowledging", () =>
  withOrgScope(orgId, async () => {
    const hidden = await seed("external", accountId, "not-serving");
    const deleted = await seed();
    const privateChat = await seed("chat", otherId);
    const revoked = await seed("external", otherId);
    const log = a.app.get(EventLog);
    await log.append(hidden, [external]);
    await log.append(deleted, [answer]);
    await log.append(privateChat, [answer]);
    await log.append(revoked, [external]);
    await db
      .updateTable("conversations")
      .set({ deleted_at: new Date() })
      .where("id", "=", deleted)
      .execute();
    await db.updateTable("agents").set({ visibility: "private" }).where("id", "=", agent).execute();
    expect((await ack(readB, hidden, 1)).statusCode).toBe(404);
    expect((await ack(readB, deleted, 1)).statusCode).toBe(404);
    expect((await ack(other, privateChat, 1)).statusCode).toBe(404);
    expect(await rows(other, "/groups")).toContainEqual(
      expect.objectContaining({ id: revoked, unread: true }),
    );
    await db
      .deleteFrom("memberships")
      .where("org_id", "=", orgId)
      .where("account_id", "=", otherId)
      .execute();
    try {
      expect((await ack(other, revoked, 1)).statusCode).toBe(404);
      await expect(
        b.app.get(ReadPositions).acknowledge(orgId, otherId, revoked, 1),
      ).rejects.toMatchObject({ code: "conversation.not_found" });
    } finally {
      await db
        .insertInto("memberships")
        .values({ org_id: orgId, account_id: otherId, role: "member" })
        .execute();
    }
    for (const id of [hidden, deleted, privateChat, revoked])
      expect(await position(id)).toMatchObject({ read_seq: "0" });
  }));

it("preserves unread across archive and restore until an actual receipt", () =>
  withOrgScope(orgId, async () => {
    const id = await seed();
    await a.app.get(EventLog).append(id, [answer]);
    for (const archived of [true, false]) {
      const res = await readA({ method: "PATCH", url: `${base()}/${id}`, payload: { archived } });
      expect(res.statusCode, res.body).toBe(200);
      expect(await rows(readB, archived ? "/groups?archived=1" : "/groups")).toContainEqual(
        expect.objectContaining({ id, unread: true }),
      );
    }
    expect((await ack(readB, id, 1)).statusCode).toBe(204);
    expect(await position(id)).toMatchObject({ read_seq: "1" });
  }));

// Hold the first write in its own transaction on A. Run B outside that transaction's
// async context, and don't release A until PostgreSQL confirms B is waiting on A.
async function overlap(first: () => Promise<void>, second: () => Promise<void>) {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready!: (pid: number) => void;
  const locked = new Promise<number>((resolve) => {
    ready = resolve;
  });
  const writer = a.app.get(EventLog).txHost.run(async () => {
    await first();
    const {
      rows: [row],
    } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(db.db);
    if (!row) throw new Error("Missing transaction pid");
    ready(row.pid);
    await hold;
  });
  const pid = await Promise.race([
    locked,
    writer.then(() => {
      throw new Error("Expected an open transaction");
    }),
  ]);
  const follower = second();
  try {
    await Promise.race([
      waitFor(
        async () => {
          const {
            rows: [row],
          } = await sql<{ blocked: boolean }>`SELECT EXISTS(SELECT FROM pg_stat_activity
       WHERE datname=current_database() AND ${pid}::int=ANY(pg_blocking_pids(pid))) blocked`.execute(
            db.db,
          );
          return row?.blocked;
        },
        10000,
        "second replica blocked by the first writer",
      ),
      follower.then(() => {
        throw new Error("Second writer did not wait for first");
      }),
    ]);
  } finally {
    release();
    await Promise.all([writer, follower]);
  }
}

for (const first of ["receipt", "append"] as const) {
  it(`preserves a newer answer on another replica with the ${first} first`, () =>
    withOrgScope(orgId, async () => {
      const id = await seed();
      const log = a.app.get(EventLog);
      await log.append(id, [answer]);
      if (first === "receipt") {
        await overlap(
          () => a.app.get(ReadPositions).acknowledge(orgId, accountId, id, 1),
          async () => {
            await b.app.get(EventLog).append(id, [answer]);
          },
        );
      } else {
        await overlap(
          async () => {
            await log.appendIn(id, [answer]);
          },
          async () => {
            const res = await ack(readB, id, 1);
            expect(res.statusCode, res.body).toBe(204);
          },
        );
      }
      expect(await position(id)).toEqual({
        latest_seq: "2",
        read_seq: first === "receipt" ? "1" : "0",
      });
      expect((await ack(readA, id, 1)).statusCode).toBe(204);
      expect(await rows(readB)).toContainEqual(expect.objectContaining({ id, unread: true }));
      expect((await ack(readB, id, 2)).statusCode).toBe(204);
      expect(await position(id)).toEqual({ latest_seq: "2", read_seq: "2" });
    }));
}

it("keeps external overflow receipts transactional and does not acknowledge from list reads", () =>
  withOrgScope(orgId, async () => {
    const id = await seed("external");
    const newer = await seed("external");
    const log = a.app.get(EventLog);
    await log.append(id, [external]);
    await log.append(newer, [external]);
    await sql`UPDATE capybara.conversations SET title='overflow sample', updated_at=now() + CASE WHEN id=${newer} THEN interval '1 minute' ELSE interval '0 seconds' END WHERE org_id=${orgId} AND id IN (${id},${newer})`.execute(
      db.db,
    );
    const result = await readB({ method: "GET", url: `${base()}/groups?q=overflow&perGroup=1` });
    expect(result.statusCode, result.body).toBe(200);
    const { groups } = result.json() as {
      groups: { key: string; next: string; conversations: Row[] }[];
    };
    expect(groups).toMatchObject([{ conversations: [{ id: newer, unread: true }] }]);
    const suffix = `?q=overflow&locationKey=${groups[0]?.key}&after=${groups[0]?.next}`;
    expect(await rows(readB, suffix)).toMatchObject([{ id, unread: true }]);
    const hint = vi.spyOn(a.app.get(InvalidationHints), "publish");
    await expect(
      log.txHost.run(async () => {
        await a.app.get(ReadPositions).acknowledge(orgId, accountId, id, 1);
        expect(await position(id)).toMatchObject({ read_seq: "1" });
        throw new Error("discard receipt");
      }),
    ).rejects.toThrow("discard receipt");
    expect(hint).not.toHaveBeenCalled();
    expect(await rows(readB, suffix)).toMatchObject([{ id, unread: true }]);
    expect((await ack(readA, id, 1)).statusCode).toBe(204);
    expect(await rows(readB, suffix)).toMatchObject([{ id, unread: false }]);
    expect(await position(newer)).toMatchObject({ read_seq: "0" });
  }));
