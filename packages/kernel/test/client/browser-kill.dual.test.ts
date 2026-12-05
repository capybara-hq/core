import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { BROWSER_FULL_ACCESS_KEY, CLIENT_KILL_JOB } from "../../src/client/browser-kill.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import type { RevisionIdentity } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations, type RevocationOutcome } from "../../src/extensions/revocation.js";
import { REVOCATION_ENFORCEMENT } from "../../src/extensions/revocation-leases.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { type OrgEnv, startOrgEnv } from "../catalog/org-env.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { drainOutbox } from "../helpers/outbox.js";
import { createOrg, type Req, startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { openSse, type SseClient } from "../helpers/sse.js";
import { importGrantedClientPlugin, type Person, signIn } from "./client-env.js";

/**
 * The browser kill switch (extension permission model plan task 1.5b) on two replicas sharing the
 * deployment (PostgreSQL, Redis, object store), enforced through the `REVOCATION_ENFORCEMENT` seam.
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
let outcome: RevocationOutcome;
let revokedAt: number;
let root: Person;
let platformStream: SseClient;
let orgBStream: SseClient;

const WHOLE = "cx-kill-whole";
const UP = "cx-kill-up";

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
  env = await startOrgEnv({
    kernelOverrides: [{ provide: REVOCATION_ENFORCEMENT, useValue: true }],
  });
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
    { env: {}, overrides: [{ provide: REVOCATION_ENFORCEMENT, useValue: true }] },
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
    outcome = await env.k.app
      .get(ExtensionRevocations)
      .revokeKeys(revision, [BROWSER_FULL_ACCESS_KEY], { accountId: env.rootId });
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
    await drainOutbox(env.k.app, { jobName: CLIENT_KILL_JOB });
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
    await env.k.app.get(ExtensionRevocations).revoke(whole.revision, { accountId: env.rootId });
    const startedAt = performance.now();
    expect((await shell(onB)).map((i) => i.plugin)).not.toContain(WHOLE);
    await expect
      .poll(async () => (await query(onB, WHOLE)).statusCode, { timeout: 5_000, interval: 50 })
      .toBe(404);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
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
