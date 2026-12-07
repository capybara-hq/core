import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getQueueToken } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  BROWSER_FULL_ACCESS_KEY,
  type ClientKillExposureJobData,
  ClientKillJob,
  clientKillNotificationJobId,
} from "../../src/client/browser-kill.js";
import type { BrowserKillExposure } from "../../src/client/kill-exposure.js";
import {
  CLIENT_KILL_EXPOSURE_JOB,
  CLIENT_KILL_EXPOSURE_QUEUE,
  CLIENT_KILL_NOTIFICATION_JOB,
} from "../../src/client/kill-exposure-queue.js";
import { BrowserKillExposures } from "../../src/client/kill-exposures.service.js";
import { accountErasureBatch, accountResidual } from "../../src/erasure/account-batches.js";
import { eraseOrgBatch, orgResidual } from "../../src/erasure/org-batches.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import type { PermissionRevokeResult } from "../../src/extensions/permissions.schemas.js";
import type { RevisionIdentity } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { SharesService } from "../../src/shares/shares.service.js";
import { type OrgEnv, startOrgEnv } from "../catalog/org-env.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { seedLibraryFile } from "../helpers/library-files.js";
import { drainOutbox } from "../helpers/outbox.js";
import { createOrg, PW, type Req, startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { openSse, type SseClient } from "../helpers/sse.js";
import { importGrantedClientPlugin, type Person, signIn } from "./client-env.js";

/**
 * The browser kill switch (extension permission model plan task 1.5b) on two replicas sharing the
 * deployment (PostgreSQL, Redis, object store), enforced on every replica.
 * The revocation commits on replica A (api and worker); replica B (api only) drops the revocation
 * hint, so only the grant epoch reaches its permission lease. Revoking the revision's browser
 * full access:
 * - stops listing and delivering its client build at once on both replicas (the condition is in
 *   the query each read runs), so a reload never loads the revoked code;
 * - refuses its component's kernel bridge calls within 5 s on B, on the grant epoch alone;
 * - sends `event: client-kill` (bound to the plugin, digest, generation and builds) on the org UI
 *   streams of both replicas, from the fan-out A's worker publishes;
 * - writes `extension.browser_killed` in the deployment audit and in the org running the plugin,
 *   not in another org.
 */

const KILL = "cx-kill";

let env: OrgEnv;
let sibling: TestKernel;
let siblingDir: string;
let orgB: string;
let mem: Person;
let onB: Req;
let build: string;
let revision: RevisionIdentity;
let entry: string;
let streams: { a: SseClient; b: SseClient };
let dropped: MockInstance;
let outcome: PermissionRevokeResult;
let incidentToken: { id: string; token: string };
let incidentShareId: string;
let incidentAuditId: string;
let incidentAppSessionId: string;
let revokedAt: number;
let root: Person;
let platformStream: SseClient;
let orgBStream: SseClient;

const WHOLE = "cx-kill-whole";
const UP = "cx-kill-up";

const killReportsUrl = (name: string) => `/api/v1/admin/extension-permissions/${name}/kills`;

const personalToken = async (person: Person, name: string) => {
  const r = await person.req({
    method: "POST",
    url: "/api/v1/me/tokens",
    payload: { name },
  });
  expect([200, 201], r.body).toContain(r.statusCode);
  const { record, token } = r.json<{ record: { id: string }; token: string }>();
  return { id: record.id, token };
};

async function waitForKillReport(plugin: string) {
  await drainOutbox(env.k.app, { jobName: CLIENT_KILL_EXPOSURE_JOB });
  await waitFor(
    async () =>
      (await env.db
        .selectFrom("extension_kill_exposures")
        .select("id")
        .where("plugin", "=", plugin)
        .executeTakeFirst()) !== undefined,
  );
}

const shellRead = async (req: Req) => {
  const r = await req({ method: "GET", url: `/api/v1/orgs/${env.orgId}/ui/client` });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as {
    items: { plugin: string; entry: { url: string } | null }[];
    killed: string[];
  };
};
const shell = async (req: Req) => (await shellRead(req)).items;
const query = (req: Req, plugin = KILL, build?: string) =>
  req({
    method: "POST",
    url: `/api/v1/orgs/${env.orgId}/ui/query/${plugin}/board`,
    payload: { query: "items", locale: "en" },
    ...(build !== undefined && { headers: { "x-capybara-client-build": build } }),
  });
const errorCode = (r: { json(): unknown }) => (r.json() as { error: { code: string } }).error.code;

beforeAll(async () => {
  env = await startOrgEnv({});
  orgB = await createOrg(env.root, "B");
  mem = await signIn(env, "mem");
  root = await signIn(env, "root");
  ({ build, revision } = await importGrantedClientPlugin(env, KILL));
  // replica B: the same deployment, its own package cache
  siblingDir = await mkdtemp(join(tmpdir(), "kernel-browser-kill-sibling-"));
  const config = env.k.app.get(KernelConfigService).get();
  sibling = await startKernel(
    {
      ...config,
      roles: ["api"],
      extensionHost: { ...config.extensionHost, dir: siblingDir },
      http: { ...config.http, port: 0 },
    },
    { env: {} },
  );
  await waitFor(
    async () => sibling.app.get(ExtensionHost).current(KILL)?.version === revision.version,
    30_000,
    `${KILL} loaded on replica B`,
  );
  // the same session on B (sessions live in PostgreSQL)
  const cookies = Object.fromEntries(
    mem
      .cookie()
      .split("; ")
      .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]),
  );
  onB = asUser(sibling.http, cookieJar(cookies));
});

afterAll(async () => {
  streams?.a.close();
  streams?.b.close();
  platformStream?.close();
  orgBStream?.close();
  dropped?.mockRestore();
  await sibling?.close();
  await env?.stop();
  if (siblingDir) await rm(siblingDir, { recursive: true, force: true });
});

describe("browser kill switch across replicas", () => {
  it("serves the client code and its bridge on both replicas while browser full access serves", async () => {
    entry = (await shell(mem.req)).find((i) => i.plugin === KILL)?.entry?.url ?? "";
    expect(entry).not.toBe("");
    expect((await shell(onB)).find((i) => i.plugin === KILL)?.entry?.url).toBe(entry);
    for (const req of [mem.req, onB]) {
      expect((await req({ method: "GET", url: entry })).statusCode).toBe(200);
      const r = await query(req);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toEqual({ data: { ok: true } });
    }
  });

  it("a plugin with no instance on the replica: the bridge check allows, the call stays not found", async () => {
    // no lease: nothing of the plugin can be dispatched here, so allowing opens no path
    expect(
      await sibling.app.get(ExtensionHost).checkRevisionKey("cx-absent", BROWSER_FULL_ACCESS_KEY),
    ).toBe(true);
    const r = await query(onB, "cx-absent");
    expect(r.statusCode).toBe(404);
    expect(errorCode(r)).toBe("ui.query_not_found");
  });

  it("revokes browser full access with open streams on both replicas and the hint dropped on B", async () => {
    const url = (port: number | undefined) =>
      `http://127.0.0.1:${port}/api/v1/orgs/${env.orgId}/ui/stream`;
    // each stream subscribed to the org's topic before it answered
    streams = {
      a: await openSse(url(env.k.port), { cookie: mem.cookie() }),
      b: await openSse(url(sibling.port), { cookie: mem.cookie() }),
    };
    // the platform stream (a super admin's) and the stream of org B, where the plugin is off
    platformStream = await openSse(`http://127.0.0.1:${sibling.port}/api/v1/admin/ui/stream`, {
      cookie: root.cookie(),
    });
    orgBStream = await openSse(`http://127.0.0.1:${sibling.port}/api/v1/orgs/${orgB}/ui/stream`, {
      cookie: root.cookie(),
    });
    expect([streams.a.status, streams.b.status, platformStream.status, orgBStream.status]).toEqual([
      200, 200, 200, 200,
    ]);
    // whenever the hint reaches B, B ignores it: only the grant epoch can refuse there
    dropped = vi
      .spyOn(sibling.app.get(ExtensionHost), "fenceRevocation")
      .mockResolvedValue(undefined);
    incidentToken = await personalToken(mem, "Incident fixture");
    const fileId = await seedLibraryFile(
      env.k.app,
      env.orgId,
      env.memId,
      {
        name: "incident.txt",
        contentType: "text/plain",
        bytes: Buffer.from("incident fixture"),
      },
      { status: "ready" },
    );
    const shared = await mem.req({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/files/${fileId}/shares`,
      payload: { audience: "internal", expiresInDays: null },
    });
    expect(shared.statusCode, shared.body).toBe(201);
    incidentShareId = shared.json<{ share: { id: string } }>().share.id;
    const session = await env.db
      .selectFrom("sessions")
      .select("id")
      .where("account_id", "=", env.memId)
      .orderBy("created_at", "desc")
      .executeTakeFirstOrThrow();
    incidentAppSessionId = session.id;
    await env.db
      .insertInto("audit_events")
      .values({
        actor_account_id: env.memId,
        action: "auth.app_signed_in",
        detail: JSON.stringify({ sessionId: session.id, name: "fixture app" }),
      })
      .execute();
    await withOrgScope(env.orgId, async () => {
      const event = await env.db
        .insertInto("audit_events")
        .values({
          org_id: env.orgId,
          actor_account_id: env.memId,
          action: "org.settings_updated",
          detail: JSON.stringify({ privateValue: "Not incident evidence" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      incidentAuditId = String(event.id);
    });
    const response = await root.req({
      method: "POST",
      url: `/api/v1/admin/extension-permissions/${KILL}/revoke`,
      payload: {
        revision: { version: revision.version, sha512: revision.sha512 },
        keys: [BROWSER_FULL_ACCESS_KEY],
        suspectedCompromise: true,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    outcome = response.json<PermissionRevokeResult>();
    revokedAt = performance.now();
    expect(outcome.withdrawn).toEqual([BROWSER_FULL_ACCESS_KEY]);
  });

  it("stops listing and delivering the killed build at once on both replicas", async () => {
    for (const req of [mem.req, onB]) {
      const read = await shellRead(req);
      expect(read.items.map((i) => i.plugin)).not.toContain(KILL);
      // named killed, so a page still running it reloads (an upgrade only gets a notice)
      expect(read.killed).toContain(build);
      expect((await req({ method: "GET", url: entry })).statusCode).toBe(404);
    }
  });

  it("refuses the bridge within 5 s on the sibling that dropped the hint", async () => {
    await expect
      .poll(async () => (await query(onB)).statusCode, { timeout: 5_000, interval: 50 })
      .toBe(404);
    expect(performance.now() - revokedAt).toBeLessThan(5_000);
    expect(errorCode(await query(onB))).toBe("ui.query_not_found");
    expect((await query(mem.req)).statusCode).toBe(404);
  });

  it("sends event: client-kill on the org streams of both replicas", async () => {
    await drainOutbox(env.k.app, { jobName: CLIENT_KILL_NOTIFICATION_JOB });
    const expected = {
      plugin: KILL,
      sha512: revision.sha512,
      generation: outcome.grant.generation,
      builds: [build],
    };
    for (const stream of [streams.a, streams.b, platformStream]) {
      await stream.until(
        (ms) => ms.some((m) => m.event === "client-kill"),
        10_000,
        "event: client-kill",
      );
      const frame = stream.messages.find((m) => m.event === "client-kill");
      expect(JSON.parse(frame?.data ?? "{}")).toEqual(expected);
    }
    // the job publishes to every org topic before the platform one: org B's would be there now
    expect(orgBStream.messages.some((m) => m.event === "client-kill")).toBe(false);
  });

  it("audits the kill in the deployment and in the org running the plugin, not in another org", async () => {
    const rows = await asPlatform("read the browser kill audit across organizations", () =>
      env.db
        .selectFrom("audit_events")
        .select(["org_id", "detail"])
        .where("action", "=", "extension.browser_killed")
        .execute(),
    );
    expect(rows.map((r) => r.org_id ?? "deployment").sort()).toEqual(
      [env.orgId, "deployment"].sort(),
    );
    expect(rows.some((r) => r.org_id === orgB)).toBe(false);
    expect(rows.find((r) => r.org_id === env.orgId)?.detail).toMatchObject({
      plugin: KILL,
      sha512: revision.sha512,
      generation: outcome.grant.generation,
      keys: [BROWSER_FULL_ACCESS_KEY],
      via: "platform",
      suspectedCompromise: true,
    });
  });

  it("records exact build evidence once and projects it to the receiving org", async () => {
    await waitForKillReport(KILL);
    const list = await root.req({ method: "GET", url: killReportsUrl(KILL) });
    expect(list.statusCode, list.body).toBe(200);
    const { kills } = list.json<{ kills: { id: string }[] }>();
    expect(kills).toEqual([
      expect.objectContaining({
        plugin: KILL,
        sha512: revision.sha512,
        generation: outcome.grant.generation,
        suspectedCompromise: true,
        builds: [build],
      }),
    ]);
    const killId = kills[0]?.id;
    if (killId === undefined) throw new Error("No browser kill report was recorded");
    const url = `${killReportsUrl(KILL)}/${killId}`;
    const detail = await root.req({ method: "GET", url });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({
      id: killId,
      affectedOrgIds: [env.orgId],
      people: [{ accountId: env.memId, evidence: "loaded", name: expect.any(String) }],
      tokens: [{ id: incidentToken.id, accountId: env.memId }],
      appSessions: [{ id: incidentAppSessionId, accountId: env.memId }],
      shares: [
        { id: incidentShareId, accountId: env.memId, orgId: env.orgId, name: "incident.txt" },
      ],
      auditEvents: [{ id: incidentAuditId, accountId: env.memId, orgId: env.orgId }],
    });
    expect(detail.body).not.toContain(incidentToken.token);
    expect(detail.body).not.toContain("Not incident evidence");
    expect((await env.boss({ method: "GET", url })).statusCode).toBe(403);
    const adminToken = await personalToken(root, "Read-only incident access");
    expect(
      (
        await env.k.http.inject({
          method: "GET",
          url,
          headers: { authorization: `Bearer ${adminToken.token}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await root.req({
          method: "GET",
          url: `${killReportsUrl(WHOLE)}/${killId}`,
        })
      ).statusCode,
    ).toBe(404);
    const tool = env.k.app.get(PlatformOperations).get("extensions.kill-exposure");
    if (tool === null) throw new Error("No Platform kill report operation was registered");
    const ctx = {
      actorAccountId: env.rootId,
      orgId: env.orgId,
      agentId: "agent",
      conversationId: "conversation",
      runId: null,
      signal: new AbortController().signal,
    };
    expect(tool.authz).toEqual({ superAdmin: true });
    const projected = await tool.run({ name: KILL, killId }, ctx);
    expect(projected).toMatchObject({
      people: [{ accountId: env.memId, evidence: "loaded" }],
      shares: [{ id: incidentShareId, orgId: env.orgId }],
    });
    expect(projected).not.toHaveProperty("tokens");
    expect(projected).not.toHaveProperty("appSessions");
    expect(projected).not.toHaveProperty("auditEvents");
    await expect(tool.run({ name: KILL, killId }, { ...ctx, orgId: orgB })).rejects.toMatchObject({
      code: "extension.not_found",
    });

    const exposures = env.k.app.get(BrowserKillExposures);
    await exposures.record({
      ...revision,
      generation: outcome.grant.generation,
      affectedOrgIds: [],
      windowStart: new Date().toISOString(),
      windowEnd: new Date().toISOString(),
      builds: [],
      loadedAccountIds: [],
      activity: [],
    });
    expect((await root.req({ method: "GET", url: killReportsUrl(KILL) })).json()).toEqual({
      kills,
    });
    const audit = await asPlatform("Verify report audit projections", () =>
      env.db
        .selectFrom("audit_events")
        .select(["org_id", "detail"])
        .where("action", "=", "extension.browser_kill_exposure")
        .where("target", "=", KILL)
        .execute(),
    );
    expect(audit).toHaveLength(2);
    expect(audit.find(({ org_id }) => org_id === null)?.detail).toMatchObject({
      reportId: killId,
      accountCount: 1,
      tokenCount: 1,
    });
    expect(audit.find(({ org_id }) => org_id === env.orgId)?.detail).toEqual({
      via: "platform",
      deploymentEventId: expect.any(String),
      accountIds: [env.memId],
      accountCount: 1,
      shareIds: [incidentShareId],
      shareCount: 1,
    });
  });

  it("revoking the whole grant refuses the bridge within 5 s and stops serving the build", async () => {
    const whole = await importGrantedClientPlugin(env, WHOLE);
    await waitFor(
      async () => sibling.app.get(ExtensionHost).current(WHOLE)?.version === "1.0.0",
      30_000,
      `${WHOLE} loaded on replica B`,
    );
    expect((await query(onB, WHOLE)).statusCode).toBe(200);
    for (const [accountId, orgId] of [
      [env.memId, env.orgId],
      [env.rootId, orgB],
    ] as const) {
      await env.db
        .updateTable("sessions")
        .set({ current_org_id: orgId, last_used_at: sql<Date>`now()` })
        .where("account_id", "=", accountId)
        .execute();
    }
    const grants = await env.db
      .selectFrom("extension_revision_grants")
      .select("generation")
      .where("plugin", "=", WHOLE)
      .executeTakeFirstOrThrow();
    await asPlatform("Set up a named grant covering one switched-off org", async () => {
      await env.db.transaction().execute(async (tx) => {
        await tx
          .updateTable("extension_revision_grants")
          .set({ approval_scope: "named" })
          .where("plugin", "=", WHOLE)
          .where("generation", "=", grants.generation)
          .execute();
        await tx
          .insertInto("extension_revision_grant_orgs")
          .values(
            [env.orgId, orgB].map((orgId) => ({
              plugin: WHOLE,
              version: whole.revision.version,
              sha512: whole.revision.sha512,
              generation: grants.generation,
              org_id: orgId,
            })),
          )
          .execute();
      });
    });
    const exposedToken = await personalToken(mem, "In the activity window");
    await env.db
      .updateTable("api_tokens")
      .set({ created_at: new Date(0) })
      .where("id", "=", incidentToken.id)
      .execute();
    const exposureJobId = `exposure-v1-client-kill-${WHOLE}-${whole.revision.sha512.slice(0, 32)}-${grants.generation}`;
    const worker = env.k.app.get(ClientKillJob);
    const run = worker.runExposure.bind(worker);
    let captured: ClientKillExposureJobData | undefined;
    let resume!: () => void;
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const paused = vi.spyOn(worker, "runExposure").mockImplementation(async (data) => {
      const row = await env.db
        .selectFrom("extension_kill_snapshots")
        .select("evidence")
        .where("id", "=", data.snapshotId)
        .executeTakeFirst();
      if (row?.evidence.plugin === WHOLE && captured === undefined) {
        captured = data;
        await released;
      }
      await run(data);
    });
    try {
      await env.k.app.get(ExtensionRevocations).revoke(whole.revision, { accountId: env.rootId });
      const startedAt = performance.now();
      expect((await shell(onB)).map((i) => i.plugin)).not.toContain(WHOLE);
      await expect
        .poll(async () => (await query(onB, WHOLE)).statusCode, { timeout: 5_000, interval: 50 })
        .toBe(404);
      expect(performance.now() - startedAt).toBeLessThan(5_000);
      await drainOutbox(env.k.app, { jobName: CLIENT_KILL_EXPOSURE_JOB });
      const job = await waitFor(async () => captured ?? false);
      const queue = env.k.app.get<Queue>(getQueueToken(CLIENT_KILL_EXPOSURE_QUEUE));
      expect((await queue.getJob(exposureJobId))?.data).toEqual(job);
      expect(Object.keys(job)).toEqual(["snapshotId"]);
      const { evidence: snapshot } = await env.db
        .selectFrom("extension_kill_snapshots")
        .select("evidence")
        .where("id", "=", job.snapshotId)
        .executeTakeFirstOrThrow();
      expect(snapshot.affectedOrgIds).toEqual([env.orgId]);
      expect(snapshot.activity).toEqual([{ accountId: env.memId, orgId: env.orgId }]);
      const afterKill = await personalToken(mem, "After the kill");
      await env.db
        .updateTable("api_tokens")
        .set({ created_at: new Date(Date.parse(snapshot.windowEnd) + 1_000) })
        .where("id", "=", afterKill.id)
        .execute();
      await env.db
        .updateTable("sessions")
        .set({
          current_org_id: orgB,
          last_used_at: new Date(Date.parse(snapshot.windowEnd) + 1_000),
        })
        .where("account_id", "=", env.memId)
        .execute();
      await asPlatform("Simulate audit expiration before the exposure job runs", () =>
        env.db
          .deleteFrom("audit_events")
          .where("action", "=", "extension.browser_killed")
          .where("target", "=", WHOLE)
          .execute(),
      );
    } finally {
      resume();
      paused.mockRestore();
    }
    await waitForKillReport(WHOLE);
    const row = await env.db
      .selectFrom("extension_kill_exposures")
      .select("report")
      .where("plugin", "=", WHOLE)
      .executeTakeFirstOrThrow();
    expect(row.report.affectedOrgIds).toEqual([env.orgId]);
    expect(row.report.people).toEqual([{ accountId: env.memId, evidence: "active" }]);
    expect(row.report.tokens).toEqual([{ id: exposedToken.id, accountId: env.memId }]);
    await waitFor(async () => {
      const pending = await env.db
        .selectFrom("extension_kill_snapshots")
        .select("id")
        .where(sql<boolean>`evidence->>'plugin' = ${WHOLE}`)
        .executeTakeFirst();
      return pending === undefined;
    });
  });

  it("combines frozen load and platform activity evidence across concurrent consumers", async () => {
    const earliest = new Date(0);
    const db = env.db;
    await db
      .updateTable("sessions")
      .set({ current_org_id: orgB, last_used_at: sql<Date>`now()` })
      .where("account_id", "in", [env.rootId, env.bossId])
      .execute();
    const generation = outcome.grant.generation + 50;
    const captured = {
      ...revision,
      generation,
      affectedOrgIds: [env.orgId],
      windowStart: earliest.toISOString(),
      windowEnd: new Date().toISOString(),
      builds: [build],
      loadedAccountIds: [env.memId],
      activity: [{ accountId: env.rootId, orgId: null }],
    };
    const exposures = env.k.app.get(BrowserKillExposures);
    await Promise.all([exposures.record(captured), exposures.record(captured)]);
    const row = await db
      .selectFrom("extension_kill_exposures")
      .select(["report", "window_start"])
      .where("plugin", "=", KILL)
      .where("generation", "=", generation)
      .executeTakeFirstOrThrow();
    expect(row.window_start).toEqual(earliest);
    const audits = await asPlatform("Verify only one report's deployment audit was inserted", () =>
      db
        .selectFrom("audit_events")
        .select("id")
        .where("org_id", "is", null)
        .where("action", "=", "extension.browser_kill_exposure")
        .where("target", "=", KILL)
        .execute(),
    );
    expect(audits).toHaveLength(2);
    expect(row.report.people).toEqual(
      [
        { accountId: env.memId, evidence: "loaded" },
        { accountId: env.rootId, evidence: "active" },
      ].sort((a, b) => a.accountId.localeCompare(b.accountId)),
    );
  });

  it("projects shares without exposing former authors to either receiving org", async () => {
    const date = new Date();
    const shareForB = randomUUID();
    const { id } = await env.db
      .insertInto("extension_kill_exposures")
      .values({
        ...revision,
        generation: outcome.grant.generation + 60,
        builds: [build],
        window_start: date,
        window_end: date,
        report: JSON.stringify({
          affectedOrgIds: [env.orgId, orgB],
          people: [{ accountId: env.memId, evidence: "loaded" }],
          tokens: [],
          appSessions: [],
          auditEvents: [],
          shares: [
            { id: incidentShareId, orgId: env.orgId, accountId: env.memId },
            { id: shareForB, orgId: orgB, accountId: env.memId },
          ],
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const exposures = env.k.app.get(BrowserKillExposures);
    expect(await exposures.detail(KILL, id, { orgId: env.orgId })).toMatchObject({
      people: [{ accountId: env.memId, evidence: "loaded" }],
      shares: [{ id: incidentShareId, orgId: env.orgId }],
    });
    const projected = await exposures.detail(KILL, id, { orgId: orgB });
    expect(projected.people).toEqual([]);
    expect(projected.shares).toEqual([{ id: shareForB, orgId: orgB }]);
    expect(JSON.stringify(projected)).not.toContain(env.memId);
  });

  it("delivers a kill notification after erasure removes its queued report snapshot", async () => {
    const db = env.db;
    const accountId = randomUUID();
    const orgId = randomUUID();
    await db
      .insertInto("accounts")
      .values({ id: accountId, display_name: "Erase pending" })
      .execute();
    await db.insertInto("orgs").values({ id: orgId, slug: orgId, name: "Erase pending" }).execute();
    const at = new Date().toISOString();
    const generation = outcome.grant.generation + 70;
    const { id: snapshotId } = await db
      .insertInto("extension_kill_snapshots")
      .values({
        evidence: JSON.stringify({
          ...revision,
          generation,
          affectedOrgIds: [orgId],
          builds: [build],
          windowStart: at,
          windowEnd: at,
          loadedAccountIds: [accountId],
          activity: [{ accountId, orgId }],
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const notification = { ...revision, generation, builds: [build] };
    const notificationId = clientKillNotificationJobId(notification);
    const jobId = `erase-pending-${snapshotId}`;
    const worker = env.k.app.get(ClientKillJob);
    const run = worker.runExposure.bind(worker);
    let started = false;
    let completed = false;
    let resume!: () => void;
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const paused = vi.spyOn(worker, "runExposure").mockImplementation(async (data) => {
      if (data.snapshotId !== snapshotId) return run(data);
      expect(data).toEqual({ snapshotId });
      started = true;
      await released;
      await run(data);
      completed = true;
    });
    const notify = worker.runNotification.bind(worker);
    const delayedNotification = vi
      .spyOn(worker, "runNotification")
      .mockImplementation(async (data) => {
        if (clientKillNotificationJobId(data) === notificationId) await released;
        await notify(data);
      });
    try {
      await asPlatform("Queue and retain an opaque reference to the pending snapshot", () =>
        db
          .insertInto("outbox")
          .values([
            {
              queue: CLIENT_KILL_EXPOSURE_QUEUE,
              job_name: CLIENT_KILL_EXPOSURE_JOB,
              job_id: jobId,
              data: JSON.stringify({ snapshotId }),
            },
            {
              queue: CLIENT_KILL_EXPOSURE_QUEUE,
              job_name: CLIENT_KILL_EXPOSURE_JOB,
              job_id: `${jobId}-dead`,
              data: JSON.stringify({ snapshotId }),
              dead_at: new Date(),
            },
          ])
          .execute(),
      );
      await drainOutbox(env.k.app, { jobId });
      await waitFor(async () => started);
      const queue = env.k.app.get<Queue>(getQueueToken(CLIENT_KILL_EXPOSURE_QUEUE));
      expect((await queue.getJob(jobId))?.data).toEqual({ snapshotId });
      // Queue both obligations before erasing the evidence they might otherwise read.
      await asPlatform("Queue the independent notification and record its audience", () =>
        db.transaction().execute(async (tx) => {
          await tx
            .insertInto("extension_kill_notification_orgs")
            .values([
              { job_id: notificationId, org_id: orgId },
              { job_id: notificationId, org_id: env.orgId },
            ])
            .execute();
          await tx
            .insertInto("outbox")
            .values({
              queue: CLIENT_KILL_EXPOSURE_QUEUE,
              job_name: CLIENT_KILL_NOTIFICATION_JOB,
              job_id: notificationId,
              data: JSON.stringify(notification),
            })
            .execute();
        }),
      );
      await drainOutbox(env.k.app, { jobId: notificationId });
      expect((await queue.getJob(notificationId))?.data).toEqual(notification);

      await db
        .updateTable("accounts")
        .set({ erasure_requested: true, status: "disabled" })
        .where("id", "=", accountId)
        .execute();
      await db
        .updateTable("orgs")
        .set({ deleted_at: new Date() })
        .where("id", "=", orgId)
        .execute();
      await asPlatform("Erase pending report evidence for the account", async () => {
        expect(await accountResidual(db, accountId)).toBe(
          "account-reference-extension_kill_exposures",
        );
        expect(
          await db.transaction().execute((tx) => accountErasureBatch(tx, accountId, null)),
        ).toEqual({ removed: 1 });
        expect(await accountResidual(db, accountId)).toBeUndefined();
      });
      await withOrgScope(orgId, async () => {
        expect(await orgResidual(db, orgId)).toBe("extension_kill_exposures");
        expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "rows"))).toEqual({
          removed: 1,
        });
        expect(await orgResidual(db, orgId)).toBe("extension_kill_notification_orgs");
        expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "rows"))).toEqual({
          removed: 1,
        });
        expect(await orgResidual(db, orgId)).toBeUndefined();
      });
      expect(
        await db
          .selectFrom("extension_kill_snapshots")
          .select("id")
          .where("id", "=", snapshotId)
          .executeTakeFirst(),
      ).toBeUndefined();
      expect(
        (
          await asPlatform("Read the retained outbox job payload", () =>
            db
              .selectFrom("outbox")
              .select("data")
              .where("job_id", "=", `${jobId}-dead`)
              .executeTakeFirstOrThrow(),
          )
        ).data,
      ).toEqual({ snapshotId });
      resume();
      await waitFor(async () => completed);
      for (const stream of [platformStream, streams.b]) {
        const matches = (frame: SseClient["messages"][number]) =>
          frame.event === "client-kill" && JSON.parse(frame.data ?? "{}").generation === generation;
        await stream.until((frames) => frames.some(matches), 10_000, "independent browser kill");
        const frame = stream.messages.find(matches);
        expect(JSON.parse(frame?.data ?? "{}")).toEqual({
          plugin: KILL,
          sha512: revision.sha512,
          generation,
          builds: [build],
        });
      }

      expect(
        await db
          .selectFrom("extension_kill_exposures")
          .select("id")
          .where("plugin", "=", KILL)
          .where("generation", "=", generation)
          .executeTakeFirst(),
      ).toBeUndefined();
    } finally {
      resume();
      paused.mockRestore();
      delayedNotification.mockRestore();
    }
  });

  it("refuses a killed build's calls while another build of the plugin serves", async () => {
    const x = await importGrantedClientPlugin(env, UP);
    const y = await importGrantedClientPlugin(env, UP, "2.0.0");
    expect(env.k.app.get(ExtensionHost).current(UP)?.sha256).toBe(y.build);
    // a page still running build X: allowed while X's grant serves
    expect((await query(mem.req, UP, x.build)).statusCode).toBe(200);
    await env.k.app
      .get(ExtensionRevocations)
      .revokeKeys(x.revision, [BROWSER_FULL_ACCESS_KEY], { accountId: env.rootId });
    // the serving instance (Y) still serves browser full access, X's page is refused
    expect(errorCode(await query(mem.req, UP, x.build))).toBe("ui.query_not_found");
    expect((await query(mem.req, UP, y.build)).statusCode).toBe(200);
    // a call without the build: every instance of the plugin here (only Y now) decides
    expect((await query(mem.req, UP)).statusCode).toBe(200);
    // a build the plugin has no package of is refused
    expect((await query(mem.req, UP, "0".repeat(64))).statusCode).toBe(404);
  });
});

it("contains only the selected incident evidence and signs out the account on both replicas", async () => {
  const selected = await personalToken(mem, "Exposed credential");
  const unrelated = await personalToken(mem, "Unrelated credential");
  const adminToken = await personalToken(root, "Containment must refuse this token");
  const [shareId, secondShareId] = [randomUUID(), randomUUID()].sort() as [string, string];
  const outsideShareId = randomUUID();
  const seedShare = (id: string, orgId: string) =>
    withOrgScope(orgId, async () => {
      await sql`INSERT INTO capybara.file_shares
      (id, org_id, code, file_id, created_by, audience, name, content_type, size)
      VALUES (${id}, ${orgId}, ${id}, ${randomUUID()}, ${env.rootId},
              'internal', 'sample.txt', 'text/plain', 1)`.execute(env.db);
    });

  await seedShare(shareId, orgB);
  await seedShare(secondShareId, orgB);
  await seedShare(outsideShareId, env.orgId);

  const report: BrowserKillExposure = {
    affectedOrgIds: [env.orgId, orgB],
    people: [
      { accountId: env.memId, evidence: "loaded" },
      { accountId: env.rootId, evidence: "active" },
    ],
    tokens: [{ id: selected.id, accountId: env.memId }],
    appSessions: [],
    shares: [shareId, secondShareId].map((id) => ({ id, accountId: env.rootId, orgId: orgB })),
    auditEvents: [],
  };
  const reportId = randomUUID();
  const path = (plugin = KILL, id = reportId) =>
    `/api/v1/admin/extension-permissions/${plugin}/kills/${id}/contain`;
  const payload = {
    reportId,
    accounts: [env.memId],
    tokens: [selected.id],
    shares: [shareId, secondShareId],
    embedNotBefore: true,
  };
  const contain = (url: string, body = payload) => root.req({ method: "POST", url, payload: body });
  const refuse = async (response: Awaited<ReturnType<typeof contain>>) => {
    expect(response.statusCode, response.body).toBe(400);
    expect(errorCode(response), response.body).toBe("extension.containment_outside_report");
  };
  const audits = () =>
    asPlatform("Read containment audit copies in the test deployment", () =>
      env.db
        .selectFrom("audit_events")
        .select(["org_id", "detail", "actor_account_id"])
        .where("action", "=", "extension.browser_kill_contained")
        .where("target", "=", KILL)
        .execute(),
    );
  const tokenOnSibling = (token: string) =>
    sibling.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${token}` },
    });
  const me = (req: Req) => req({ method: "GET", url: "/api/v1/me" });
  const shareRow = (id: string, orgId: string) =>
    withOrgScope(orgId, () =>
      env.db
        .selectFrom("file_shares")
        .select(["revoked_at", "revoked_by", "revoke_reason"])
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    );
  const shareAudits = () =>
    withOrgScope(orgB, () =>
      env.db
        .selectFrom("audit_events")
        .select("target")
        .where("org_id", "=", orgB)
        .where("action", "=", "share.revoked")
        .where("target", "in", [shareId, secondShareId])
        .orderBy("target")
        .execute(),
    );
  const live = async () => {
    expect((await me(onB)).statusCode).toBe(200);
    expect((await tokenOnSibling(selected.token)).statusCode).toBe(200);
    expect(await audits()).toEqual([]);
    expect(await shareAudits()).toEqual([]);
    for (const id of [shareId, secondShareId]) {
      expect((await shareRow(id, orgB)).revoked_at).toBeNull();
    }
    const row = await env.db
      .selectFrom("accounts")
      .select("credentials_not_before")
      .where("id", "=", env.memId)
      .executeTakeFirstOrThrow();
    expect(row.credentials_not_before).toBeNull();
  };
  await refuse(await contain(path()));
  const now = new Date();
  const otherReportId = randomUUID();
  const evidence = {
    plugin: KILL,
    version: revision.version,
    sha512: revision.sha512,
    generation: outcome.grant.generation + 10,
    builds: [build],
    window_start: now,
    window_end: now,
  };
  await env.db
    .insertInto("extension_kill_exposures")
    .values([
      { ...evidence, id: reportId, report: JSON.stringify(report) },
      {
        ...evidence,
        id: otherReportId,
        generation: evidence.generation + 1,
        report: JSON.stringify({ ...report, tokens: [] }),
      },
    ])
    .execute();

  await refuse(await contain(path(WHOLE)));
  await refuse(await contain(path(KILL, otherReportId)));
  await refuse(await contain(path(KILL, otherReportId), { ...payload, reportId: otherReportId }));
  await refuse(await contain(path(), { ...payload, accounts: [env.memId, env.bossId] }));
  await refuse(await contain(path(), { ...payload, tokens: [selected.id, unrelated.id] }));
  await refuse(await contain(path(), { ...payload, shares: [shareId, outsideShareId] }));
  const pat = await env.k.http.inject({
    method: "POST",
    url: path(),
    payload,
    headers: { authorization: `Bearer ${adminToken.token}` },
  });
  expect(pat.statusCode, pat.body).toBe(403);
  expect(errorCode(pat)).toBe("auth.session_required");
  expect((await mem.req({ method: "POST", url: path(), payload })).statusCode).toBe(403);
  expect((await env.boss({ method: "POST", url: path(), payload })).statusCode).toBe(403);
  await live();

  const sharesService = env.k.app.get(SharesService);
  const revoke = sharesService.revokeForContainment.bind(sharesService);
  const failShare = vi
    .spyOn(sharesService, "revokeForContainment")
    .mockImplementation(async (...args) => {
      if (args[2] === secondShareId) throw new Error("Second containment share write failed");
      return revoke(...args);
    });
  try {
    const failed = await contain(path());
    expect(failed.statusCode, failed.body).toBe(500);
    expect(failShare.mock.calls).toEqual([
      [orgB, env.rootId, shareId],
      [orgB, env.rootId, secondShareId],
    ]);
    await expect(failShare.mock.results[0]?.value).resolves.toBe(true);
    await live();
  } finally {
    failShare.mockRestore();
  }

  await env.db
    .updateTable("sessions")
    .set({ authenticated_at: sql<Date>`now() - interval '10 minutes'` })
    .where("account_id", "=", env.rootId)
    .execute();
  const stale = await contain(path());
  expect(stale.statusCode, stale.body).toBe(403);
  expect(stale.json().error).toMatchObject({
    code: "auth.reauth_required",
    details: [{ methods: ["password"] }],
  });
  await live();

  const proof = await root.req({
    method: "POST",
    url: "/api/v1/auth/reauth",
    payload: { password: PW },
  });
  expect(proof.statusCode, proof.body).toBe(200);

  const accepted = await contain(path());
  expect(accepted.statusCode, accepted.body).toBe(204);
  for (const req of [mem.req, env.mem, onB]) {
    expect((await me(req)).statusCode).toBe(401);
  }
  expect((await me(root.req)).statusCode).toBe(200);
  expect((await tokenOnSibling(selected.token)).statusCode).toBe(401);
  expect((await tokenOnSibling(unrelated.token)).statusCode).toBe(200);
  expect(
    await env.db
      .selectFrom("accounts")
      .select("credentials_not_before")
      .where("id", "=", env.memId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ credentials_not_before: expect.any(Date) });
  for (const id of [shareId, secondShareId]) {
    expect(await shareRow(id, orgB)).toEqual({
      revoked_at: expect.any(Date),
      revoked_by: env.rootId,
      revoke_reason: "admin",
    });
  }
  expect(await shareAudits()).toEqual([{ target: shareId }, { target: secondShareId }]);
  expect((await shareRow(outsideShareId, env.orgId)).revoked_at).toBeNull();
  const rows = await audits();
  expect(rows).toHaveLength(3);
  expect(rows.find((row) => row.org_id === null)).toMatchObject({
    actor_account_id: env.rootId,
    detail: {
      reportId,
      accountIds: [env.memId],
      tokenIds: [selected.id],
      shareIds: [shareId, secondShareId],
      revokedSessions: 2,
      embedNotBefore: true,
    },
  });
  expect(rows.find((row) => row.org_id === env.orgId)?.detail).toEqual({
    via: "platform",
    deploymentEventId: expect.any(String),
    accountIds: [env.memId],
    accountCount: 1,
    shareIds: [],
    shareCount: 0,
    embedNotBefore: true,
  });
  expect(rows.find((row) => row.org_id === orgB)?.detail).toEqual({
    via: "platform",
    deploymentEventId: expect.any(String),
    accountIds: [],
    accountCount: 0,
    shareIds: [shareId, secondShareId],
    shareCount: 2,
    embedNotBefore: false,
  });
});
