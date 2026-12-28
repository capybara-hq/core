import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { SessionService } from "../../src/identity/sessions.js";
import {
  acctTopic,
  type InvalidationTopic,
  orgCapsTopic,
  orgRoleTopic,
  PLATFORM_CAPS_TOPIC,
} from "../../src/invalidation/hints.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { MeStreamAccess, MeStreams } from "../../src/invalidation/me-stream.js";
import type { OrgRole } from "../../src/orgs/roles.js";
import { asUser, type CookieJar, cookieJar } from "../helpers/http.js";
import { accountsFor, kernelTransaction } from "../helpers/identity.js";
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
 * The account invalidation stream across two replicas sharing PG and Redis: hints published on
 * replica A reach streams held on replica B through the Redis bus only; writes made through
 * replica A's API (logout, role change, member removal) end or reshape a stream on replica B
 * within its recheck; the per-account cap counts only the streams of one replica.
 */

let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let a: TestKernel;
let b: TestKernel;
let hintsA: InvalidationHints;
let redis: Redis;
const open: SseClient[] = [];

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  redis = new Redis(rdc.url);
  const cfg = runConfig(
    { pg: pgc.url, redis: rdc.url },
    { roles: ["api"], runtime: { sseHeartbeatMs: 50, sseRecheckMs: 100 } },
  );
  [a, b] = await Promise.all([startKernel(cfg), startKernel(cfg)]);
  hintsA = a.app.get(InvalidationHints);
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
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

/** A fresh account signed in through replica A (the session is valid on both replicas). */
async function person(prefix: string): Promise<Person> {
  seq += 1;
  const login = `${prefix}${seq}`;
  const { id } = await accountsFor(db).createLocal({ login, password: PW, displayName: login });
  const jar = cookieJar();
  const req = asUser(a.http, jar);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return { id, req, jar };
}

async function orgWith(role: OrgRole): Promise<{ orgId: string; owner: Person; who: Person }> {
  const owner = await person("owner");
  const orgId = await createOrg(owner.req, `Org ${seq}`);
  const who = await person(role);
  await db.insertInto("memberships").values({ org_id: orgId, account_id: who.id, role }).execute();
  return { orgId, owner, who };
}

async function streamOn(k: TestKernel, orgId: string, p: Person): Promise<SseClient> {
  const s = await openSse(`http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/me/stream`, {
    cookie: p.jar.header() as string,
  });
  open.push(s);
  expect(s.status).toBe(200);
  return s;
}

const hintsIn = (msgs: SseMessage[]): string[] =>
  msgs.filter((m) => m.event === "hint").map((m) => m.data as string);
const errorsIn = (msgs: SseMessage[]) =>
  msgs.filter((m) => m.event === "error").map((m) => JSON.parse(m.data as string));

async function ended(s: SseClient): Promise<void> {
  await expect(s.until(() => false, 5_000, "the end of the stream")).rejects.toThrow(
    /stream ended/,
  );
}

/** Publishes on A: `kind` on `topic`, then a sentinel on `sentinel`; waits for the sentinel. */
async function probe(
  s: SseClient,
  topic: InvalidationTopic,
  sentinel: InvalidationTopic,
): Promise<void> {
  const before = s.messages.length;
  await hintsA.publish([topic], { kind: "inbox" });
  await hintsA.publish([sentinel], { kind: "requests" });
  await s.until(
    (m) => hintsIn(m.slice(before)).includes('{"kind":"requests"}'),
    10_000,
    "sentinel hint",
  );
}

describe("me/stream (two replicas)", () => {
  it("hints published after a commit on replica A reach a stream on replica B", async () => {
    const { orgId, owner } = await orgWith("member");
    const s = await streamOn(b, orgId, owner);
    await kernelTransaction(a, async () => {
      hintsA.publishAfterCommit([acctTopic(owner.id)], { kind: "inbox" });
    });
    await hintsA.publish([orgRoleTopic(orgId, "owner")], { kind: "requests" });
    await hintsA.publish([orgCapsTopic(orgId)], { kind: "capabilities" });
    await hintsA.publish([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
    await s.until((m) => hintsIn(m).length >= 4, 10_000, "four hints from replica A");
    expect(hintsIn(s.messages)).toEqual([
      '{"kind":"inbox"}',
      '{"kind":"requests"}',
      '{"kind":"capabilities"}',
      '{"kind":"capabilities"}',
    ]);
  });

  it("coalesces receipts without suppressing a state change on another replica", async () => {
    const { orgId, owner } = await orgWith("member");
    const s = await streamOn(b, orgId, owner);
    const me = acctTopic(owner.id);
    await kernelTransaction(a, async () => {
      hintsA.publishAfterCommit([me], { kind: "conversation-read" });
      hintsA.publishAfterCommit([me], { kind: "conversation-state" });
      hintsA.publishAfterCommit([me], { kind: "conversation-read" });
    });
    await hintsA.publish([me], { kind: "requests" });
    await s.until((m) => hintsIn(m).includes('{"kind":"requests"}'), 10_000, "sentinel");
    expect(hintsIn(s.messages)).toEqual([
      '{"kind":"conversation-read"}',
      '{"kind":"conversation-state"}',
      '{"kind":"requests"}',
    ]);
  });

  it("a rolled-back transaction on replica A publishes nothing to replica B", async () => {
    const { orgId, owner } = await orgWith("member");
    const s = await streamOn(b, orgId, owner);
    const me = acctTopic(owner.id);
    await expect(
      kernelTransaction(a, async () => {
        hintsA.publishAfterCommit([me], { kind: "inbox" });
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    await hintsA.publish([me], { kind: "requests" });
    await s.until((m) => hintsIn(m).length >= 1, 10_000, "the committed hint");
    expect(hintsIn(s.messages)).toEqual(['{"kind":"requests"}']);
  });

  it("a logout through replica A ends the stream on replica B", async () => {
    const { orgId, who } = await orgWith("member");
    const s = await streamOn(b, orgId, who);
    const out = await who.req({ method: "POST", url: "/api/v1/auth/logout" });
    expect(out.statusCode).toBe(204);
    await ended(s);
    expect(errorsIn(s.messages)).toEqual([{ code: "auth.session_revoked" }]);
  });

  it("a member removed through replica A loses the stream on replica B", async () => {
    const { orgId, owner, who } = await orgWith("member");
    const sessions = b.app.get(SessionService);
    const readSession = sessions.get.bind(sessions);
    let releaseRecheck!: () => void;
    const removed = new Promise<void>((resolve) => {
      releaseRecheck = resolve;
    });
    // Let the stream open, then check the credential after removal commits. A recheck spanning
    // the commit can see a valid session followed by a missing membership and close with org.not_found.
    const read = vi
      .spyOn(sessions, "get")
      .mockImplementation(async (sessionId) => {
        await removed;
        return readSession(sessionId);
      })
      .mockImplementationOnce(readSession);
    try {
      const s = await streamOn(b, orgId, who);
      const del = await owner.req({
        method: "DELETE",
        url: `/api/v1/orgs/${orgId}/members/${who.id}`,
      });
      expect(del.statusCode).toBe(204);
      releaseRecheck();
      await ended(s);
      expect(errorsIn(s.messages)).toEqual([{ code: "auth.session_revoked" }]);
    } finally {
      releaseRecheck();
      read.mockRestore();
    }
  });

  it("an admin demoted through replica A stops getting admin hints on replica B", async () => {
    const { orgId, owner, who } = await orgWith("admin");
    const s = await streamOn(b, orgId, who);
    const adminTopic = orgRoleTopic(orgId, "admin");
    await probe(s, adminTopic, acctTopic(who.id));
    expect(hintsIn(s.messages)).toEqual(['{"kind":"inbox"}', '{"kind":"requests"}']);
    const patch = await owner.req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/members/${who.id}`,
      payload: { role: "member" },
    });
    expect(patch.statusCode).toBe(200);
    // the member topic keeps delivering; the admin topic stops once the recheck has run
    await waitFor(
      async () => Number((await redis.pubsub("NUMSUB", `cap:kernel:${adminTopic}`))[1]) === 0,
      10_000,
      "admin topic dropped",
    );
    const from = s.messages.length;
    await probe(s, adminTopic, orgRoleTopic(orgId, "member"));
    expect(hintsIn(s.messages.slice(from))).toEqual(['{"kind":"requests"}']);
  });

  it("the per-account cap counts one replica: eight streams on each stay open", async () => {
    const { orgId, owner } = await orgWith("member");
    const onA: SseClient[] = [];
    const onB: SseClient[] = [];
    for (let i = 0; i < 8; i++) {
      onA.push(await streamOn(a, orgId, owner));
      onB.push(await streamOn(b, orgId, owner));
    }
    expect(a.app.get(MeStreams).countOf(owner.id)).toBe(8);
    expect(b.app.get(MeStreams).countOf(owner.id)).toBe(8);
    await hintsA.publish([acctTopic(owner.id)], { kind: "inbox" });
    for (const s of [...onA, ...onB]) {
      await s.until((m) => hintsIn(m).length >= 1, 10_000, "hint on every stream");
    }
    // a ninth on A supersedes A's oldest only
    await streamOn(a, orgId, owner);
    const oldestA = onA[0] as SseClient;
    await ended(oldestA);
    expect(oldestA.messages.some((m) => m.event === "closed")).toBe(true);
    expect(b.app.get(MeStreams).countOf(owner.id)).toBe(8);
    expect((onB[0] as SseClient).messages.some((m) => m.event === "closed")).toBe(false);
  });

  it("a worker-only replica publishes hints but holds no stream machinery", async () => {
    const { orgId, owner } = await orgWith("member");
    const worker = await startKernel(
      runConfig({ pg: pgc.url, redis: rdc.url }, { roles: ["worker"] }),
    );
    try {
      expect(() => worker.app.get(MeStreams)).toThrow();
      expect(() => worker.app.get(MeStreamAccess)).toThrow();
      const s = await streamOn(b, orgId, owner);
      await worker.app.get(InvalidationHints).publish([acctTopic(owner.id)], { kind: "inbox" });
      await s.until((m) => hintsIn(m).length >= 1, 10_000, "the worker's hint");
      expect(hintsIn(s.messages)).toEqual(['{"kind":"inbox"}']);
    } finally {
      await worker.close();
    }
  });
});
