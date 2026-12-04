import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  acctTopic,
  type Hint,
  type HintKind,
  type InvalidationTopic,
  orgCapsTopic,
  orgRoleTopic,
  PLATFORM_ADMINS_TOPIC,
  PLATFORM_CAPS_TOPIC,
} from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { MeStreams } from "../../src/invalidation/me-stream.js";
import type { OrgRole } from "../../src/orgs/roles.js";
import { asUser, type CookieJar, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor, kernelTransaction } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { openSse, type SseClient, type SseMessage } from "../helpers/sse.js";

/**
 * The account invalidation stream (`GET /api/v1/orgs/:orgId/me/stream`, account invalidation
 * stream spec §5) on one app: delivery per topic family, isolation, topics from server identity
 * only, the recheck (revocation, downgrade, upgrade), the per-account cap and after-commit
 * publishing. Hints are published through the kernel's own `InvalidationHints` (`app.get`).
 */

let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let k: TestKernel;
let hints: InvalidationHints;
const open: SseClient[] = [];

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  redis = new Redis(rdc.url);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rdc.url },
      { roles: ["api"], runtime: { sseHeartbeatMs: 50, sseRecheckMs: 100 } },
    ),
  );
  hints = k.app.get(InvalidationHints);
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

let seq = 0;

interface Person {
  id: string;
  req: Req;
  jar: CookieJar;
}

async function person(prefix: string): Promise<Person> {
  seq += 1;
  const login = `${prefix}${seq}`;
  const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
  const jar = cookieJar();
  const req = asUser(k.http, jar);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return { id, req, jar };
}

async function join(orgId: string, accountId: string, role: OrgRole): Promise<void> {
  await db
    .insertInto("memberships")
    .values({ org_id: orgId, account_id: accountId, role })
    .execute();
}

async function setRole(orgId: string, accountId: string, role: OrgRole): Promise<void> {
  await db
    .updateTable("memberships")
    .set({ role })
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .execute();
}

/** An org owned by a fresh account, plus that owner. */
async function orgWithOwner(): Promise<{ orgId: string; owner: Person }> {
  const owner = await person("owner");
  return { orgId: await createOrg(owner.req, `Org ${seq}`), owner };
}

const streamUrl = (orgId: string, query = "") =>
  `http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/me/stream${query}`;

async function stream(
  orgId: string,
  headers: Record<string, string>,
  query = "",
): Promise<SseClient> {
  const s = await openSse(streamUrl(orgId, query), headers);
  open.push(s);
  return s;
}

const cookieOf = (p: Person) => ({ cookie: p.jar.header() as string });

const hintsIn = (msgs: SseMessage[]): HintKind[] =>
  msgs.filter((m) => m.event === "hint").map((m) => (JSON.parse(m.data as string) as Hint).kind);
const errorsIn = (msgs: SseMessage[]) =>
  msgs.filter((m) => m.event === "error").map((m) => JSON.parse(m.data as string));

/** Waits until the stream has `n` hint frames. */
const hintCount = (s: SseClient, n: number, label: string) =>
  s.until((m) => hintsIn(m).length >= n, 5_000, label);

/** Resolves once the server ended the stream (it rejects as "ended" when the stream is over). */
async function ended(s: SseClient): Promise<void> {
  await expect(s.until(() => false, 5_000, "the end of the stream")).rejects.toThrow(
    /stream ended/,
  );
}

const subscribers = async (topic: InvalidationTopic): Promise<number> =>
  Number((await redis.pubsub("NUMSUB", `cap:kernel:${topic}`))[1]);

/**
 * Publishes `kind` on `topic`, then a `requests` sentinel on `sentinel` (a topic the stream
 * listens to), and waits for the sentinel: one publisher and one subscriber connection keep the
 * order, so a hint the stream would get has arrived before the sentinel.
 */
async function probe(
  s: SseClient,
  topic: InvalidationTopic,
  kind: HintKind,
  sentinel: InvalidationTopic,
): Promise<void> {
  const before = s.messages.length;
  await hints.publish([topic], { kind });
  await hints.publish([sentinel], { kind: "requests" });
  await s.until(
    (m) => m.slice(before).some((x) => x.event === "hint" && x.data === '{"kind":"requests"}'),
    5_000,
    "sentinel hint",
  );
}

/** The hint kinds `s` received after message index `from`. */
const hintsSince = (s: SseClient, from: number) => hintsIn(s.messages.slice(from));

describe("me/stream: delivery and audience", () => {
  it("an owner who is a super admin gets every topic family", async () => {
    const { orgId, owner } = await orgWithOwner();
    await db
      .updateTable("accounts")
      .set({ is_super_admin: true })
      .where("id", "=", owner.id)
      .execute();
    const s = await stream(orgId, cookieOf(owner));
    expect(s.status).toBe(200);
    expect(s.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const topics: [InvalidationTopic, HintKind][] = [
      [acctTopic(owner.id), "inbox"],
      [orgRoleTopic(orgId, "member"), "requests"],
      [orgRoleTopic(orgId, "admin"), "requests"],
      [orgRoleTopic(orgId, "owner"), "inbox"],
      [orgCapsTopic(orgId), "capabilities"],
      [PLATFORM_CAPS_TOPIC, "capabilities"],
      [PLATFORM_ADMINS_TOPIC, "platform-inbox"],
    ];
    for (const [topic, kind] of topics) await hints.publish([topic], { kind });
    await hintCount(s, topics.length, "seven hints");
    expect(hintsIn(s.messages)).toEqual(topics.map(([, kind]) => kind));
    // only the kind travels: the frames carry nothing else
    for (const m of s.messages.filter((x) => x.event === "hint")) {
      expect(Object.keys(JSON.parse(m.data as string))).toEqual(["kind"]);
    }
  });

  it("heartbeats while idle", async () => {
    const { orgId, owner } = await orgWithOwner();
    const s = await stream(orgId, cookieOf(owner));
    await s.until((m) => m.filter((x) => x.comment === "ping").length >= 2, 5_000, "pings");
  });

  it("a member gets member and caps topics, never admin, owner or platform hints", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const s = await stream(orgId, cookieOf(member));
    expect(s.status).toBe(200);
    const from = s.messages.length;
    await probe(s, orgRoleTopic(orgId, "admin"), "inbox", acctTopic(member.id));
    await probe(s, orgRoleTopic(orgId, "owner"), "inbox", acctTopic(member.id));
    await probe(s, PLATFORM_ADMINS_TOPIC, "platform-inbox", acctTopic(member.id));
    expect(hintsSince(s, from)).toEqual(["requests", "requests", "requests"]);
    await hints.publish([orgRoleTopic(orgId, "member")], { kind: "inbox" });
    await hints.publish([orgCapsTopic(orgId)], { kind: "capabilities" });
    await hints.publish([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
    await hintCount(s, 6, "member and caps hints");
    expect(hintsSince(s, from).slice(3)).toEqual(["inbox", "capabilities", "capabilities"]);
  });

  it("a guest gets only its account topic", async () => {
    const { orgId } = await orgWithOwner();
    const guest = await person("guest");
    await join(orgId, guest.id, "guest");
    const s = await stream(orgId, cookieOf(guest));
    expect(s.status).toBe(200);
    const me = acctTopic(guest.id);
    await probe(s, orgRoleTopic(orgId, "member"), "inbox", me);
    await probe(s, orgRoleTopic(orgId, "admin"), "inbox", me);
    await probe(s, orgCapsTopic(orgId), "capabilities", me);
    await probe(s, PLATFORM_CAPS_TOPIC, "capabilities", me);
    expect(hintsIn(s.messages)).toEqual(["requests", "requests", "requests", "requests"]);
    expect(await subscribers(orgCapsTopic(orgId))).toBe(0);
  });

  it("a member of org B receives nothing published for org A", async () => {
    const a = await orgWithOwner();
    const b = await orgWithOwner();
    const member = await person("member");
    await join(b.orgId, member.id, "admin");
    const s = await stream(b.orgId, cookieOf(member));
    const me = acctTopic(member.id);
    for (const topic of [
      orgRoleTopic(a.orgId, "member"),
      orgRoleTopic(a.orgId, "admin"),
      orgCapsTopic(a.orgId),
      acctTopic(a.owner.id),
    ]) {
      await probe(s, topic, "inbox", me);
    }
    expect(hintsIn(s.messages)).toEqual(["requests", "requests", "requests", "requests"]);
  });

  it("a non-member gets 404 for the org, and an anonymous caller 401", async () => {
    const { orgId } = await orgWithOwner();
    const stranger = await person("stranger");
    const res = await fetch(streamUrl(orgId), { headers: cookieOf(stranger) });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("org.not_found");
    const anon = await fetch(streamUrl(orgId));
    expect(anon.status).toBe(401);
    await anon.body?.cancel();
  });

  it("a service token of the same org gets 403 and subscribes nothing", async () => {
    const { orgId, owner } = await orgWithOwner();
    const acctChannels = () => redis.pubsub("CHANNELS", "cap:kernel:acct.*");
    await waitFor(
      async () => (await acctChannels()).length === 0,
      5_000,
      "no account subscriptions left from other tests",
    );
    const { token } = await apiTokensFor(db).createService(orgId, {
      name: "bot",
      role: "admin",
      createdBy: owner.id,
    });
    const res = await fetch(streamUrl(orgId), { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    expect(await acctChannels()).toEqual([]);
    expect(k.app.get(MeStreams).size).toBe(0);
  });

  it("forged query, headers and Last-Event-ID never reach the admin role topic", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const adminTopic = orgRoleTopic(orgId, "admin");
    const s = await stream(
      orgId,
      {
        ...cookieOf(member),
        "last-event-id": adminTopic,
        "x-capybara-role": "admin",
        "x-capybara-topics": `${adminTopic},${PLATFORM_ADMINS_TOPIC}`,
      },
      `?role=admin&topic=${encodeURIComponent(adminTopic)}&topics=${PLATFORM_ADMINS_TOPIC}&orgId=${orgId}.admin`,
    );
    expect(s.status).toBe(200);
    expect(await subscribers(adminTopic)).toBe(0);
    expect(await subscribers(PLATFORM_ADMINS_TOPIC)).toBe(0);
    await probe(s, adminTopic, "inbox", acctTopic(member.id));
    await probe(s, PLATFORM_ADMINS_TOPIC, "platform-inbox", acctTopic(member.id));
    expect(hintsIn(s.messages)).toEqual(["requests", "requests"]);
  });
});

describe("me/stream: recheck", () => {
  it("membership removal closes the stream with org.not_found", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const s = await stream(orgId, cookieOf(member));
    await db
      .deleteFrom("memberships")
      .where("org_id", "=", orgId)
      .where("account_id", "=", member.id)
      .execute();
    await ended(s);
    expect(errorsIn(s.messages)).toEqual([{ code: "org.not_found" }]);
    expect(s.messages.at(-1)?.event).toBe("error");
  });

  it("account disable closes the stream with auth.account_disabled", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const s = await stream(orgId, cookieOf(member));
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", member.id)
      .execute();
    await ended(s);
    expect(errorsIn(s.messages)).toEqual([{ code: "auth.account_disabled" }]);
  });

  it("session revocation (logout) closes the stream with auth.session_revoked", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const s = await stream(orgId, cookieOf(member));
    const out = await member.req({ method: "POST", url: "/api/v1/auth/logout" });
    expect(out.statusCode).toBe(204);
    await ended(s);
    expect(errorsIn(s.messages)).toEqual([{ code: "auth.session_revoked" }]);
  });

  it("token revocation closes the stream with auth.required", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const tokens = apiTokensFor(db);
    const { token, record } = await tokens.createPersonal(member.id, { name: "cli" });
    const s = await stream(orgId, { authorization: `Bearer ${token}` });
    expect(s.status).toBe(200);
    await tokens.revoke(record.id, { accountId: member.id });
    await ended(s);
    expect(errorsIn(s.messages)).toEqual([{ code: "auth.required" }]);
  });

  it("an admin → member downgrade drops the admin topic", async () => {
    const { orgId } = await orgWithOwner();
    const admin = await person("admin");
    await join(orgId, admin.id, "admin");
    const adminTopic = orgRoleTopic(orgId, "admin");
    const s = await stream(orgId, cookieOf(admin));
    await hints.publish([adminTopic], { kind: "inbox" });
    await hintCount(s, 1, "admin hint before the downgrade");
    await setRole(orgId, admin.id, "member");
    await waitFor(async () => (await subscribers(adminTopic)) === 0, 5_000, "admin unsubscribed");
    const from = s.messages.length;
    await probe(s, adminTopic, "inbox", orgRoleTopic(orgId, "member"));
    expect(hintsSince(s, from)).toEqual(["requests"]);
    expect(errorsIn(s.messages)).toEqual([]);
  });

  it("a guest → member upgrade adds the member and caps topics and sends the refetch hints", async () => {
    const { orgId } = await orgWithOwner();
    const guest = await person("guest");
    await join(orgId, guest.id, "guest");
    const s = await stream(orgId, cookieOf(guest));
    expect(await subscribers(orgCapsTopic(orgId))).toBe(0);
    await setRole(orgId, guest.id, "member");
    await s.until(
      (m) => hintsIn(m).includes("capabilities") && hintsIn(m).includes("inbox"),
      5_000,
      "refetch hints",
    );
    expect(hintsIn(s.messages)).toEqual(["capabilities", "inbox"]);
    await hints.publish([orgRoleTopic(orgId, "member")], { kind: "requests" });
    await hints.publish([orgCapsTopic(orgId)], { kind: "capabilities" });
    await hints.publish([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
    await hintCount(s, 5, "member and caps hints after the upgrade");
    expect(hintsIn(s.messages).slice(2)).toEqual(["requests", "capabilities", "capabilities"]);
  });

  it("a member → admin upgrade adds the admin role topic and sends the refetch hints", async () => {
    const { orgId } = await orgWithOwner();
    const member = await person("member");
    await join(orgId, member.id, "member");
    const adminTopic = orgRoleTopic(orgId, "admin");
    const s = await stream(orgId, cookieOf(member));
    expect(await subscribers(adminTopic)).toBe(0);
    await setRole(orgId, member.id, "admin");
    await s.until(
      (m) => hintsIn(m).includes("capabilities") && hintsIn(m).includes("inbox"),
      5_000,
      "refetch hints",
    );
    expect(hintsIn(s.messages)).toEqual(["capabilities", "inbox"]);
    await hints.publish([adminTopic], { kind: "requests" });
    await hintCount(s, 3, "admin hint after the upgrade");
    expect(hintsIn(s.messages).slice(2)).toEqual(["requests"]);
  });

  it("gaining super admin adds platform-admins with a platform-inbox hint; losing it drops it", async () => {
    const { orgId, owner } = await orgWithOwner();
    await waitFor(
      async () => (await subscribers(PLATFORM_ADMINS_TOPIC)) === 0,
      5_000,
      "no platform-admins subscriber left from other tests",
    );
    const s = await stream(orgId, cookieOf(owner));
    const flag = (on: boolean) =>
      db.updateTable("accounts").set({ is_super_admin: on }).where("id", "=", owner.id).execute();
    await flag(true);
    await s.until((m) => hintsIn(m).includes("platform-inbox"), 5_000, "platform-inbox hint");
    expect(hintsIn(s.messages)).toEqual(["platform-inbox"]);
    await hints.publish([PLATFORM_ADMINS_TOPIC], { kind: "platform-inbox" });
    await hintCount(s, 2, "a platform hint while super admin");
    await flag(false);
    await waitFor(
      async () => (await subscribers(PLATFORM_ADMINS_TOPIC)) === 0,
      5_000,
      "platform-admins dropped",
    );
    const from = s.messages.length;
    await probe(s, PLATFORM_ADMINS_TOPIC, "platform-inbox", acctTopic(owner.id));
    expect(hintsSince(s, from)).toEqual(["requests"]);
    expect(errorsIn(s.messages)).toEqual([]);
  });
});

describe("me/stream: per-account cap", () => {
  it("the 9th stream supersedes the oldest on this replica", async () => {
    const { orgId, owner } = await orgWithOwner();
    const streams: SseClient[] = [];
    for (let i = 0; i < 8; i++) streams.push(await stream(orgId, cookieOf(owner)));
    expect(k.app.get(MeStreams).countOf(owner.id)).toBe(8);
    const ninth = await stream(orgId, cookieOf(owner));
    expect(ninth.status).toBe(200);
    const oldest = streams[0] as SseClient;
    await ended(oldest);
    expect(oldest.messages.filter((m) => m.event === "closed").map((m) => m.data)).toEqual([
      '{"reason":"superseded"}',
    ]);
    expect(k.app.get(MeStreams).countOf(owner.id)).toBe(8);
    // the others stay open and keep receiving
    await hints.publish([acctTopic(owner.id)], { kind: "inbox" });
    for (const s of [...streams.slice(1), ninth]) await hintCount(s, 1, "hint on a kept stream");
    expect(hintsIn(oldest.messages)).toEqual([]);
  });
});

describe("me/stream: after-commit publishing", () => {
  it("a rolled-back transaction publishes nothing; a committed one publishes after commit", async () => {
    const { orgId, owner } = await orgWithOwner();
    const s = await stream(orgId, cookieOf(owner));
    const me = acctTopic(owner.id);
    await expect(
      kernelTransaction(k, async () => {
        hints.publishAfterCommit([me], { kind: "inbox" });
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await kernelTransaction(k, async () => {
      hints.publishAfterCommit([me], { kind: "requests" });
    });
    await hintCount(s, 1, "the committed hint");
    expect(hintsIn(s.messages)).toEqual(["requests"]);
  });
});
