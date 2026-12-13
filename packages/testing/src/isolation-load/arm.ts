import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  type CapacityConfig,
  createDb,
  type IsolatedPgAcquireDiagnostic,
  KernelConfigSchema,
  kernelDb,
} from "@capybara-hq/kernel";
import pg from "pg";
import { createFreshDatabase } from "../containers.js";
import { fakeExtensionEntry } from "../fixtures.js";
import { createLocalAccount, testKernelConfig } from "../kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../rls-test-db.js";
import type { MetricPoint } from "./host-metrics.js";
import { FIXTURE_NAMES, type Infra, upstreamUrls, type Workload } from "./infra.js";
import type { LoadWorker } from "./process-group.js";
import type { Phase, ProcessPhase } from "./process-metrics.js";
import type { CallResult } from "./process-protocol.js";
import type { ServiceProbe } from "./resource-diagnostics.js";

export type ArmKind = "control" | "isolated";

export interface ArmReplica {
  index: number;
  pid: number;
}

export interface Arm {
  kind: ArmKind;
  orgId: string;
  /** Name of the arm's database on the shared server for backend sampling. */
  database: string;
  replicas: ArmReplica[];
  call(replica: number, workload: Workload, input: unknown, accountId: string): Promise<CallResult>;
  fenceGrant(replica: number): Promise<void>;
  disable(replica: number, workload: Workload): Promise<void>;
  dropHints(replica: number): Promise<void>;
  phase(phase: Phase | null): Promise<(ProcessPhase | null)[]>;
  metrics(): Promise<MetricPoint[]>;
  pgAcquires(): Promise<IsolatedPgAcquireDiagnostic[]>;
  serviceProbes(): Promise<ServiceProbe[][]>;
  close(): Promise<void>;
}

/**
 * An isolated fixture's `ctx.net` request is approved by a domain in its manifest or by one of the
 * org's internal endpoint allowances. With isolation the fake servers listen on a private host
 * address (the Engine's bridge gateway, `infra.ts`), since an isolated extension never reaches
 * loopback; their exact origins are seeded as allowances directly (test setup; the kernel only
 * reads these rows), and requests to them go through the same broker check as any approved
 * internal origin. Without isolation they stay on loopback (in-process `net.allowInsecureLoopback`).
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

/** Starts an arm with a private database and one process for each kernel replica. */
export async function startArm(opts: {
  kind: ArmKind;
  replicas: number;
  infra: Infra;
  workDir: string;
  capacity?: CapacityConfig;
  /** Stall recorder output for replica 0 of the isolated arm (plan 2.7a-3). */
  stallDirectory?: string;
}): Promise<Arm> {
  const { kind, infra } = opts;
  if (kind === "isolated" && !infra.isolation) {
    throw new Error("The isolated arm needs the isolation profile");
  }
  if (opts.replicas < 1) throw new Error("An arm needs at least one replica");
  const fresh = await createFreshDatabase(infra.pgAdminUrl);
  const workers: LoadWorker[] = [];
  const close = async () => {
    await Promise.all(workers.map((worker) => worker.close()));
    await fresh.drop();
  };
  try {
    await registerTestExtensionNames(FIXTURE_NAMES);
    const prepared = await prepareRlsTestDb({
      ...KernelConfigSchema.shape.db.parse({ url: fresh.url }),
      rls: "enforce",
      poolMax: 10,
    });
    const isolation = kind === "isolated" ? infra.isolation : undefined;
    const extensions = isolation?.archives ?? FIXTURE_NAMES.map((name) => fakeExtensionEntry(name));
    for (let index = 0; index < opts.replicas; index++) {
      const config = testKernelConfig(
        { pg: prepared.url, redis: infra.redisUrl },
        {
          extensions,
          roles: ["api", "worker"],
          db: prepared,
          extensionHost: {
            dir: join(opts.workDir, `cache-${kind}-${index}`),
            capacity: { laneClass: "standard", ...opts.capacity },
            ...(isolation && {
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
      workers.push(
        await infra.processes.start(`kernel-${kind}-${index}`, opts.workDir, {
          role: "replica",
          kind,
          config,
          ...(isolation && { modelSha512: isolation.modelSha512 }),
          ...(infra.diagnostics && { diagnostics: infra.diagnostics }),
          ...(kind === "isolated" &&
            index === 0 &&
            opts.stallDirectory && { stallDirectory: opts.stallDirectory }),
        }),
      );
    }
    const workerFor = (index: number) => {
      const worker = workers[index];
      if (!worker) throw new Error(`Unknown ${kind} replica ${index}`);
      return worker;
    };
    const ownerLogin = `load-owner-${kind}`;
    const raw = createDb(prepared.url, 2);
    try {
      await createLocalAccount(kernelDb(raw), ownerLogin);
    } finally {
      await raw.destroy();
    }
    const orgId = await workerFor(0).request("createOrg", { login: ownerLogin });
    const urls = upstreamUrls(infra, kind);
    await allowFakeOrigins(fresh.url, orgId, [
      urls.model,
      urls.channel,
      urls.mcp,
      ...(urls.heavyMcp !== undefined ? [urls.heavyMcp] : []),
    ]);

    return {
      kind,
      orgId,
      database: new URL(fresh.url).pathname.slice(1),
      replicas: workers.map((worker, index) => ({ index, pid: worker.pid })),
      call: (index, workload, input, accountId) =>
        workerFor(index).request("call", { orgId, workload, input, accountId }),
      async fenceGrant(index) {
        await workerFor(index).request("fence", { orgId });
      },
      async disable(index, workload) {
        await workerFor(index).request("disable", { login: ownerLogin, orgId, workload });
      },
      async dropHints(index) {
        await workerFor(index).request("dropHints", undefined);
      },
      phase: (phase) => Promise.all(workers.map((worker) => worker.request("phase", { phase }))),
      async pgAcquires() {
        if (kind === "control") return [];
        return (
          await Promise.all(workers.map((worker) => worker.request("pgAcquires", undefined)))
        ).flat();
      },
      async metrics() {
        const batches = await Promise.all(
          workers.map((worker) => worker.request("metrics", undefined)),
        );
        return batches.flatMap((points, index) =>
          points.map((point) => ({
            ...point,
            attributes: { ...point.attributes, "harness.replica": String(index) },
          })),
        );
      },
      serviceProbes: () =>
        Promise.all(workers.map((worker) => worker.request("serviceProbes", undefined))),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
