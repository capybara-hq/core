import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  SandboxGoneError,
  type SandboxRoots,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { EventLog } from "../../src/conversations/event-log.js";
import type { ManagedDevicePathsV1 } from "../../src/conversations/events.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DeviceRequestNotSentError } from "../../src/dial-in/relay.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { runOutsideTransaction } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { MembersService } from "../../src/orgs/members.service.js";
import {
  managedDevicePathsIdemKey,
  managedDevicePathsText,
} from "../../src/runtime/context/permission-profile.js";
import {
  type ExecutionClaim,
  ExecutionRevoked,
  RunExecution,
} from "../../src/runtime/run-execution.js";
import {
  MANAGED_DEVICE_CONTEXT_FAILED_TEXT,
  MANAGED_DEVICE_CONTEXT_STALE_TEXT,
  MANAGED_DEVICE_CONTEXT_UNAVAILABLE_TEXT,
  ManagedDeviceContextRecorder,
} from "../../src/sandbox/managed-device-context.js";
import { NetworkGrants } from "../../src/sandbox/network-grants.js";
import {
  NETWORK_CONSUMED_TEXT,
  NetworkRepublishRequiredError,
} from "../../src/sandbox/network-republish.js";
import { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import {
  attachmentsDir,
  attachmentsRoot,
  DEVICE_REQUEST_NOT_SENT_TOOL_TEXT,
  inSandboxOperations,
  type SandboxSession,
  type SandboxToolDeps,
} from "../../src/tools/builtins/sandbox/common.js";
import type { BuiltinCallContext } from "../../src/tools/registry.js";
import { createFakeSandbox, readFakeSandboxOps } from "../fixtures/plugins/device-fake/index.js";
import { truncateTables } from "../helpers/db.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import { seedConversation } from "../helpers/tool-fixtures.js";
import { startRun } from "../runtime/permission-context-fixture.js";

/**
 * Gate 9.4 / Task 8 shared writer (permission context replay spec B3): the managed device context
 * writer injected into the real `common.ts` managed route, under the real `RunExecution.withClaim`
 * fence, over a local device whose held instance has an installed binding. The writer records
 * the marked `device_paths` before any preparation or user callback, and refuses a held instance
 * whose binding or generation was replaced even when every path is identical.
 */

const PROVIDER = "@managed-context-test";
const ROOTS = { ...DEFAULT_SANDBOX_ROOTS, workspace: "/work" };

let pg: TestContainer, redis: TestContainer, k: TestKernel, raw: ReturnType<typeof createDb>;
/** What happened, in order: the writer's appends are read back at each provider step. */
const order: string[] = [];

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pg.url, poolMax: 8 },
      redis: { url: redis.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api"],
      devices: { network: { mode: "open" } },
      ...MODEL_PLUGINS_CONFIG,
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pg.url, 5);
  const provider = {
    declarations: {
      owner: false,
      egressAllowlist: true,
      outsideSandbox: false,
      privateHosts: false,
      hostServices: false,
    },
    // a provider that offers projects (what a project path may be is its own rule)
    async list() {
      return { entries: [], truncated: false };
    },
    async scan() {
      return [];
    },
    async stat() {
      order.push("prepare");
      return null;
    },
  } as unknown as DeviceProvider;
  k.app.get(DeviceProviders).register({ plugin: PROVIDER, version: "test-1", impl: provider });
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  order.length = 0;
  await truncateTables(raw, "capybara.accounts, capybara.orgs");
});

/** One org, its owner, a root conversation bound to a dial-in style device with its evidence. */
async function seed(opts: { project?: string } = {}) {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const s = await seedConversation(raw as any);
  const db = kernelDb(raw);
  await db
    .insertInto("memberships")
    .values({ org_id: s.orgId, account_id: s.accountId, role: "owner" })
    .execute();
  const deviceId = randomUUID();
  const generation = String(1_700_000_000_000 + Math.floor(Math.random() * 1_000_000_000));
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: s.orgId,
      owner_kind: "personal",
      owner_account_id: s.accountId,
      provider: PROVIDER,
      name: "Laptop",
    })
    .execute();
  await db
    .insertInto("device_machines")
    .values({
      org_id: s.orgId,
      device_id: deviceId,
      account_id: s.accountId,
      credential_hash: randomUUID(),
      name: "Laptop",
      os: "darwin",
      arch: "arm64",
      program_version: "0.1.0",
    })
    .execute();
  await db
    .insertInto("device_instances")
    .values({
      device_id: deviceId,
      org_id: s.orgId,
      provider: PROVIDER,
      status: "running",
      handle: JSON.stringify({ id: deviceId, roots: ROOTS }),
      permission_roots: JSON.stringify(ROOTS),
      created_at: new Date(Number(generation)),
      fs_status: "ready",
      had_instance: true,
      instance_limits: JSON.stringify({
        networkGeneration: 0,
        mode: "auto",
        network: { kind: "open-public", hosts: [] },
      }),
    })
    .execute();
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: deviceId, permission_profile: "request-approval" })
    .where("id", "=", s.conversationId)
    .execute();
  if (opts.project) {
    await db
      .insertInto("device_projects")
      .values({ device_id: deviceId, name: "app", path: opts.project, created_by: s.accountId })
      .execute();
    // fixture setup writes the otherwise immutable project binding
    await sql`UPDATE capybara.conversations SET project_name = 'app',
      project_path = ${opts.project} WHERE id = ${s.conversationId}`.execute(raw);
    // the run start's usable snapshot: the binding is the working root only once it is read
    await withOrgScope(s.orgId, () =>
      k.app.get(EventLog).append(s.conversationId, [
        {
          type: "project_root",
          idemKey: `test_project_root:${s.conversationId}`,
          payload: { project: "app", root: opts.project, skills: [] },
        },
      ]),
    );
  }
  const run = await startRun(k, raw, s.conversationId, s.accountId);
  return { ...s, db, deviceId, generation, ...run };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** The device's provider reports another revision: the recorded evidence no longer names it. */
const newReportRevision = (f: Fixture) =>
  sql`UPDATE capybara.devices SET report = ${JSON.stringify({
    revision: randomUUID(),
    description: { en: "A test device." },
    home: null,
    limits: [],
    reset: false,
  })}::jsonb WHERE id = ${f.deviceId}`
    .execute(raw)
    .then(() => undefined);

const depsOf = (
  over: { [K in keyof SandboxToolDeps]?: SandboxToolDeps[K] | undefined } = {},
): SandboxToolDeps =>
  ({
    sandbox: k.app.get(SandboxService),
    devices: k.app.get(ConversationDevices),
    attachments: {
      listForConversation: async () => [],
      openForConversation: async () => {
        throw new Error("no attachments");
      },
    },
    storage: { available: () => false } as never,
    eventLog: k.app.get(EventLog),
    config: k.app.get(KernelConfigService),
    managedDeviceContext: k.app.get(ManagedDeviceContextRecorder),
    ...over,
  }) as SandboxToolDeps;
const ctxOf = (f: Fixture, claim: ExecutionClaim = f.claim): BuiltinCallContext => ({
  orgId: f.orgId,
  accountId: f.accountId,
  agentId: f.agentId,
  conversationId: f.conversationId,
  rootConversationId: f.conversationId,
  callId: randomUUID(),
  runId: f.runId,
  signal: new AbortController().signal,
  executionClaim: claim,
});

/** The managed paths events of the conversation, in order. */
async function managedPaths(f: Fixture): Promise<{ seq: number; payload: ManagedDevicePathsV1 }[]> {
  const rows = await f.db
    .selectFrom("conversation_events")
    .select(["seq", "payload"])
    .where("conversation_id", "=", f.conversationId)
    .where("type", "=", "device_paths")
    .orderBy("seq")
    .execute();
  return rows.map((r) => ({ seq: Number(r.seq), payload: r.payload as ManagedDevicePathsV1 }));
}

/** A managed call through the real `common.ts` route under the run's real claim fence. */
/** The default trusted preparation stage: a stat under the skills root. */
const SKILLS_STAGE: Preparation = {
  purpose: "skills",
  roots: (r) => [r.skills],
  run: async ({ p, roots, signal }) => {
    await p.stat(`${roots.skills}/probe`, signal);
  },
};
type Preparation = NonNullable<Parameters<typeof inSandboxOperations>[3]>;

async function call(
  f: Fixture,
  deps: SandboxToolDeps = depsOf(),
  claim: ExecutionClaim = f.claim,
  stage: Preparation = SKILLS_STAGE,
): Promise<SandboxSession> {
  const { value } = await withOrgScope(f.orgId, () =>
    k.app.get(RunExecution).withClaim(
      claim,
      () => true,
      () =>
        inSandboxOperations(
          deps,
          ctxOf(f, claim),
          async (s) => {
            order.push("callback");
            return s;
          },
          // a trusted preparation stage: the provider's prepare runs before the user callback
          stage,
        ),
    ),
  );
  return value;
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const failure = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected the managed call to fail");
};

describe("managed device context writer in the real common.ts route", () => {
  it("records the marked paths before preparation and the user callback, into the calling conversation, once", async () => {
    const f = await seed();
    const real = k.app.get(EventLog).notify.bind(k.app.get(EventLog));
    vi.spyOn(k.app.get(EventLog), "notify").mockImplementation(async (c, seq) => {
      order.push("notify");
      return real(c, seq);
    });
    const session = await call(f);
    const paths = await managedPaths(f);
    expect(paths.map((p) => p.payload)).toEqual([
      { permissionContextVersion: 1, deviceId: f.deviceId, roots: ROOTS, workingRoot: "/work" },
    ]);
    // the append committed (and its hint followed) before preparation and the user callback
    expect(order).toEqual(["notify", "prepare", "callback"]);
    expect(session.workingRoot).toBe("/work");
    const [row] = await f.db
      .selectFrom("conversation_events")
      .select(["run_id", "idem_key"])
      .where("conversation_id", "=", f.conversationId)
      .where("type", "=", "device_paths")
      .execute();
    expect(row?.run_id).toBe(f.runId);
    expect(row?.idem_key).toBe(
      managedDevicePathsIdemKey((await managedPaths(f))[0]?.payload as ManagedDevicePathsV1, 0),
    );
    // unchanged: the next managed call appends nothing
    order.length = 0;
    await call(f);
    expect(await managedPaths(f)).toHaveLength(1);
    expect(order).toEqual(["prepare", "callback"]);
  });

  it("an outside-workspace selected project is the recorded working root; the paths grant no workspace access", async () => {
    const f = await seed({ project: "/srv/app" });
    const session = await call(f);
    const [paths] = await managedPaths(f);
    expect(paths?.payload).toEqual({
      permissionContextVersion: 1,
      deviceId: f.deviceId,
      roots: ROOTS,
      workingRoot: "/srv/app",
    });
    expect(session.workingRoot).toBe("/srv/app");
    const text = managedDevicePathsText(paths?.payload as ManagedDevicePathsV1);
    expect(text).toContain('Selected working directory: "/srv/app"');
    expect(text).toContain("These paths do not grant access");
    expect(text).not.toMatch(/writ|read/i);
  });

  it("the same device roots with a different working directory append the current paths", async () => {
    const f = await seed();
    await withOrgScope(f.orgId, () =>
      k.app.get(EventLog).append(f.conversationId, [
        {
          type: "device_paths",
          payload: {
            permissionContextVersion: 1,
            deviceId: f.deviceId,
            roots: ROOTS,
            workingRoot: "/previous",
          },
        },
      ]),
    );
    await call(f);
    const paths = await managedPaths(f);
    expect(paths).toHaveLength(2);
    expect(paths.map((path) => path.payload)).toEqual(
      ["/previous", "/work"].map((workingRoot) => ({
        permissionContextVersion: 1,
        deviceId: f.deviceId,
        roots: ROOTS,
        workingRoot,
      })),
    );
  });

  it("a report revision or generation replaced between discovery and append fails before any callback, identical paths notwithstanding", async () => {
    for (const replace of ["revision", "generation"] as const) {
      const f = await seed();
      order.length = 0;
      const publication = k.app.get(PermissionConfigPublication);
      const real = publication.assertCurrent.bind(publication);
      const spy = vi.spyOn(publication, "assertCurrent").mockImplementation(async () => {
        // the held instance was entered and its evidence taken; now its provider reports another
        // revision (same device, same roots), before the writer's comparison
        const db = kernelDb(raw);
        if (replace === "revision") await newReportRevision(f);
        else {
          const next = String(Number(f.generation) + 1);
          await db
            .updateTable("device_instances")
            .set({ created_at: new Date(Number(next)) })
            .where("device_id", "=", f.deviceId)
            .execute();
        }
        return real();
      });
      const err = await failure(call(f));
      spy.mockRestore();
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_STALE_TEXT);
      expect(order).toEqual([]);
      expect(await managedPaths(f)).toEqual([]);
    }
  });

  /** Runs `between` after the held evidence was taken and before the writer records it. */
  const betweenEvidenceAndWriter = (between: (f: Fixture) => Promise<void>, f: Fixture) => {
    const recorder = k.app.get(ManagedDeviceContextRecorder);
    const real = recorder.record.bind(recorder);
    return vi.spyOn(recorder, "record").mockImplementation(async (input, held, sig) => {
      expect(held).toMatchObject({ deviceId: f.deviceId, revision: expect.any(String) });
      await between(f);
      return real(input, held, sig);
    });
  };

  it("a report revision replaced between the held evidence and the writer fails before any callback", async () => {
    const f = await seed();
    betweenEvidenceAndWriter(() => newReportRevision(f), f);
    const err = await failure(call(f));
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_STALE_TEXT);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it.each([
    ["removed from the org", "membership"],
    ["disabled", "account"],
  ] as const)(
    "an actor %s after discovery is refused no-send by the writer itself",
    async (_n, what) => {
      const f = await seed();
      betweenEvidenceAndWriter(async () => {
        if (what === "membership")
          await f.db
            .deleteFrom("memberships")
            .where("org_id", "=", f.orgId)
            .where("account_id", "=", f.accountId)
            .execute();
        else
          await f.db
            .updateTable("accounts")
            .set({ status: "disabled" })
            .where("id", "=", f.accountId)
            .execute();
      }, f);
      const err = await failure(call(f));
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_FAILED_TEXT);
      expect(order).toEqual([]);
      expect(await managedPaths(f)).toEqual([]);
    },
  );

  it("a claim revoked after the held evidence is refused by the writer's own fence", async () => {
    const f = await seed();
    betweenEvidenceAndWriter(async () => {
      await f.db
        .updateTable("runs")
        .set({ execution_id: randomUUID() })
        .where("id", "=", f.runId)
        .execute();
    }, f);
    const err = await failure(call(f));
    expect(err).toBeInstanceOf(ExecutionRevoked);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it("a managed call and offboarding in one org cannot deadlock: the org row precedes the permission locks", async () => {
    const f = await seed();
    const member = randomUUID();
    await f.db.insertInto("accounts").values({ id: member, display_name: "M" }).execute();
    await f.db
      .insertInto("memberships")
      .values({ org_id: f.orgId, account_id: member, role: "member" })
      .execute();
    const held = deferred();
    const release = deferred();
    const recorder = k.app.get(ManagedDeviceContextRecorder);
    const realRecord = recorder.record.bind(recorder);
    let inWriter = false;
    vi.spyOn(recorder, "record").mockImplementation(async (input, h, sig) => {
      inWriter = true;
      return realRecord(input, h, sig);
    });
    const locks = k.app.get(PermissionAuthorityLock);
    const realAcquire = locks.acquire.bind(locks);
    vi.spyOn(locks, "acquire").mockImplementation(async (subject, intent) => {
      await realAcquire(subject, intent);
      if (inWriter && intent.kind === "admit") {
        // the writer's transaction holds the permission authority locks; pause it there
        inWriter = false;
        held.resolve();
        await release.promise;
      }
    });
    const managed = call(f);
    await held.promise;
    // offboarding: org admission, the org row, then the org permission lock exclusively
    const removal = withOrgScope(f.orgId, () =>
      k.app.get(MembersService).remove(f.orgId, member, f.accountId),
    );
    await expect
      .poll(async () =>
        Number(
          (
            await sql<{ n: string }>`select count(*) n from pg_locks l
              join pg_stat_activity a on a.pid = l.pid
              where not l.granted and a.datname = current_database()`.execute(raw)
          ).rows[0]?.n,
        ),
      )
      .toBeGreaterThan(0);
    release.resolve();
    const [a, b] = await Promise.allSettled([managed, removal]);
    expect(a.status === "rejected" ? String(a.reason) : "fulfilled").toBe("fulfilled");
    expect(b.status === "rejected" ? String(b.reason) : "fulfilled").toBe("fulfilled");
    expect(await managedPaths(f)).toHaveLength(1);
  });

  it("refuses a claimed call without the run's inherited fence (its org row would follow the authority locks)", async () => {
    const f = await seed();
    const err = await failure(
      withOrgScope(f.orgId, () =>
        k.app.get(RunExecution).withClaim(
          f.claim,
          () => true,
          () =>
            // the claim stays in context, the fence does not
            runOutsideTransaction(() =>
              inSandboxOperations(depsOf(), ctxOf(f), async () => {
                order.push("callback");
              }),
            ),
        ),
      ),
    );
    expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_FAILED_TEXT);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it("a rolled-back append notifies nothing and runs no callback", async () => {
    const f = await seed();
    const events = k.app.get(EventLog);
    const notify = vi.spyOn(events, "notify");
    const realAppend = events.appendIn.bind(events);
    vi.spyOn(events, "appendIn").mockImplementationOnce(async (c, e) => {
      await realAppend(c, e);
      throw Object.assign(new Error("connection lost"), { code: "08006" });
    });
    const err = await failure(call(f));
    expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_FAILED_TEXT);
    expect(notify).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it("a failed after-commit notification never replays the append, the preparation or the callback", async () => {
    const f = await seed();
    vi.spyOn(k.app.get(EventLog), "notify").mockRejectedValue(new Error("bus down"));
    const append = vi.spyOn(k.app.get(EventLog), "appendIn");
    await call(f);
    expect(append).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["prepare", "callback"]);
    expect(await managedPaths(f)).toHaveLength(1);
  });

  it("a revoked execution keeps its identity and records nothing", async () => {
    const f = await seed();
    // another execution claims the run: this claim's writes are fenced off
    await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).claim(f.conversationId, f.runId, randomUUID()),
    );
    const err = await failure(call(f));
    expect(err).toBeInstanceOf(ExecutionRevoked);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it("refuses outside the run's inherited claim wrapper even with plausible input", async () => {
    const f = await seed();
    const err = await failure(
      withOrgScope(f.orgId, () => inSandboxOperations(depsOf(), ctxOf(f), async () => "ran")),
    );
    expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_FAILED_TEXT);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it("a held instance without installed evidence is unavailable, with non-retry copy, before any callback", async () => {
    const f = await seed();
    vi.spyOn(k.app.get(PermissionFacts), "readHeldEnvironment").mockResolvedValue(null);
    const err = await failure(call(f));
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_UNAVAILABLE_TEXT);
    expect((err as ToolError).message).not.toMatch(/retry/i);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });

  it("a storage failure while reading the held evidence is the managed failure, not a provider error", async () => {
    const f = await seed();
    vi.spyOn(k.app.get(SandboxOperationAuthority), "workingRootFor").mockRejectedValue(
      Object.assign(new Error("connection lost"), { code: "08006" }),
    );
    const err = await failure(call(f));
    expect((err as ToolError).message).toBe(MANAGED_DEVICE_CONTEXT_FAILED_TEXT);
    expect(order).toEqual([]);
    expect(await managedPaths(f)).toEqual([]);
  });
});

/**
 * B-15 (Q1 option A): a cloud instance records the provider's permission support with a
 * kernel-built identity (provider plugin and version, handle, instance generation, recorded
 * applied limits) after create or resume under the lifecycle lease, so the managed route admits a
 * cloud device. A cloud device without an instance stays provisionable: its first managed call
 * provisions it and only then is admitted.
 */
describe("cloud installed evidence in the real lifecycle", () => {
  const CLOUD = "@cloud-evidence-test";
  let root: string;
  const register = (version: string, options: Parameters<typeof createFakeSandbox>[1] = {}) => {
    const base = createFakeSandbox(root, options);
    k.app.get(DeviceProviders).register({
      plugin: CLOUD,
      version,
      impl: {
        ...base,
        async stat(h, args, signal) {
          if (args.path.endsWith("/probe")) order.push("prepare");
          return base.stat(h, args, signal);
        },
      },
    });
  };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "cloud-evidence-"));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    register("v1");
  });

  /** One org, its owner and a root conversation bound to a cloud device without an instance. */
  async function seedCloud() {
    // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
    const s = await seedConversation(raw as any);
    const db = kernelDb(raw);
    await db
      .insertInto("memberships")
      .values({ org_id: s.orgId, account_id: s.accountId, role: "owner" })
      .execute();
    const deviceId = randomUUID();
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: s.orgId,
        owner_kind: "personal",
        owner_account_id: s.accountId,
        provider: CLOUD,
        name: "Cloud",
      })
      .execute();
    await db
      .updateTable("conversations")
      .set({ device_policy: "auto", device_id: deviceId, permission_profile: "request-approval" })
      .where("id", "=", s.conversationId)
      .execute();
    const run = await startRun(k, raw, s.conversationId, s.accountId);
    // no instance and no binding yet: the first managed call provisions it
    return { ...s, db, deviceId, generation: "", ...run };
  }
  const use = (f: Fixture) => ({
    orgId: f.orgId,
    deviceId: f.deviceId,
    holderConversationId: f.conversationId,
    actor: { accountId: f.accountId, conversationId: f.conversationId, runId: f.runId },
  });
  const resolveAdmission = (f: Fixture) =>
    withOrgScope(f.orgId, () =>
      k.app.get(SandboxOperationAuthority).resolve(use(f), "exec", new AbortController().signal),
    );
  const admission = (f: Fixture) =>
    resolveAdmission(f).then(
      () => "admitted",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
  const evidence = (f: Fixture) =>
    withOrgScope(f.orgId, () => k.app.get(PermissionFacts).readHeldEnvironment(f));
  it("a cloud device without an instance is provisioned by its first managed call, which records its evidence with the handle commit and is admitted", async () => {
    const f = await seedCloud();
    // before provisioning: honest about the missing instance, and still provisionable
    expect(await evidence(f)).toBeNull();
    expect(await admission(f)).toMatch(/not verified yet/);
    await call(f);
    expect(order).toEqual(["prepare", "callback"]);
    expect((await managedPaths(f)).map((p) => p.payload)).toEqual([
      {
        permissionContextVersion: 1,
        deviceId: f.deviceId,
        roots: DEFAULT_SANDBOX_ROOTS,
        workingRoot: DEFAULT_SANDBOX_ROOTS.workspace,
      },
    ]);
    expect(await evidence(f)).toMatchObject({ provider: CLOUD, roots: DEFAULT_SANDBOX_ROOTS });
    expect(await admission(f)).toBe("admitted");
  });

  it("a provider version change invalidates held evidence without probing", async () => {
    const f = await seedCloud();
    await call(f);
    const before = await evidence(f);
    register("v2");
    expect((await evidence(f))?.revision).not.toBe(before?.revision);
    expect(await admission(f)).toBe("admitted");
  });

  it("changed applied limits make the evidence unprobed", async () => {
    const f = await seedCloud();
    await call(f);
    await f.db
      .updateTable("device_instances")
      .set({
        instance_limits: JSON.stringify({
          mode: "sandbox",
          network: { kind: "allowlist", hosts: ["changed.example"] },
        }),
      })
      .where("device_id", "=", f.deviceId)
      .execute();
    expect(await evidence(f)).toBeNull();
    expect(await admission(f)).not.toBe("admitted");
  });

  it("a suspended instance stays readable without a resume; its resume records the evidence again", async () => {
    const f = await seedCloud();
    await call(f);
    const row = await f.db
      .selectFrom("device_instances")
      .select("handle")
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
    const provider = k.app.get(DeviceProviders).forDevice(CLOUD);
    if (!provider || !row.handle) throw new Error("expected a provisioned cloud instance");
    await provider.impl.suspend(row.handle, new AbortController().signal);
    await f.db
      .updateTable("device_instances")
      .set({ status: "suspended", suspended_at: new Date() })
      .where("device_id", "=", f.deviceId)
      .execute();
    const opsBefore = (await readFakeSandboxOps(root)).length;
    expect(await evidence(f)).not.toBeNull();
    expect(
      (
        await withOrgScope(f.orgId, () =>
          k.app.get(PermissionFacts).scope(f.orgId, f.deviceId, null, null),
        )
      ).availability.state,
    ).toBe("supported");
    expect(await admission(f)).toBe("admitted");
    // readers never probe, resume or provision
    expect((await readFakeSandboxOps(root)).length).toBe(opsBefore);
    await call(f);
    expect((await readFakeSandboxOps(root)).slice(opsBefore).map((op) => op[0])).toContain(
      "resume",
    );
    expect(await evidence(f)).not.toBeNull();
  });

  const setOuter = (f: Fixture, hosts: string[]) =>
    f.db
      .updateTable("orgs")
      .set({
        settings: sql`COALESCE(settings,'{}'::jsonb) || ${JSON.stringify({ deviceNetwork: { hosts } })}::jsonb`,
      })
      .where("id", "=", f.orgId)
      .execute();
  const appliedLimits = async (f: Fixture) =>
    (
      await f.db
        .selectFrom("device_instances")
        .select("instance_limits")
        .where("device_id", "=", f.deviceId)
        .executeTakeFirstOrThrow()
    ).instance_limits as { network?: { hosts?: string[] }; unapplied?: unknown } | null;

  it("a host-only narrowing is refused until the next use applies it, then admitted on the new outer network", async () => {
    const f = await seedCloud();
    await setOuter(f, ["a.example", "b.example"]);
    await call(f);
    expect((await appliedLimits(f))?.network?.hosts).toEqual(["a.example", "b.example"]);
    expect(await admission(f)).toBe("admitted");
    // narrowed: the running instance still allows b.example, so it is not installed authority
    await setOuter(f, ["a.example"]);
    expect(await admission(f)).toMatch(/not verified yet/);
    // the next use applies the narrowing under the exclusive lease and records the evidence again
    await call(f);
    expect((await appliedLimits(f))?.network?.hosts).toEqual(["a.example"]);
    expect(await admission(f)).toBe("admitted");
  });

  it("a provider without allowlist support cannot publish a narrowing", async () => {
    register("v1", { egressAllowlist: false });
    const f = await seedCloud();
    await call(f);
    expect(await admission(f)).toBe("admitted");
    await setOuter(f, ["a.example"]);
    await expect(resolveAdmission(f)).rejects.toMatchObject({
      code: "device.provider_no_allowlist",
    });
    await expect(call(f)).rejects.toMatchObject({
      name: "ToolError",
      kind: "unavailable",
      message:
        "This device provider cannot enforce the organization's network allowlist. Use a device that supports allowlists or ask an org admin to review the device network settings.",
    });
    expect(await evidence(f)).toBeNull();
    expect(await admission(f)).not.toBe("admitted");
  });

  it("a pending network publication blocks held evidence until committed", async () => {
    const f = await seedCloud();
    await call(f);
    const limits = await appliedLimits(f);
    await f.db
      .updateTable("device_instances")
      .set({ instance_limits: JSON.stringify({ ...limits, pending: limits }) })
      .where("device_id", "=", f.deviceId)
      .execute();
    expect(await evidence(f)).toBeNull();
    expect(await admission(f)).not.toBe("admitted");
  });

  it("attachment preparation accepts exactly the call's attachmentsDir and refuses any other directory", async () => {
    const f = await seedCloud();
    const own = (r: SandboxRoots) => attachmentsDir(r, f.conversationId);
    const write = (dir: (r: SandboxRoots) => string): Preparation => ({
      purpose: "attachments",
      roots: (r) => [dir(r)],
      run: async ({ p, roots, signal }) => {
        await p.writeFile(`${dir(roots)}/a.txt`, new TextEncoder().encode("hi"), signal);
      },
    });
    // the directory FetchAttachment writes to: the copy is admitted
    await call(f, depsOf(), f.claim, write(own));
    // the full conversation id (the old scheme), a sibling and the parent are outside it
    for (const other of [
      (r: SandboxRoots) => `${r.workspace}/attachments/${f.conversationId}`,
      (r: SandboxRoots) => `${own(r)}x`,
      (r: SandboxRoots) => attachmentsRoot(r),
      (r: SandboxRoots) => attachmentsDir(r, randomUUID()),
    ]) {
      const err = await failure(call(f, depsOf(), f.claim, write(other)));
      expect(String((err as Error).message)).toMatch(/trusted|outside|denied|refused/i);
    }
  });

  async function startRead(f: Fixture) {
    return startCall(f, "Read");
  }
  async function startCall(f: Fixture, toolKey: string) {
    const callCtx = ctxOf(f);
    const conv = await f.db
      .selectFrom("conversations")
      .select("last_seq")
      .where("id", "=", f.conversationId)
      .executeTakeFirstOrThrow();
    const seq = Number(conv.last_seq) + 1;
    await f.db
      .insertInto("conversation_events")
      .values({
        conversation_id: f.conversationId,
        org_id: f.orgId,
        run_id: f.runId,
        seq,
        type: "tool_call_started",
        payload: JSON.stringify({ callId: callCtx.callId, toolKey }),
      })
      .execute();
    await f.db
      .updateTable("conversations")
      .set({ last_seq: seq })
      .where("id", "=", f.conversationId)
      .execute();
    return callCtx;
  }

  it("keeps a live historical once grant out of the admitted and dispatched instance rules", async () => {
    const f = await seedCloud();
    await setOuter(f, ["a.example"]);
    await call(f);
    const id = randomUUID();
    const blocked = "outside.example";
    await sql`INSERT INTO capybara.approvals(id,org_id,conversation_id,run_id,call_id,tool_key,requested_for,status,scope,decided_by,decided_at,expires_at,spec_hash,attempt,kind,detail)
      VALUES(${id},${f.orgId},${f.conversationId},${f.runId},'old-public','Bash',${f.accountId},'approved','once',${f.accountId},now(),now()+interval '1 day','network',1,'network',
      ${JSON.stringify({ deviceId: f.deviceId, hosts: [{ host: blocked, port: 443 }], grantedHosts: [blocked], outcome: "once", appliesAt: "next-command", command: "curl outside.example", description: null, result: { content: "blocked", isError: true } })}::jsonb)`.execute(
      raw,
    );
    const subject = { orgId: f.orgId, runId: f.runId, deviceId: f.deviceId };
    const grants = k.app.get(NetworkGrants);
    expect(
      (await withOrgScope(f.orgId, () => grants.runState(f.runId, f.deviceId))).granted,
    ).toEqual(new Set([blocked]));
    const rules = {
      writeRoots: "instance",
      privateHosts: [],
      publicNetwork: { allowlist: ["a.example"] },
    };
    expect((await resolveAdmission(f)).rules).toEqual(rules);
    const provider = k.app.get(DeviceProviders).forDevice(CLOUD);
    if (!provider) throw new Error("missing instance provider");
    const stat = vi.spyOn(provider.impl, "stat");
    const ctx = await startRead(f);
    try {
      await withOrgScope(f.orgId, () =>
        k.app.get(RunExecution).withClaim(
          f.claim,
          () => true,
          () =>
            inSandboxOperations(depsOf(), ctx, async (s) =>
              s.p.stat(s.h, s.roots.workspace, s.signal),
            ),
        ),
      );
      expect(stat).toHaveBeenCalledOnce();
      expect(stat.mock.calls[0]?.[1].rules).toEqual(rules);
      expect(await withOrgScope(f.orgId, () => grants.forExec(subject))).toBeUndefined();
    } finally {
      stat.mockRestore();
    }
  });

  it("a stat refused before send has no effect or journal entry", async () => {
    register("v1");
    const base = k.app.get(DeviceProviders).forDevice(CLOUD);
    if (!base) throw new Error("expected the cloud provider");
    const f = await seedCloud();
    await call(f);
    // the device's connection changed before the stat was sent
    k.app.get(DeviceProviders).register({
      ...base,
      impl: {
        ...base.impl,
        async stat() {
          throw new DeviceRequestNotSentError("connection changed before stat was sent");
        },
      },
    });
    // the canonical started call the operation's admission reads
    const callCtx = await startRead(f);
    const err = await failure(
      withOrgScope(f.orgId, () =>
        k.app.get(RunExecution).withClaim(
          f.claim,
          () => true,
          () =>
            inSandboxOperations(depsOf(), callCtx, async (s) =>
              s.p.stat(s.h, `${s.roots.workspace}/probe`, s.signal),
            ),
        ),
      ),
    );
    // the tool route maps the typed refusal to its kernel-written text (nothing ran; safe to retry)
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).message).toBe(DEVICE_REQUEST_NOT_SENT_TOOL_TEXT);
    expect(
      await f.db
        .selectFrom("sandbox_operation_intents")
        .select("operation_id")
        .where("device_id", "=", f.deviceId)
        .execute(),
    ).toEqual([]);
  });

  it("an instance gone before the request was sent is not_sent, rebuilt, and a retry runs (#643)", async () => {
    register("v1");
    const base = k.app.get(DeviceProviders).forDevice(CLOUD);
    if (!base) throw new Error("expected the cloud provider");
    const f = await seedCloud();
    await call(f);
    const instance = () =>
      f.db
        .selectFrom("device_instances")
        .select(["handle", "created_at"])
        .where("device_id", "=", f.deviceId)
        .executeTakeFirstOrThrow();
    const before = await instance();
    // the provider finds the instance gone before contacting the machine, once
    let refusals = 0;
    k.app.get(DeviceProviders).register({
      ...base,
      impl: {
        ...base.impl,
        async stat(...args) {
          if (refusals++ === 0)
            throw new DeviceRequestNotSentError("the machine changed", {
              cause: new SandboxGoneError("the instance is gone"),
            });
          return base.impl.stat(...args);
        },
      },
    });
    const statCall = async () => {
      // the canonical started call the operation's admission reads
      const callCtx = ctxOf(f);
      const conv = await f.db
        .selectFrom("conversations")
        .select("last_seq")
        .where("id", "=", f.conversationId)
        .executeTakeFirstOrThrow();
      const seq = Number(conv.last_seq) + 1;
      await f.db
        .insertInto("conversation_events")
        .values({
          conversation_id: f.conversationId,
          org_id: f.orgId,
          run_id: f.runId,
          seq,
          type: "tool_call_started",
          payload: JSON.stringify({ callId: callCtx.callId, toolKey: "Read" }),
        })
        .execute();
      await f.db
        .updateTable("conversations")
        .set({ last_seq: seq })
        .where("id", "=", f.conversationId)
        .execute();
      return withOrgScope(f.orgId, () =>
        k.app.get(RunExecution).withClaim(
          f.claim,
          () => true,
          () =>
            inSandboxOperations(depsOf(), callCtx, async (s) =>
              s.p.stat(s.h, `${s.roots.workspace}/probe`, s.signal),
            ),
        ),
      );
    };
    const err = await failure(statCall());
    // nothing ran: the not-sent text (safe to retry), never the unknown outcome
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).message).toBe(DEVICE_REQUEST_NOT_SENT_TOOL_TEXT);
    const rows = await f.db
      .selectFrom("sandbox_operation_intents")
      .select(["state", "outcome_unknown"])
      .where("device_id", "=", f.deviceId)
      .execute();
    expect(rows).toEqual([]);
    // the gone instance was rebuilt on the kept files at once
    const after = await instance();
    expect(after.created_at.getTime()).not.toBe(before.created_at.getTime());
    // and the retry (a new call) runs on it
    await statCall();
    expect(refusals).toBe(2);
  });

  it.each([
    ["succeeds", false],
    ["fails", true],
  ] as const)(
    "a network refusal (#2312 C4b) whose republication %s: a write answers exactly what it recorded, live and replayed; a read retries in place",
    async (_outcome, failRepublish) => {
      register("v1");
      const base = k.app.get(DeviceProviders).forDevice(CLOUD);
      if (!base) throw new Error("expected the cloud provider");
      const f = await seedCloud();
      await call(f);
      // the device's network diverges from its confirmed publication: a call inside a use
      // refuses, the kernel's own republication (outside it) publishes it again or fails
      const state = { diverged: true, inFn: false, republishes: 0, refusals: 0, writes: 0 };
      const gate = () => {
        if (!state.diverged) return;
        if (state.inFn) {
          state.refusals++;
          throw new NetworkRepublishRequiredError({ allowlist: [] }, "1");
        }
        state.republishes++;
        if (failRepublish) throw new Error("the engine refused the proxy create");
        state.diverged = false;
      };
      k.app.get(DeviceProviders).register({
        ...base,
        impl: {
          ...base.impl,
          async stat(...args) {
            gate();
            return base.impl.stat(...args);
          },
          async writeFile(...args) {
            gate();
            state.writes++;
            return base.impl.writeFile(...args);
          },
        },
      });
      const run = (callCtx: BuiltinCallContext, method: "stat" | "writeFile") =>
        withOrgScope(f.orgId, () =>
          k.app.get(RunExecution).withClaim(
            f.claim,
            () => true,
            () =>
              inSandboxOperations(depsOf(), callCtx, async (s) => {
                state.inFn = true;
                try {
                  const path = `${s.roots.workspace}/net.txt`;
                  return method === "stat"
                    ? await s.p.stat(s.h, path, s.signal)
                    : await s.p.writeFile(s.h, path, new Uint8Array([1]), s.signal);
                } finally {
                  state.inFn = false;
                }
              }),
          ),
        );
      // a write consumed its identity: nothing ran, one republication before the answer
      const write = await startCall(f, "Write");
      const err = await failure(run(write, "writeFile"));
      expect(err).toBeInstanceOf(ToolError);
      const live = (err as ToolError).message;
      expect(live).toBe(NETWORK_CONSUMED_TEXT);
      expect(state).toMatchObject({ republishes: 1, refusals: 1, writes: 0 });
      // the live answer is the recorded one, byte for byte
      const recorded = await f.db
        .selectFrom("sandbox_operation_intents")
        .select(["state", "result"])
        .where("device_id", "=", f.deviceId)
        .where("call_id", "=", write.callId)
        .executeTakeFirstOrThrow();
      const stored =
        typeof recorded.result === "string" ? JSON.parse(recorded.result) : recorded.result;
      expect(recorded.state).toBe("completed");
      expect(stored).toEqual({ $failure: { kind: "not_sent", message: live } });
      // the same call again (its identity's replay) answers the same text and sends nothing
      for (let n = 0; n < 2; n++) {
        const again = await failure(run(write, "writeFile"));
        expect(again).toBeInstanceOf(ToolError);
        expect((again as ToolError).message).toBe(live);
      }
      expect(state).toMatchObject({ republishes: 1, refusals: 1, writes: 0 });
      if (failRepublish) return;
      // the model's next call runs at once
      await run(await startCall(f, "Write"), "writeFile");
      expect(state).toMatchObject({ republishes: 1, refusals: 1, writes: 1 });
      // a read refused the same way: one republication, then the use runs once more and succeeds
      state.diverged = true;
      await run(await startCall(f, "Read"), "stat");
      expect(state).toMatchObject({ republishes: 2, refusals: 2, diverged: false });
    },
  );

  it("a read retry reruns the whole use: a write before it answers its recorded result and is not sent again (#2312 C4b review)", async () => {
    register("v1");
    const base = k.app.get(DeviceProviders).forDevice(CLOUD);
    if (!base) throw new Error("expected the cloud provider");
    const f = await seedCloud();
    await call(f);
    const state = { diverged: false, inFn: false, republishes: 0, refusals: 0, writes: 0 };
    k.app.get(DeviceProviders).register({
      ...base,
      impl: {
        ...base.impl,
        async stat(...args) {
          if (state.diverged) {
            if (state.inFn) {
              state.refusals++;
              throw new NetworkRepublishRequiredError({ allowlist: [] }, "1");
            }
            state.republishes++;
            state.diverged = false;
          }
          return base.impl.stat(...args);
        },
        async writeFile(...args) {
          state.writes++;
          const written = await base.impl.writeFile(...args);
          // the proxy goes away between the write and the read of the same use
          if (state.writes === 1) state.diverged = true;
          return written;
        },
      },
    });
    const ctx = await startCall(f, "Edit");
    let uses = 0;
    const found = await withOrgScope(f.orgId, () =>
      k.app.get(RunExecution).withClaim(
        f.claim,
        () => true,
        () =>
          inSandboxOperations(depsOf(), ctx, async (s) => {
            uses++;
            state.inFn = true;
            try {
              const path = `${s.roots.workspace}/rerun.txt`;
              await s.p.writeFile(s.h, path, new Uint8Array([1, 2]), s.signal);
              return await s.p.stat(s.h, path, s.signal);
            } finally {
              state.inFn = false;
            }
          }),
      ),
    );
    // the use ran twice, the write was dispatched once: the rerun took its recorded result
    expect(uses).toBe(2);
    expect(state).toMatchObject({ writes: 1, republishes: 1, refusals: 1 });
    expect(found).toMatchObject({ value: { size: 2, isDir: false } });
    const rows = await f.db
      .selectFrom("sandbox_operation_intents")
      .select(["state"])
      .where("device_id", "=", f.deviceId)
      .where("call_id", "=", ctx.callId)
      .execute();
    expect(rows).toEqual([{ state: "completed" }]);
  });
});
