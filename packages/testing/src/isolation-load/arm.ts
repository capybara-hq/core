import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CapacityConfig,
  closeKernelApp,
  createDb,
  createLogger,
  ExtensionHost,
  ExtensionRegistry,
  ISOLATED_PG_ACQUIRE_DIAGNOSTICS,
  ISOLATED_SERVING_DIAGNOSTICS,
  type IsolatedPgAcquireDiagnostic,
  type IsolatedServingDiagnostic,
  KERNEL_FIXTURE_TRUST,
  KernelConfigSchema,
  kernelAppHttp,
  kernelDb,
  startKernelApp,
  withOrgScope,
} from "@capybara-hq/kernel";
import type { ToolCallContext, ToolResult } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { createFreshDatabase } from "../containers.js";
import { fakeExtensionEntry } from "../fixtures.js";
import {
  createLocalAccount,
  createOrg,
  enableOrgExtension,
  type KernelApp,
  type KernelRequest,
  login,
  testKernelConfig,
  waitFor,
} from "../kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../rls-test-db.js";
import { type HeavyPhaseCpu, replicaCpuDiagnostics } from "./cpu-diagnostics.js";
import { FIXTURE_NAMES, type Infra, WORKLOADS, type Workload } from "./infra.js";

export type ArmKind = "control" | "isolated";

export interface ArmReplica {
  index: number;
  app: KernelApp;
  host: ExtensionHost;
  registry: ExtensionRegistry;
}

/** The fixture's answer: its own timestamps and counters (see the fixtures). */
export interface FixtureAnswer {
  diagnosticCallId?: string;
  startedAt: number;
  finishedAt: number;
  serving?: Omit<IsolatedServingDiagnostic, "callId">;
  firstDeltaAt?: number;
  deltas?: number;
}

export interface Arm {
  kind: ArmKind;
  orgId: string;
  /** Name of the arm's database on the shared server (for backend sampling). */
  database: string;
  replicas: ArmReplica[];
  startHeavyCpu?(): () => HeavyPhaseCpu;
  pgAcquires?: readonly IsolatedPgAcquireDiagnostic[];
  /**
   * Invokes a workload's tool on one replica the way the tool pipeline does: the registered handler
   * under the org scope, with the call context and the caller's effective config.
   */
  call(
    replica: number,
    workload: Workload,
    input: unknown,
    accountId: string,
  ): Promise<FixtureAnswer>;
  /**
   * Fences the replica's cached grants for the org, as a received catalog hint does: the next
   * isolated admission re-reads the grant (cold grant). A no-op on the control arm.
   */
  fenceGrant(replica: number): void;
  /** Switches a workload's extension off in the org through the org admin route on `replica`. */
  disable(replica: number, workload: Workload): Promise<void>;
  /**
   * Drops the catalog hints the replica would act on (its grant refresh and remote revocation)
   * and its periodic grant revalidation, as if the hint was lost and no reconcile ran: only the
   * grant epoch can still revoke there. Used by the sibling-replica revocation check.
   */
  dropHints(replica: number): void;
  close(): Promise<void>;
}

/** Agent and conversation of the synthetic calls; the fixtures never read them. */
const CALL_SHAPE = { agentId: "isolation-load-agent", conversationId: "isolation-load" };

const LOAD_TIMEOUT_MS = 120_000;
const CALL_DEADLINE_MS = 60_000;

function parseAnswer(result: unknown): FixtureAnswer {
  const content = (result as ToolResult | undefined)?.content?.[0];
  if (content?.type !== "text") throw new Error("The fixture returned no text content");
  const answer = JSON.parse(content.text) as FixtureAnswer & { fixtureFailure?: unknown };
  if (answer.fixtureFailure) {
    throw Object.assign(new Error("The diagnostic fixture failed"), {
      code: "failed",
      fixtureFailure: answer.fixtureFailure,
    });
  }
  return answer;
}

/**
 * An isolated fixture's `ctx.net` request is approved by a domain in its manifest or by one of the
 * org's internal endpoint allowances. The fake servers listen on loopback, which neither the
 * manifest nor the super admin route accepts, so their exact origins are seeded as allowances
 * directly (test setup; the kernel only reads these rows). Requests to them then go through the
 * same broker check as any approved origin. `net.allowInsecureLoopback` lets them connect.
 */
async function allowFakeOrigins(adminUrl: string, orgId: string, urls: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    for (const url of urls) {
      await client.query(
        `INSERT INTO capybara.org_network_allowances (id, org_id, entry)
         VALUES ($1, $2, $3) ON CONFLICT (org_id, entry) DO NOTHING`,
        [randomUUID(), orgId, new URL(url).origin],
      );
    }
  } finally {
    await client.end();
  }
}

/**
 * Starts one arm: a fresh database on the shared server, `replicas` kernel applications in this
 * process and one org with the three fixture extensions on. The control arm loads the fixtures in
 * process (fixture trust); the isolated arm loads their packed archives without fixture trust and
 * with `extensionHost.isolation`, which is what makes the kernel run them isolated. Nothing in the
 * capability catalog changes.
 */
export async function startArm(opts: {
  kind: ArmKind;
  replicas: number;
  infra: Infra;
  workDir: string;
  /** `extensionHost.capacity` of every replica (only the isolated arm reads it). */
  capacity?: CapacityConfig;
}): Promise<Arm> {
  const { kind, infra } = opts;
  if (kind === "isolated" && !infra.isolation) {
    throw new Error("The isolated arm needs the isolation profile");
  }
  const cleanup: (() => Promise<unknown>)[] = [];
  const cpu = replicaCpuDiagnostics(opts.replicas);
  cleanup.push(async () => cpu.close());
  const serving = new Map<string, IsolatedServingDiagnostic | undefined>();
  const pgAcquires: IsolatedPgAcquireDiagnostic[] = [];
  if (kind === "isolated") {
    const pgDiagnostics = channel(ISOLATED_PG_ACQUIRE_DIAGNOSTICS);
    const receivePg = (event: unknown) => {
      pgAcquires.push(event as IsolatedPgAcquireDiagnostic);
    };
    pgDiagnostics.subscribe(receivePg);
    cleanup.push(async () => pgDiagnostics.unsubscribe(receivePg));
    const diagnostics = channel(ISOLATED_SERVING_DIAGNOSTICS);
    const receive = (event: unknown) => {
      const sample = event as IsolatedServingDiagnostic;
      if (serving.has(sample.callId)) serving.set(sample.callId, sample);
    };
    diagnostics.subscribe(receive);
    cleanup.push(async () => diagnostics.unsubscribe(receive));
  }
  const close = async () => {
    for (const fn of cleanup.reverse()) await fn().catch(() => {});
  };
  try {
    const fresh = await createFreshDatabase(infra.pgAdminUrl);
    cleanup.push(() => fresh.drop());
    await registerTestExtensionNames(FIXTURE_NAMES);
    const prepared = await prepareRlsTestDb({
      ...KernelConfigSchema.shape.db.parse({ url: fresh.url }),
      rls: "enforce",
      poolMax: 10,
    });
    const logDir = join(opts.workDir, "logs");
    if (kind === "isolated") {
      const timings: unknown[] = [];
      const replies: unknown[] = [];
      const diagnosticChannels = [
        [
          channel("capybara.test.isolation-load.broker-timing"),
          timings,
          "isolated-broker-timing.json",
        ],
        [channel("capybara.test.isolation-load.reply"), replies, "isolated-reply.json"],
      ] as const;
      for (const [entry, samples, filename] of diagnosticChannels) {
        const receive = (sample: unknown) => {
          samples.push(sample);
        };
        entry.subscribe(receive);
        cleanup.push(async () => {
          entry.unsubscribe(receive);
          await writeFile(join(logDir, filename), JSON.stringify(samples));
        });
      }
      const errors: unknown[] = [];
      const failure = channel("capybara.test.isolation-load.broker-error");
      const receive = (sample: unknown) => errors.push(sample);
      failure.subscribe(receive);
      cleanup.push(async () => {
        failure.unsubscribe(receive);
        await writeFile(join(logDir, "isolated-broker-errors.json"), JSON.stringify(errors));
      });
    }
    await mkdir(logDir, { recursive: true });
    const log = createWriteStream(join(logDir, `kernel-${kind}.log`), { flags: "a" });
    cleanup.push(() => new Promise((resolve) => log.end(resolve)));
    const logger = createLogger("warn", {
      write: (line: string) => log.write(line.endsWith("\n") ? line : `${line}\n`),
    });
    const isolation = infra.isolation;
    const extensions =
      kind === "isolated" && isolation
        ? isolation.archives
        : FIXTURE_NAMES.map((name) => fakeExtensionEntry(name));
    const replicas: ArmReplica[] = [];
    for (let index = 0; index < opts.replicas; index++) {
      const config = testKernelConfig(
        { pg: prepared.url, redis: infra.redisUrl },
        {
          extensions,
          roles: ["api", "worker"],
          db: prepared,
          extensionHost: {
            dir: join(opts.workDir, `cache-${kind}-${index}`),
            ...(opts.capacity && { capacity: opts.capacity }),
            ...(kind === "isolated" &&
              isolation && {
                isolation: {
                  engineUrl: isolation.engineUrl,
                  image: isolation.image,
                  socketDir: isolation.socketDir,
                  postgresSocket: isolation.postgresSocket,
                },
              }),
          },
        },
      );
      const app = await cpu.run(index, () =>
        startKernelApp(
          config,
          {
            env: {},
            logger,
            ...(kind === "control" && { [KERNEL_FIXTURE_TRUST]: true }),
          },
          { signals: new EventEmitter() },
        ),
      );
      cleanup.push(() => closeKernelApp(app));
      replicas.push({
        index,
        app,
        host: app.get(ExtensionHost),
        registry: app.get(ExtensionRegistry),
      });
    }
    const handler = (replica: ArmReplica, workload: Workload) => {
      const { plugin, tool } = WORKLOADS[workload];
      return replica.registry.current(plugin)?.tools.find((t) => t.spec.name === tool)?.handler;
    };
    await waitFor(
      async () =>
        replicas.every((replica) =>
          (Object.keys(WORKLOADS) as Workload[]).every((w) => handler(replica, w)),
        ),
      LOAD_TIMEOUT_MS,
      `the fixture tools on every ${kind} replica (see logs/kernel-${kind}.log)`,
      100,
    );

    const raw = createDb(prepared.url, 2);
    cleanup.push(() => raw.destroy());
    const first = replicas[0];
    if (!first) throw new Error("An arm needs at least one replica");
    const ownerLogin = `load-owner-${kind}`;
    await createLocalAccount(kernelDb(raw), ownerLogin);
    const requests: KernelRequest[] = [];
    for (const replica of replicas) {
      requests.push(await login({ http: kernelAppHttp(replica.app) }, ownerLogin));
    }
    const owner = requests[0] as KernelRequest;
    const orgId = await createOrg(owner, "Isolation load");
    for (const name of FIXTURE_NAMES) await enableOrgExtension(owner, orgId, name);
    await allowFakeOrigins(fresh.url, orgId, [
      ...new Set([infra.model.url, infra.channel.url, infra.mcp.url, infra.heavyMcpUrl]),
    ]);

    return {
      kind,
      orgId,
      database: new URL(fresh.url).pathname.slice(1),
      replicas,
      startHeavyCpu: () => cpu.start(),
      pgAcquires,
      async call(index, workload, input, accountId) {
        const replica = replicas[index];
        const run = replica && handler(replica, workload);
        if (!run)
          throw Object.assign(new Error("The fixture tool is not loaded"), { code: "unloaded" });
        const callId = randomUUID();
        const meta: ToolCallContext = {
          orgId,
          accountId,
          ...CALL_SHAPE,
          rootConversationId: CALL_SHAPE.conversationId,
          callId,
          idempotencyKey: createHash("sha256").update(callId).digest("hex"),
          signal: AbortSignal.timeout(CALL_DEADLINE_MS),
          // The tool pipeline resolves the effective config once and passes it; these fixtures
          // have none. Neither arm resolves config in the adapter, so the config work is equal.
          config: undefined,
          role: "member",
        };
        if (kind === "isolated" && workload === "connector") serving.set(callId, undefined);
        try {
          const answer = parseAnswer(
            await cpu.run(index, () => withOrgScope(orgId, () => run(input, meta))),
          );
          const diagnostic = serving.get(callId);
          if (diagnostic) {
            const { callId: _callId, ...timing } = diagnostic;
            answer.serving = timing;
          }
          return Object.assign(answer, { diagnosticCallId: callId });
        } finally {
          serving.delete(callId);
        }
      },
      fenceGrant(index) {
        void replicas[index]?.host.refreshIsolatedOrgIntent(orgId).catch(() => {});
      },
      async disable(index, workload) {
        const req = requests[index] ?? owner;
        const res = await req({
          method: "PUT",
          url: `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions/${WORKLOADS[workload].plugin}`,
          payload: { enabled: false },
        });
        if (res.statusCode !== 200) {
          throw new Error(`Disabling ${workload} answered HTTP ${res.statusCode}: ${res.body}`);
        }
      },
      dropHints(index) {
        const host = replicas[index]?.host;
        if (!host) return;
        Object.assign(host, {
          revokeIsolatedInvocations: () => {},
          refreshIsolatedOrgIntent: async () => {},
          revalidateIsolatedInvocations: async () => {},
        });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
