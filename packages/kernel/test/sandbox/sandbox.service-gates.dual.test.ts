import { randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { createLogger } from "../../src/log.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { KERNEL_VERSION } from "../../src/version.js";
import { truncateTables } from "../helpers/db.js";
import { managedUseOn } from "../helpers/managed-calls.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import { seedConversation as seedRootConversation } from "../helpers/tool-fixtures.js";

/** An exclusive lifecycle lease serializes creation of one device instance across two replicas. */

/** The in-process provider both replicas register for the racing device. */
const PROVIDER = "@lease-dual-test";

let pg: TestContainer, redis: TestContainer, raw: ReturnType<typeof createDb>;
const kernels: TestKernel[] = [];
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = KernelConfigSchema.parse({
    db: { url: pg.url, poolMax: 6 },
    redis: { url: redis.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0 },
    roles: ["api"],
  });
  for (let i = 0; i < 2; i++)
    kernels.push(
      await startKernel(config, { env: {}, logger: createLogger("error", { write: () => {} }) }),
    );
  raw = createDb(pg.url, 3);
});
afterAll(async () => {
  for (const k of kernels) await k.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.devices, capybara.device_instances, capybara.outbox, capybara.device_generation_high_water, capybara.device_permission_reports",
  );
});

const db = () => kernelDb(raw);

/** A root conversation of a member account (a managed call's actor must be an org member). */
async function seedConversation(r: typeof raw) {
  const seed = await seedRootConversation(r);
  await kernelDb(r)
    .insertInto("memberships")
    .values({ org_id: seed.orgId, account_id: seed.accountId, role: "owner" })
    .execute();
  return seed;
}

/** Another root conversation of the holder's account on its device (a second holder). */
async function secondHolder(ctx: UseCtx, agentId: string): Promise<UseCtx> {
  const conversationId = randomUUID();
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, device_id)
    VALUES (${conversationId}, ${ctx.orgId}, ${agentId}, ${ctx.actor.accountId},
      ${ctx.deviceId})`.execute(raw);
  return { ...ctx, holderConversationId: conversationId, actor: { ...ctx.actor, conversationId } };
}

interface UseCtx {
  orgId: string;
  deviceId: string;
  holderConversationId: string;
  actor: { accountId: string; conversationId: string };
}
const signal = () => AbortSignal.timeout(30_000);
const ROOTS = { ...DEFAULT_SANDBOX_ROOTS, workspace: "/Users/owner/capybara" };

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

/** One device's lifecycle as each replica's in-process provider sees it (creates recorded). */
function fakeProvider(creates: string[]): DeviceProvider {
  const handle = (name: string): SandboxHandle => ({
    id: name.replace(/^cap-device-/, ""),
    roots: ROOTS,
  });
  return {
    concurrentExec: true,
    sessionIsolation: false,
    async createFileSystem({ name }: { name: string }) {
      return { id: name };
    },
    async destroyFileSystem() {},
    async destroyFileSystemByName() {},
    async create({ name }: { name: string }) {
      creates.push(name);
      return handle(name);
    },
    async resume() {
      return "resumed";
    },
    async suspend() {},
    async destroy() {},
    async destroyByName() {},
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false };
    },
    async killAll() {},
    async killTagged() {},
    async readFile() {
      return null;
    },
    async writeFile() {},
    async stat() {
      return null;
    },
  } as unknown as DeviceProvider;
}

/** A device of {@link PROVIDER} both replicas reach, each with its own registered provider. */
async function device() {
  const seed = await seedConversation(raw);
  const deviceId = randomUUID();
  await db()
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: seed.orgId,
      owner_kind: "personal",
      owner_account_id: seed.accountId,
      provider: PROVIDER,
      name: "Laptop",
    })
    .execute();
  const creates: string[] = [];
  for (const k of kernels)
    k.app
      .get(DeviceProviders)
      .register({ plugin: PROVIDER, version: KERNEL_VERSION, impl: fakeProvider(creates) });
  const ctx = {
    orgId: seed.orgId,
    deviceId,
    holderConversationId: seed.conversationId,
    actor: { accountId: seed.accountId, conversationId: seed.conversationId },
  };
  return { ...seed, deviceId, ctx, creates };
}

/** Resolves once `replica` has tried to take a lease on the device. */
function leaseAttempt(replica: number) {
  const tried = barrier();
  const leases = kernels[replica]?.app.get(SandboxLeases);
  if (!leases) throw new Error("missing replica");
  for (const method of ["tryExclusive", "tryShared"] as const) {
    const original = leases[method].bind(leases) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(leases, method).mockImplementation((async (...args: unknown[]) => {
      tried.resolve();
      return original(...args);
    }) as never);
  }
  return tried.promise;
}

/** The replica's kernel. */
const kernel = (replica: number): TestKernel => {
  const k = kernels[replica];
  if (!k) throw new Error("missing replica");
  return k;
};

/** One managed use of the device on `replica` (a tool call of a claimed run of the holder). */
const use = <T = string>(
  replica: number,
  ctx: UseCtx,
  fn: () => Promise<T> = async () => "entered" as T,
): Promise<T> => managedUseOn(kernel(replica), raw, ctx, fn, signal());

it("two replicas racing on a fresh device create one instance and both enter it", async () => {
  const f = await device();
  // each replica's use is a tool call of its own conversation on the device
  const other = await secondHolder(f.ctx, f.agentId);
  const tried = leaseAttempt(1);
  const first = use(0, f.ctx);
  const second = use(1, other);
  await tried;
  expect(await Promise.all([first, second])).toEqual(["entered", "entered"]);
  expect(f.creates).toHaveLength(1);
});
