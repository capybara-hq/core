import { fileURLToPath } from "node:url";
import {
  createDualReplicaHarness,
  type FakeChannelServer,
  type Harness,
  fakeDirectoryMember as person,
  startFakeChannelServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DIRECTORY_SCAN_JOB } from "../../src/orgs/directory-sync.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { PW, sleep, waitFor } from "../helpers/runs.js";

/**
 * 双副本：两个副本几乎同时各收到一次手动同步（两个不同的 job id），同一 (组织, 插件) 同时只跑一轮同步——
 * 后到的任务在锁被占时记下脏标记后结束；持有者跑完后取走标记补一轮（changed），成员只加入一次。
 */

const DIR_MINI = fileURLToPath(new URL("../fixtures/plugins/dir-mini/index.ts", import.meta.url));

let pgc: TestContainer;
let rdc: TestContainer;
let fd: FakeChannelServer;
let h: Harness | undefined;
let raw: ReturnType<typeof createDb> | undefined;
let queue: Queue | undefined;
/**
 * The client the queue above uses. A queue given a client does not close it, so afterAll quits it
 * before Redis stops: an open client without an error listener reports "[ioredis] Unhandled error
 * event" on every reconnect, which can land after Vitest tore the worker down.
 */
let queueConn: Redis | undefined;

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  fd = await startFakeChannelServer();
});

afterAll(async () => {
  await queue?.close();
  await queueConn?.quit();
  await raw?.destroy();
  await h?.stop();
  await fd?.stop();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

type Json = Record<string, unknown>;

describe("通讯录同步（双副本）", () => {
  it("两个副本同时触发：同时只跑一轮，被锁挡掉的那次在持有者跑完后补一轮", async () => {
    h = await createDualReplicaHarness({
      extensions: [MODEL_FAKE, DIR_MINI],
      pgUrl: pgc.url,
      redisUrl: rdc.url,
      config: { auth: { cookieSecure: false } },
      // The real hourly scan would add a scheduled sync of this org at the top of the hour,
      // beside the syncs the test counts (see directory-sync.test.ts).
      stoppedCrons: [DIRECTORY_SCAN_JOB],
    });
    const harness = h;
    expect(harness.replicas.map((r) => r.stoppedCrons)).toEqual([
      [DIRECTORY_SCAN_JOB],
      [DIRECTORY_SCAN_JOB],
    ]);
    raw = createDb(harness.dbUrl, 3);
    const db: KernelSchemaDb = kernelDb(raw);
    queueConn = new Redis(rdc.url, { maxRetriesPerRequest: null });
    queue = new Queue(MAINTENANCE_QUEUE_NAME, { connection: queueConn });

    let cookie = "";
    const call = async (method: string, path: string, body?: unknown, replica?: 0 | 1) => {
      const request =
        replica === undefined
          ? harness.request.bind(harness)
          : harness.requestTo.bind(harness, replica);
      const res = await request(path, {
        method,
        headers: {
          "x-capybara-csrf": "1",
          ...(cookie !== "" && { cookie }),
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (path === "/api/v1/auth/login") {
        cookie = res.headers
          .getSetCookie()
          .map((c) => c.split(";")[0])
          .join("; ");
      }
      return {
        status: res.status,
        replica: res.replica,
        json: (text === "" ? {} : JSON.parse(text)) as Json,
      };
    };

    await accountsFor(db).createLocal({
      login: "owner",
      password: PW,
      displayName: "O",
      superAdmin: true,
    });
    expect(
      (await call("POST", "/api/v1/auth/login", { login: "owner", password: PW })).status,
    ).toBe(200);
    const org = await call("POST", "/api/v1/orgs", { name: "Acme" });
    const orgId = (org.json.org as { id: string }).id;
    const book = fd.book("dual");
    book.members = [person("d-1"), person("d-2")];
    let release = () => {};
    book.hold = new Promise<void>((r) => {
      release = r;
    });
    const en = await call("PUT", `/api/v1/orgs/${orgId}/extensions/dir-mini`, { enabled: true });
    expect(en.status).toBe(200);
    // the org's copy of the overridable directoryUrl points at its book
    const copy = await call("PUT", `/api/v1/orgs/${orgId}/extensions/dir-mini/overrides`, {
      values: { directoryUrl: book.url },
    });
    expect(copy.status, JSON.stringify(copy.json)).toBe(200);

    const path = `/api/v1/orgs/${orgId}/extensions/dir-mini/directory/sync`;
    const a = await call("POST", path);
    const b = await call("POST", path);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(new Set([a.replica, b.replica])).toEqual(new Set([0, 1]));
    const ids = [a.json.jobId as string, b.json.jobId as string];
    expect(ids[0]).not.toBe(ids[1]);

    // 第一轮挂在第一页（持有锁）期间，另一个任务执行完毕且没有开始第二轮
    await waitFor(async () => book.starts() === 1, 15_000, "first sync started");
    const completed = async (id: string) => (await queue?.getJobState(id)) === "completed";
    const other = await waitFor(
      async () => {
        for (const id of ids) if (await completed(id)) return id;
        return undefined;
      },
      15_000,
      "second job finished while the first holds the lock",
    );
    expect(other).toBeDefined();
    expect(book.starts()).toBe(1);

    release();
    await waitFor(
      async () => (await completed(ids[0] as string)) && (await completed(ids[1] as string)),
      15_000,
      "both jobs completed",
    );
    // 被锁挡掉的那次记了脏标记：持有者跑完后补一轮（changed），而且只补一轮
    const syncedRows = () =>
      db
        .selectFrom("audit_events")
        .select("detail")
        .where("org_id", "=", orgId)
        .where("action", "=", "org.directory.synced")
        .orderBy("id")
        .execute();
    const synced = await waitFor(
      async () => {
        const rows = await syncedRows();
        return rows.length === 2 ? rows : undefined;
      },
      15_000,
      "rerun after lock contention",
    );
    // Ruling A32：持锁期间来过变更（脏标记）→ 第一轮只加人、按不完整审计，移除留给补跑
    expect(synced[0]?.detail).toMatchObject({
      trigger: "manual",
      added: 2,
      partial: true,
      partialReason: "changed_during_sync",
    });
    expect(synced[1]?.detail).toMatchObject({ trigger: "changed", added: 0, partial: false });
    await sleep(500);
    expect(book.starts()).toBe(2);
    expect(await syncedRows()).toHaveLength(2);
    const rows = await db
      .selectFrom("memberships")
      .select("source")
      .where("org_id", "=", orgId)
      .where("source", "=", "directory:dir-mini")
      .execute();
    expect(rows).toHaveLength(2);

    const statusPath = path.replace(/\/sync$/, "");
    const previous = await call("GET", statusPath, undefined, 1);
    expect(previous.status).toBe(200);
    expect(previous.json).toMatchObject({ availability: "ready", state: { people: 2 } });
    const policyPath = "/api/v1/admin/capability-availability/directory/dir-mini";
    let resumedStatus: number;
    await queue.pause();
    try {
      book.members = [person("new-after-pause")];
      const pending = await call("POST", path, undefined, 1);
      expect(pending.status).toBe(202);
      expect(await queue.getJobState(pending.json.jobId as string)).toBe("waiting");
      const paused = await call("PUT", policyPath, { enabled: false }, 0);
      expect(paused.status).toBe(200);
      await queue.resume();
      await waitFor(() => completed(pending.json.jobId as string), 15_000, "queued sync settled");

      expect(book.starts()).toBe(2);
      const pausedStatus = await call("GET", statusPath, undefined, 1);
      expect(pausedStatus.status).toBe(200);
      expect(pausedStatus.json.availability).toBe("paused");
      expect(pausedStatus.json.state).toEqual(previous.json.state);
      expect(await syncedRows()).toHaveLength(2);
      const manual = await call("POST", path, undefined, 1);
      expect(manual.status).toBe(409);
      expect(manual.json).toMatchObject({ error: { code: "directory.paused" } });
    } finally {
      await queue.resume();
      resumedStatus = (await call("PUT", policyPath, { enabled: true }, 0)).status;
    }
    expect(resumedStatus).toBe(200);

    const members = () =>
      db
        .selectFrom("memberships")
        .select("account_id")
        .where("org_id", "=", orgId)
        .where("source", "=", "directory:dir-mini")
        .orderBy("account_id")
        .execute();
    const existing = await members();
    let releasePage = () => {};
    book.hold = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let enabledAfterPage: number;
    try {
      const running = await call("POST", path, undefined, 1);
      expect(running.status).toBe(202);
      const listing = await waitFor(
        async () => book.requests.filter(({ page }) => page === 0)[2],
        15_000,
        "directory provider is listing members",
      );
      const writer = listing.pid === harness.replicas[0].pid ? 1 : 0;
      expect(listing.pid).toBe(harness.replicas[1 - writer]?.pid);
      const paused = await call("PUT", policyPath, { enabled: false }, writer);
      expect(paused.status).toBe(200);
      releasePage();
      await waitFor(
        () => completed(running.json.jobId as string),
        15_000,
        "in-flight pause settled",
      );
      expect(await members()).toEqual(existing);
      expect((await call("GET", statusPath, undefined, 1)).json).toMatchObject({
        availability: "paused",
        state: { lastOutcome: "partial", lastErrorCode: "no_longer_eligible", people: 2 },
      });
      expect((await syncedRows()).at(-1)?.detail).toMatchObject({
        added: 0,
        removed: 0,
        partial: true,
      });
    } finally {
      releasePage();
      book.hold = null;
      enabledAfterPage = (await call("PUT", policyPath, { enabled: true }, 0)).status;
    }
    expect(enabledAfterPage).toBe(200);
    book.members = [person("d-1"), person("d-2"), person("new-after-pause")];
    const resumed = await call("POST", path, undefined, 1);
    expect(resumed.status).toBe(202);
    await waitFor(() => completed(resumed.json.jobId as string), 15_000, "directory sync resumed");
    expect(await members()).toHaveLength(3);
    expect((await call("GET", statusPath, undefined, 1)).json).toMatchObject({
      availability: "ready",
      state: { lastOutcome: "synced", people: 3 },
    });
  });
});
