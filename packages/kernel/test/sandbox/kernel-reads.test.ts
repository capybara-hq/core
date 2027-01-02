import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ProjectKnowledgeService } from "../../src/runtime/project/knowledge.service.js";
import { type ExecutionClaim, RunExecution } from "../../src/runtime/run-execution.js";
import {
  KernelReadInstanceNotRunning,
  KernelReadNotAdmitted,
} from "../../src/sandbox/kernel-read.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { SandboxFileReader } from "../../src/sandbox/sandbox-file-reader.js";
import { createFakeSandbox } from "../fixtures/plugins/device-fake/index.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * The non-tool device callers (permission activation L2), on
 * real admission (no mock of `SandboxService` or of the intents): a run start's project knowledge
 * read is a set of kernel reads (`withKernelRead`: the run's current claim, its run still
 * `queued`, random operation ids, the profile scope narrowed to the root's `stat`, `AGENTS.md`
 * and `.agents/skills/**`, nothing else); `agents.register-skill`'s file read is a managed
 * operation of its tool call; a device's project picker starts a stopped device for its owner
 * (`ensureRunningForOwner`) before the owner browse; admission's working root falls back exactly
 * as the command review's does.
 */

const CLOUD = "@kernel-reads-test";
const WS = DEFAULT_SANDBOX_ROOTS.workspace;
const APP = `${WS}/app`;

let pg: TestContainer, redis: TestContainer, k: TestKernel, raw: ReturnType<typeof createDb>;
let root: string;

/** The device's files (the fixture keeps lifecycle only): a path → its text. */
const files = new Map<string, string>();
/** Symbolic links: a path → the file it points at. */
const links = new Map<string, string>();
/** Set: the runtime refuses every operation scope it is sent (a provider's own refusal). */
let refuseScopes = false;
/** Set: the runtime answers every operation-route readFile with this typed failure. */
let failReads: ToolError | null = null;
/** The provider's instance lifecycle calls (create, resume), in order. */
const lifecycle: string[] = [];
/** Every provider entry reached: the route, the method, the path and the operation's scope. */
const seen: {
  route: "operation" | "browse" | "raw";
  method: string;
  path: string;
  rules?: import("@capybara-hq/plugin-sdk").OperationRules;
}[] = [];

const enc = new TextEncoder();
const statOf = (path: string) => {
  if (files.has(path)) return { size: enc.encode(files.get(path)).byteLength, isDir: false };
  for (const p of files.keys()) if (p.startsWith(`${path}/`)) return { size: 0, isDir: true };
  return null;
};
const readOf = (path: string) => {
  const text = files.get(links.get(path) ?? path);
  return text === undefined ? null : { data: enc.encode(text), truncated: false };
};
const listOf = (path: string, limit: number) => {
  if (statOf(path)?.isDir !== true) return null;
  const names = new Map<string, boolean>();
  for (const p of files.keys()) {
    if (!p.startsWith(`${path}/`)) continue;
    const [first, ...rest] = p.slice(path.length + 1).split("/");
    names.set(first as string, rest.length > 0);
  }
  const entries = [...names]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, isDir]) => ({ name, isDir }));
  return { entries: entries.slice(0, limit), truncated: entries.length > limit };
};
const within = (path: string, roots: readonly string[]) =>
  roots.some((r) => path === r || path.startsWith(`${r === "/" ? "" : r}/`));

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
  raw = createDb(pg.url, 5);
  root = await mkdtemp(join(tmpdir(), "kernel-reads-"));
  const base = createFakeSandbox(root);
  const impl: DeviceProvider = {
    ...base,
    async create(args) {
      lifecycle.push("create");
      return base.create(args);
    },
    async resume(h, args, signal) {
      lifecycle.push("resume");
      return base.resume(h, args, signal);
    },
    async stat(_h, { path, rules }) {
      if (refuseScopes) throw new SandboxScopeDeniedError("secret detail");
      seen.push({ route: "operation", method: "stat", path, rules });
      return statOf(path);
    },
    async readFile(_h, { path, rules }) {
      seen.push({ route: "operation", method: "readFile", path, rules });
      if (failReads) throw failReads;
      const target = links.get(path);
      if (target && !within(target, [APP]))
        throw new SandboxScopeDeniedError("link target outside project");
      return readOf(path);
    },
    async list(_h, path, opts) {
      seen.push({ route: "operation", method: "list", path });
      return listOf(path, opts.limit);
    },
    async scan(_h, path) {
      seen.push({ route: "browse", method: "scan", path });
      return [{ path: APP, suggestedName: "app" }];
    },
  };
  k.app.get(DeviceProviders).register({ plugin: CLOUD, version: "v1", impl });
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  seen.length = 0;
  lifecycle.length = 0;
  files.clear();
  links.clear();
  refuseScopes = false;
  failReads = null;
  files.set(`${APP}/AGENTS.md`, "Be kind to the build.");
  files.set(
    `${APP}/.agents/skills/fix/SKILL.md`,
    "---\nname: fix\ndescription: Fixes the build.\n---\nRun the fixer.\n",
  );
  files.set(`${APP}/secret.txt`, "do not read");
  await truncateTables(raw, "capybara.accounts, capybara.orgs");
});

/** One org, its owner, a cloud device and a root conversation on it (no instance yet). */
async function seed(opts: { accountId?: string; orgId?: string } = {}) {
  const db = kernelDb(raw);
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const s = opts.accountId ? null : await seedConversation(raw as any);
  const accountId = opts.accountId ?? (s?.accountId as string);
  const orgId = opts.orgId ?? (s?.orgId as string);
  if (s)
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: accountId, role: "owner" })
      .execute();
  let conversationId = s?.conversationId;
  if (!conversationId) {
    const agentId = randomUUID();
    conversationId = randomUUID();
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agentId}, ${orgId}, ${accountId}, 'org', 1)`.execute(raw);
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
      VALUES (${conversationId}, ${orgId}, ${agentId}, ${accountId})`.execute(raw);
  }
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: accountId,
      provider: CLOUD,
      name: "Cloud",
    })
    .execute();
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId, permission_profile: "request-approval" })
    .where("id", "=", conversationId)
    .execute();
  return { db, orgId, accountId, conversationId, deviceId };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** Binds the conversation to the project `app` at `path` (the fixture writes the binding). */
async function bindProject(f: Fixture, path = APP): Promise<void> {
  await f.db
    .insertInto("device_projects")
    .values({ device_id: f.deviceId, name: "app", path, created_by: f.accountId })
    .execute();
  await sql`UPDATE capybara.conversations SET project_name = 'app', project_path = ${path}
    WHERE id = ${f.conversationId}`.execute(raw);
}

const claimExecution = (f: Fixture, runId: string) =>
  withOrgScope(f.orgId, () => k.app.get(RunExecution).claim(f.conversationId, runId, randomUUID()));

/** A run of the conversation in `status`, claimed under a fresh execution. */
async function claimRun(
  f: Fixture,
  status: "queued" | "running" = "queued",
): Promise<{ runId: string; claim: ExecutionClaim }> {
  const runId = randomUUID();
  await f.db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: f.conversationId,
      trigger_account_id: f.accountId,
      status,
      agent_version: 1,
      trigger_seq: 0,
    })
    .execute();
  const claim = await claimExecution(f, runId);
  if (!claim) throw new Error("the run could not be claimed");
  return { runId, claim };
}

/** The run start's knowledge read under the run's real claim fence, as the run worker runs it. */
async function recordKnowledge(f: Fixture, run: { runId: string; claim: ExecutionClaim }) {
  return withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      run.claim,
      () => true,
      () =>
        k.app.get(ProjectKnowledgeService).record({
          orgId: f.orgId,
          conversationId: f.conversationId,
          runId: run.runId,
          kind: "chat",
          signal: new AbortController().signal,
        }),
    ),
  );
}

const latestProjectRoot = async (f: Fixture) =>
  (
    await withOrgScope(f.orgId, () =>
      k.app.get(EventLog).latestOfType(f.conversationId, "project_root"),
    )
  )?.payload;

const intentsOf = (f: Fixture) =>
  f.db
    .selectFrom("sandbox_operation_intents")
    .select(["operation_id", "run_id", "call_id", "method", "state"])
    .where("device_id", "=", f.deviceId)
    .orderBy("created_at")
    .execute();

describe("a run start's project knowledge read (withKernelRead)", () => {
  it("reads AGENTS.md and the skills through narrow kernel reads under the queued run's claim", async () => {
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f);
    expect(await recordKnowledge(f, run)).toBe(true);
    expect(await latestProjectRoot(f)).toMatchObject({
      project: "app",
      root: APP,
      agentsMd: "Be kind to the build.",
      skills: [{ name: "fix", description: "Fixes the build." }],
    });
    const ops = seen.filter((s) => s.route !== "raw");
    // every device read was an admitted operation; nothing else under the root was asked
    expect(seen.filter((s) => s.route === "raw")).toEqual([]);
    expect(ops.length).toBeGreaterThanOrEqual(4);
    expect(ops.every((s) => s.route === "operation")).toBe(true);
    expect(ops.every((s) => ["stat", "readFile", "list"].includes(s.method))).toBe(true);
    expect(ops.some((s) => s.path.endsWith("secret.txt"))).toBe(false);
    for (const op of ops.filter((op) => op.method !== "list"))
      expect(op.rules).toMatchObject({ writeRoots: "instance", privateHosts: [] });
    expect(await intentsOf(f)).toEqual([]);
  });

  it("a retried run start reads again without consuming effect identities", async () => {
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f);
    await recordKnowledge(f, run);
    const first = seen.length;
    expect(first).toBeGreaterThan(0);
    const again = await claimExecution(f, run.runId);
    await recordKnowledge(f, { runId: run.runId, claim: again as ExecutionClaim });
    expect(seen).toHaveLength(first * 2);
    expect(await intentsOf(f)).toEqual([]);
  });

  it("sends a restricted read scope under Full access: a symlinked AGENTS.md is not followed", async () => {
    const f = await seed();
    await bindProject(f);
    const consent = await withOrgScope(f.orgId, () =>
      k.app.get(PermissionFacts).scope(f.orgId, f.deviceId, APP, "app"),
    );
    await f.db
      .updateTable("conversations")
      .set({
        permission_profile: "full-access",
        permission_consent: JSON.stringify({
          deviceId: f.deviceId,
          scopeRevision: consent.scopeRevision,
        }),
      })
      .where("id", "=", f.conversationId)
      .execute();
    files.set("/root/.ssh/id_ed25519", "SECRET KEY");
    links.set(`${APP}/AGENTS.md`, "/root/.ssh/id_ed25519");
    const run = await claimRun(f);
    expect(await recordKnowledge(f, run)).toBe(true);
    const latest = await latestProjectRoot(f);
    expect(latest).toMatchObject({ project: "app", root: APP });
    expect(JSON.stringify(latest)).not.toContain("SECRET");
    expect(seen.every((x) => !x.rules?.outsideSandbox)).toBe(true);
    expect(await intentsOf(f)).toEqual([]);
  });

  it("admits nothing once the run is running (the run start's reads are queued-only)", async () => {
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f, "running");
    expect(await recordKnowledge(f, run)).toBe(true);
    expect(await latestProjectRoot(f)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(await intentsOf(f)).toEqual([]);
  });

  it("admits nothing under a superseded execution claim", async () => {
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f);
    // another worker claimed the run meanwhile: this execution's claim is stale
    await f.db
      .updateTable("runs")
      .set({ execution_id: randomUUID() })
      .where("id", "=", run.runId)
      .execute();
    const sandbox = k.app.get(SandboxService);
    await expect(
      withOrgScope(f.orgId, () =>
        sandbox.withKernelRead(
          ctxOf(f, run),
          { claim: run.claim, purpose: "project_root", root: APP },
          (h, p, _info, signal) => p.stat(h, APP, signal),
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow();
    expect(seen.filter((s) => s.route === "operation")).toEqual([]);
    expect(await intentsOf(f)).toEqual([]);
  });

  it("refuses any path, method or root outside the project's AGENTS.md and skills", async () => {
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f);
    const sandbox = k.app.get(SandboxService);
    const read = <T>(
      fn: Parameters<SandboxService["withKernelRead"]>[2],
      rootPath = APP,
    ): Promise<T> =>
      withOrgScope(f.orgId, () =>
        k.app.get(RunExecution).withClaim(
          run.claim,
          () => true,
          () =>
            sandbox.withKernelRead(
              ctxOf(f, run),
              { claim: run.claim, purpose: "project_root", root: rootPath },
              fn,
              new AbortController().signal,
            ),
        ),
      ) as Promise<T>;
    const signal = new AbortController().signal;
    await expect(
      read((h, p) => p.readFile(h, `${APP}/secret.txt`, { maxBytes: 9, signal })),
    ).rejects.toThrow();
    await expect(read((h, p) => p.readFile(h, APP, { maxBytes: 9, signal }))).rejects.toThrow();
    await expect(
      read((h, p) => p.list?.(h, APP, { limit: 9, signal }) as Promise<unknown>),
    ).rejects.toThrow();
    await expect(read((h, p) => p.stat(h, `${APP}/../app/secret.txt`, signal))).rejects.toThrow();
    await expect(
      read((h, p) => p.writeFile(h, `${APP}/AGENTS.md`, enc.encode("x"), signal)),
    ).rejects.toThrow();
    await expect(
      read((h, p) => p.exec(h, { command: "true", timeoutMs: 1000, maxOutputBytes: 10, signal })),
    ).rejects.toThrow();
    // a root that is not the conversation's bound project is refused before any operation
    await expect(read((h, p) => p.stat(h, WS, signal), WS)).rejects.toThrow();
    expect(seen.filter((s) => s.route === "operation")).toEqual([]);
    // the allowed reads go through
    expect(await read((h, p) => p.stat(h, APP, signal))).toMatchObject({ isDir: true });
    expect(
      await read((h, p) => p.readFile(h, `${APP}/AGENTS.md`, { maxBytes: 99, signal })),
    ).toMatchObject({ truncated: false });
  });

  it("is reachable only from the knowledge and write base services; the owner start only from the projects and project files services", async () => {
    const { readFile: read } = await import("node:fs/promises");
    const { execSync } = await import("node:child_process");
    const src = join(import.meta.dirname, "../../src");
    const callers = execSync(`grep -rl "withKernelRead" ${src}`, { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((p) => p.slice(src.length + 1))
      .sort();
    expect(callers).toEqual([
      "runtime/project/knowledge.service.ts",
      "runtime/write-base.service.ts",
      "sandbox/sandbox.service.ts",
    ]);
    const starters = execSync(`grep -rl "ensureRunningForOwner" ${src}`, { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((p) => p.slice(src.length + 1))
      .sort();
    // the owner routes: a device's projects and a project's files (composer menus §5)
    expect(starters).toEqual([
      "devices/device-project-files.service.ts",
      "devices/device-projects.service.ts",
      "sandbox/sandbox.service.ts",
    ]);
    expect(await read(join(src, "tools/builtins/sandbox/common.ts"), "utf8")).not.toContain(
      "withKernelRead",
    );
  });
});

const ctxOf = (f: Fixture, run: { runId: string }) => ({
  orgId: f.orgId,
  deviceId: f.deviceId,
  holderConversationId: f.conversationId,
  silent: true as const,
  actor: { accountId: f.accountId, conversationId: f.conversationId, runId: run.runId },
});

/** Full access with consent for the bound project (a Full-only runtime admits nothing else). */
async function fullAccess(f: Fixture): Promise<void> {
  const consent = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionFacts).scope(f.orgId, f.deviceId, APP, "app"),
  );
  await f.db
    .updateTable("conversations")
    .set({
      permission_profile: "full-access",
      permission_consent: JSON.stringify({
        deviceId: f.deviceId,
        scopeRevision: consent.scopeRevision,
      }),
    })
    .where("id", "=", f.conversationId)
    .execute();
}

describe("kernel reads use the provider declarations", () => {
  it("a cloud instance-boundary runtime reads under the instance scope, on the narrowed paths", async () => {
    const f = await seed();
    await bindProject(f);
    await fullAccess(f);
    const run = await claimRun(f);
    expect(await recordKnowledge(f, run)).toBe(true);
    expect(await latestProjectRoot(f)).toMatchObject({
      agentsMd: "Be kind to the build.",
      skills: [{ name: "fix" }],
    });
    expect(seen.some((x) => x.path.endsWith("secret.txt"))).toBe(false);
    // the instance is the sandbox: the scope is the whole instance, the covering-path check
    // confines each read to the project's root, AGENTS.md and skills
    const reads = seen.filter((y) => y.route === "operation");
    expect(reads.length).toBeGreaterThan(0);
    for (const x of reads) {
      expect(x.path === APP || x.path.startsWith(`${APP}/`)).toBe(true);
    }
  });

  it("a runtime that refuses the read's scope records the project unreadable and the run goes on", async () => {
    refuseScopes = true;
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f);
    expect(await recordKnowledge(f, run)).toBe(true);
    const latest = await latestProjectRoot(f);
    expect(latest).toMatchObject({
      project: "app",
      root: APP,
      skills: [],
      unavailable: { reason: "unreadable" },
    });
    expect(latest?.unavailable?.message).toContain("refused the kernel's read-only read");
    expect(latest?.unavailable?.message).not.toContain("secret detail");
    expect(latest?.agentsMd).toBeUndefined();
  });
});

describe("a write base read (withKernelRead, purpose write_base)", () => {
  const NOTES = `${WS}/notes.txt`;
  const signal = new AbortController().signal;
  /** Starts the device's instance for its owner, as a project picker does. */
  const start = (f: Fixture) =>
    withOrgScope(f.orgId, () =>
      k.app
        .get(SandboxService)
        .ensureRunningForOwner(
          { orgId: f.orgId, deviceId: f.deviceId, accountId: f.accountId },
          new AbortController().signal,
        ),
    );
  /** One write base read of `path` under the run's claim fence. */
  const readBase = <T>(
    f: Fixture,
    run: { runId: string; claim: ExecutionClaim },
    fn: Parameters<SandboxService["withKernelRead"]>[2],
    path = NOTES,
  ): Promise<T> =>
    withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        run.claim,
        () => true,
        () =>
          k.app
            .get(SandboxService)
            .withKernelRead(
              ctxOf(f, run),
              { claim: run.claim, purpose: "write_base", path },
              fn,
              signal,
            ),
      ),
    ) as Promise<T>;

  it("write_base reads exactly its path", async () => {
    files.set(NOTES, "old notes");
    files.set(`${WS}/other.txt`, "not this one");
    const f = await seed();
    await start(f);
    const run = await claimRun(f, "running");
    seen.length = 0;
    lifecycle.length = 0;
    // a sibling, a parent, a list, a write and an exec are refused before any dispatch
    await expect(
      readBase(f, run, (h, p) => p.readFile(h, `${WS}/other.txt`, { maxBytes: 99, signal })),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    await expect(readBase(f, run, (h, p) => p.stat(h, WS, signal))).rejects.toBeInstanceOf(
      KernelReadNotAdmitted,
    );
    await expect(
      readBase(f, run, (h, p) => p.list?.(h, NOTES, { limit: 9, signal }) as Promise<unknown>),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    await expect(
      readBase(f, run, (h, p) => p.writeFile(h, NOTES, enc.encode("x"), signal)),
    ).rejects.toThrow();
    await expect(
      readBase(f, run, (h, p) =>
        p.exec(h, { command: "true", timeoutMs: 1000, maxOutputBytes: 10, signal }),
      ),
    ).rejects.toThrow();
    // a path that is not clean, or outside the working root, is no base
    await expect(
      readBase(f, run, (h, p) => p.stat(h, `${WS}/x/../notes.txt`, signal), `${WS}/x/../notes.txt`),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    files.set("/etc/passwd", "root");
    await expect(
      readBase(f, run, (h, p) => p.stat(h, "/etc/passwd", signal), "/etc/passwd"),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    // the working root itself is never a write base: exactly one file inside it
    await expect(readBase(f, run, (h, p) => p.stat(h, WS, signal), WS)).rejects.toBeInstanceOf(
      KernelReadNotAdmitted,
    );
    await expect(
      readBase(f, run, (h, p) => p.readFile(h, WS, { maxBytes: 9, signal }), WS),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    expect(seen).toEqual([]);
    expect(await intentsOf(f)).toEqual([]);
    // the one path, by stat and readFile
    expect(await readBase(f, run, (h, p) => p.stat(h, NOTES, signal))).toMatchObject({
      isDir: false,
    });
    const got = await readBase<{ data: Uint8Array }>(f, run, (h, p) =>
      p.readFile(h, NOTES, { maxBytes: 99, signal }),
    );
    expect(new TextDecoder().decode(got.data)).toBe("old notes");
    expect(seen.map((x) => [x.route, x.method, x.path])).toEqual([
      ["operation", "stat", NOTES],
      ["operation", "readFile", NOTES],
    ]);
    expect(seen.every((x) => x.rules?.writeRoots === "instance" && !x.rules.outsideSandbox)).toBe(
      true,
    );
    expect(await intentsOf(f)).toEqual([]);
    // a running instance is read as it is: nothing made or resumed
    expect(lifecycle).toEqual([]);
  });

  it("write_base needs a running run", async () => {
    files.set(NOTES, "old notes");
    const f = await seed();
    await start(f);
    const run = await claimRun(f, "queued");
    seen.length = 0;
    await expect(readBase(f, run, (h, p) => p.stat(h, NOTES, signal))).rejects.toBeInstanceOf(
      KernelReadNotAdmitted,
    );
    // the same run running, under a superseded execution: refused too
    await f.db
      .updateTable("runs")
      .set({ status: "running", execution_id: randomUUID() })
      .where("id", "=", run.runId)
      .execute();
    await expect(readBase(f, run, (h, p) => p.stat(h, NOTES, signal))).rejects.toBeInstanceOf(
      KernelReadNotAdmitted,
    );
    expect(seen).toEqual([]);
    expect(await intentsOf(f)).toEqual([]);
  });

  it("write_base never wakes a suspended device", async () => {
    files.set(NOTES, "old notes");
    const f = await seed();
    const run = await claimRun(f, "running");
    // no instance yet: none is made
    await expect(readBase(f, run, (h, p) => p.stat(h, NOTES, signal))).rejects.toBeInstanceOf(
      KernelReadInstanceNotRunning,
    );
    expect(lifecycle).toEqual([]);
    expect(
      await f.db
        .selectFrom("device_instances")
        .select("status")
        .where("device_id", "=", f.deviceId)
        .executeTakeFirst(),
    ).toBeUndefined();
    // a suspended instance stays suspended
    await start(f);
    await k.app.get(SandboxService).suspendIdle(new Date(Date.now() + 365 * 86_400_000));
    expect(
      await f.db
        .selectFrom("device_instances")
        .select("status")
        .where("device_id", "=", f.deviceId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "suspended" });
    lifecycle.length = 0;
    seen.length = 0;
    await expect(readBase(f, run, (h, p) => p.stat(h, NOTES, signal))).rejects.toBeInstanceOf(
      KernelReadInstanceNotRunning,
    );
    expect(lifecycle).toEqual([]);
    expect(seen).toEqual([]);
    expect(await intentsOf(f)).toEqual([]);
    expect(
      await f.db
        .selectFrom("device_instances")
        .select("status")
        .where("device_id", "=", f.deviceId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "suspended" });
  });

  it("write_base on an instance-boundary runtime under Full access sends the one path in the instance scope", async () => {
    const target = `${APP}/notes.txt`;
    files.set(target, "old notes");
    const f = await seed();
    await bindProject(f);
    await fullAccess(f);
    await start(f);
    const run = await claimRun(f, "running");
    seen.length = 0;
    lifecycle.length = 0;
    // a sibling stays refused on this route too
    await expect(
      readBase(f, run, (h, p) => p.stat(h, `${APP}/secret.txt`, signal), target),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    expect(seen).toEqual([]);
    const got = await readBase<{ data: Uint8Array }>(
      f,
      run,
      (h, p) => p.readFile(h, target, { maxBytes: 99, signal }),
      target,
    );
    expect(new TextDecoder().decode(got.data)).toBe("old notes");
    expect(seen.map((x) => [x.route, x.method, x.path])).toEqual([
      ["operation", "readFile", target],
    ]);
    expect(seen[0]?.rules).toMatchObject({ writeRoots: "instance", privateHosts: [] });
    expect(await intentsOf(f)).toEqual([]);
    expect(lifecycle).toEqual([]);
  });

  it("write_base refuses when the device changes instance between its check and its lease", async () => {
    files.set(NOTES, "old notes");
    const f = await seed();
    await start(f);
    const run = await claimRun(f, "running");
    seen.length = 0;
    lifecycle.length = 0;
    const sandbox = k.app.get(SandboxService);
    // biome-ignore lint/suspicious/noExplicitAny: the race is injected at the private row read
    const svc = sandbox as any;
    const readRow = svc.readRow.bind(sandbox);
    // another holder rebuilds the instance right after the read saw the old one
    const spy = vi.spyOn(svc, "readRow").mockImplementationOnce(async (ctx: unknown) => {
      const row = await readRow(ctx);
      await sql`UPDATE capybara.device_instances
        SET created_at = created_at + interval '1 second' WHERE device_id = ${f.deviceId}`.execute(
        raw,
      );
      return row;
    });
    try {
      await expect(readBase(f, run, (h, p) => p.stat(h, NOTES, signal))).rejects.toBeInstanceOf(
        KernelReadInstanceNotRunning,
      );
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([]);
    expect(lifecycle).toEqual([]);
    expect(await intentsOf(f)).toEqual([]);
  });

  it("project_root admission unchanged", async () => {
    const f = await seed();
    await bindProject(f);
    const run = await claimRun(f);
    // a queued run start still reads its project, through the lifecycle use (the instance made)
    expect(await recordKnowledge(f, run)).toBe(true);
    expect(await latestProjectRoot(f)).toMatchObject({
      agentsMd: "Be kind to the build.",
    });
    expect(lifecycle).toEqual(["create"]);
    // its claim never stretches to a write base, nor a project_root read past its covering paths
    const before = seen.length;
    await expect(
      readBase(f, run, (h, p) => p.stat(h, `${APP}/AGENTS.md`, signal), `${APP}/AGENTS.md`),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    await expect(
      withOrgScope(f.orgId, () =>
        k.app.get(RunExecution).withClaim(
          run.claim,
          () => true,
          () =>
            k.app
              .get(SandboxService)
              .withKernelRead(
                ctxOf(f, run),
                { claim: run.claim, purpose: "project_root", root: APP },
                (h, p) => p.readFile(h, `${APP}/secret.txt`, { maxBytes: 9, signal }),
                signal,
              ),
        ),
      ),
    ).rejects.toBeInstanceOf(KernelReadNotAdmitted);
    expect(seen.length).toBe(before);
  });
});

describe("admission's working root follows the command review's fallbacks", () => {
  const workingRoot = (f: Fixture) =>
    withOrgScope(f.orgId, () =>
      k.app.get(SandboxOperationAuthority).workingRootFor({
        orgId: f.orgId,
        deviceId: f.deviceId,
        conversationId: f.conversationId,
      }),
    );
  const snapshot = async (f: Fixture, rootPath: string, unavailable = false) => {
    await withOrgScope(f.orgId, () =>
      k.app.get(EventLog).append(f.conversationId, [
        {
          type: "project_root",
          idemKey: `test_project_root:${randomUUID()}`,
          payload: {
            project: "app",
            root: rootPath,
            skills: [],
            ...(unavailable && { unavailable: { reason: "gone", message: "It is gone." } }),
          },
        },
      ]),
    );
  };

  it("a bound project before its first snapshot works in the bound root", async () => {
    const f = await seed();
    await bindProject(f);
    expect(await workingRoot(f)).toBe(APP);
  });

  it("a usable snapshot of the bound root makes it the working root", async () => {
    const f = await seed();
    await bindProject(f);
    await snapshot(f, APP);
    expect(await workingRoot(f)).toBe(APP);
  });

  it("an unavailable snapshot falls back to the workspace", async () => {
    const f = await seed();
    await bindProject(f);
    await snapshot(f, APP, true);
    expect(await workingRoot(f)).toBe(WS);
  });

  it("a root outside the workspace is the working root whatever the mode (the provider's rule)", async () => {
    const f = await seed();
    // the device's narrowing switch no longer narrows where a project may lie
    await f.db
      .updateTable("devices")
      .set({ mode: "sandbox" })
      .where("id", "=", f.deviceId)
      .execute();
    await bindProject(f, "/srv/app");
    await snapshot(f, "/srv/app");
    expect(await workingRoot(f)).toBe("/srv/app");
  });

  it("a snapshot naming another root than the binding never becomes the working root", async () => {
    const f = await seed();
    await bindProject(f);
    await snapshot(f, `${WS}/other`);
    expect(await workingRoot(f)).toBe(WS);
  });
});

describe("agents.register-skill's file read (a managed operation of its tool call)", () => {
  it("reads through real admission under the running run's claim and the started call", async () => {
    const f = await seed();
    files.set(`${WS}/pkg.zip`, "zip");
    const run = await claimRun(f, "running");
    const callId = randomUUID();
    await f.db
      .insertInto("conversation_events")
      .values({
        conversation_id: f.conversationId,
        org_id: f.orgId,
        run_id: run.runId,
        seq: 1,
        type: "tool_call_started",
        payload: JSON.stringify({ callId, toolKey: "Platform" }),
      })
      .execute();
    await f.db
      .updateTable("conversations")
      .set({ last_seq: 1 })
      .where("id", "=", f.conversationId)
      .execute();
    const got = await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        run.claim,
        () => true,
        () =>
          k.app.get(SandboxFileReader).read({
            orgId: f.orgId,
            conversationId: f.conversationId,
            actorAccountId: f.accountId,
            path: `${WS}/pkg.zip`,
            maxBytes: 100,
            signal: new AbortController().signal,
            callId,
          }),
      ),
    );
    expect(new TextDecoder().decode(got)).toBe("zip");
    expect(seen.filter((s) => s.route === "raw" && s.method !== "scan")).toEqual([]);
    expect(seen.filter((s) => s.route === "operation").map((s) => s.method)).toEqual([
      "stat",
      "readFile",
    ]);
    expect(await intentsOf(f)).toEqual([]);
  });
});

describe("a provider's typed failure answer is a definite outcome (#903)", () => {
  /** A file read of a running tool call, as agents.register-skill makes it. */
  async function readAsToolCall(f: Fixture, path: string) {
    const run = await claimRun(f, "running");
    const callId = randomUUID();
    await f.db
      .insertInto("conversation_events")
      .values({
        conversation_id: f.conversationId,
        org_id: f.orgId,
        run_id: run.runId,
        seq: 1,
        type: "tool_call_started",
        payload: JSON.stringify({ callId, toolKey: "Platform" }),
      })
      .execute();
    await f.db
      .updateTable("conversations")
      .set({ last_seq: 1 })
      .where("id", "=", f.conversationId)
      .execute();
    return withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        run.claim,
        () => true,
        () =>
          k.app.get(SandboxFileReader).read({
            orgId: f.orgId,
            conversationId: f.conversationId,
            actorAccountId: f.accountId,
            path,
            maxBytes: 100,
            signal: new AbortController().signal,
            callId,
          }),
      ),
    );
  }

  it.each([
    ["error", new ToolError("/dev/null is not a regular file")],
    ["unavailable", new ToolError("the read timed out", { kind: "unavailable" })],
  ])(
    "a read answered with a ToolError (%s) returns it unchanged without a write intent",
    async (_, answer) => {
      const f = await seed();
      files.set(`${WS}/pkg.zip`, "zip");
      failReads = answer;
      const err = await readAsToolCall(f, `${WS}/pkg.zip`).catch((e: unknown) => e);
      expect(err).toBe(answer);
      expect(await intentsOf(f)).toEqual([]);
    },
  );
});

describe("device projects over HTTP (owner browse after ensureRunningForOwner)", () => {
  it("a stopped device is started for its owner, then browsed; another member gets 404", async () => {
    const db = legacyDbFor(raw);
    const owner = await accountsFor(db).createLocal({
      login: "owner",
      password: PW,
      displayName: "O",
    });
    const req = await session(k, "owner");
    const orgId = await createOrg(req);
    const f = await seed({ accountId: owner.id, orgId });
    const res = await req({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/devices/${f.deviceId}/projects/candidates`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ candidates: [{ path: APP, suggestedName: "app" }] });
    // the instance was made for the owner; the scan was an owner browse
    expect(
      await f.db
        .selectFrom("device_instances")
        .select("status")
        .where("device_id", "=", f.deviceId)
        .executeTakeFirst(),
    ).toMatchObject({ status: "running" });
    expect(seen.filter((s) => s.method === "scan").map((s) => s.route)).toEqual(["browse"]);
    // another member of the org is not the device's owner
    await accountsFor(db).createLocal({ login: "other", password: PW, displayName: "M" });
    const other = await session(k, "other");
    const otherId = (
      await f.db
        .selectFrom("accounts")
        .select("id")
        .where("display_name", "=", "M")
        .executeTakeFirstOrThrow()
    ).id;
    await f.db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: otherId, role: "member" })
      .execute();
    const refused = await other({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/devices/${f.deviceId}/projects/candidates`,
    });
    expect(refused.statusCode).toBe(404);
  });

  it("an owner browse of a device without a running instance answers device.not_running", async () => {
    const f = await seed();
    await expect(
      withOrgScope(f.orgId, () =>
        k.app
          .get(SandboxService)
          .withBrowse(
            { orgId: f.orgId, deviceId: f.deviceId, accountId: f.accountId },
            async (b, signal) => b.stat(WS, signal),
            new AbortController().signal,
          ),
      ),
    ).rejects.toMatchObject({ code: "device.not_running" });
  });
});
