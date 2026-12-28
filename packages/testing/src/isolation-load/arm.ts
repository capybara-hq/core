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
import { createLocalAccount, testKernelConfig, waitFor } from "../kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../rls-test-db.js";
import type { ChannelInput } from "./channel-session.js";
import type { MetricPoint } from "./host-metrics.js";
import { FIXTURE_NAMES, type Infra, upstreamUrls, WORKLOADS, type Workload } from "./infra.js";
import type { RpcFrameRow } from "./kernel-io-trace.js";
import type { LoadWorker } from "./process-group.js";
import type { Phase, ProcessPhase } from "./process-metrics.js";
import type {
  CallResult,
  KernelResources,
  LaneStartTrace,
  LaneStop,
  SubscriberFault,
} from "./process-protocol.js";
import type { ServiceProbe } from "./resource-diagnostics.js";
import type { ScaleRound } from "./scale-round.js";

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
  replace?: () => Promise<void>;
  install?: (archive: string, upgrade: boolean) => Promise<void>;
  connectorVersion?: () => Promise<string>;
  call(
    replica: number,
    workload: Workload,
    input: unknown,
    accountId: string,
    otherOrg?: boolean,
  ): Promise<CallResult>;
  fenceGrant(replica: number): Promise<void>;
  disable(replica: number, workload: Workload): Promise<void>;
  dropHints(replica: number): Promise<void>;
  phase(phase: Phase | null): Promise<(ProcessPhase | null)[]>;
  metrics(): Promise<MetricPoint[]>;
  pgAcquires(): Promise<IsolatedPgAcquireDiagnostic[]>;
  /** RPC frame stages per replica (#1519 instrumentation; empty without diagnostics). */
  rpcFrames(): Promise<(RpcFrameRow & { replica: number })[]>;
  /**
   * Every lane start per replica with its reason and phase (#1519); its start frames only with
   * diagnostics.
   */
  laneStarts(): Promise<(LaneStartTrace & { replica: number })[]>;
  /** Every idle reap per replica, the reaper's tick to the container gone (#1519). */
  laneStops(): Promise<(LaneStop & { replica: number })[]>;
  /** Every replica's diagnostics subscribers that threw (#2287 review), both arms. */
  subscriberFaults(): Promise<(SubscriberFault & { replica: number })[]>;
  /** Opens or closes the traced sub-window on every replica (#1519, ruling on #2287). */
  trace(on: boolean): Promise<void>;
  /** Every replica's heap after a full GC and open handles, summed (#1519 leak check). */
  kernelResources(): Promise<KernelResources>;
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

/**
 * The orgs an arm creates: the measured org, and for a scale fairness step a second org for the
 * heavy principal. The kernel derives an org's slug from its name, so each name must be distinct.
 */
export function armOrgNames(heavy: boolean): string[] {
  return heavy ? ["Isolation load", "Isolation load heavy"] : ["Isolation load"];
}

async function provisionArmOrgs(
  preparedUrl: string,
  ownerLogin: string,
  worker: LoadWorker,
  scale: ScaleRound | undefined,
  leader: boolean,
): Promise<{ orgs: string[]; orgId: string }> {
  let orgs: string[] = [];
  if (leader) {
    const raw = createDb(preparedUrl, 2);
    try {
      await createLocalAccount(kernelDb(raw), ownerLogin);
    } finally {
      await raw.destroy();
    }
    for (const name of armOrgNames(Boolean(scale?.heavy))) {
      orgs.push(await worker.request("createOrg", { login: ownerLogin, name }));
    }
  }
  if (scale) orgs = await scale.sync("orgs", orgs);
  const orgId = orgs[0];
  if (!orgId) throw new Error("Missing scale org");
  return { orgs, orgId };
}

/** Starts an arm with a private database and one process for each kernel replica. */
export async function startArm(opts: {
  kind: ArmKind;
  scale?: ScaleRound | undefined;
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
  const { scale } = opts;
  const leader = !scale || scale.index === 0;
  const fresh = leader ? await createFreshDatabase(infra.pgAdminUrl) : undefined;
  const installed = kind === "isolated" && scale?.soak;
  let ready = false;
  const workers: LoadWorker[] = [];
  const close = async () => {
    await Promise.all(workers.map((worker) => worker.close()));
    if (ready && scale) await scale.sync("workers-closed");
    await fresh?.drop();
  };
  try {
    await registerTestExtensionNames(FIXTURE_NAMES);
    const local =
      fresh &&
      (await prepareRlsTestDb(
        {
          ...KernelConfigSchema.shape.db.parse({ url: fresh.url }),
          rls: "enforce",
          poolMax: 10,
        },
        undefined,
        scale ? { redisUrl: infra.redisUrl } : {},
      ));
    const prepared = scale ? await scale.database(local) : local;
    if (!prepared) throw new Error("Missing prepared database");
    const admin = new URL(infra.pgAdminUrl);
    admin.pathname = new URL(prepared.url).pathname;
    const isolation = kind === "isolated" ? infra.isolation : undefined;
    const extensions =
      isolation?.archives.filter(
        (_, i) => !installed || FIXTURE_NAMES[i] !== WORKLOADS.connector.plugin,
      ) ?? FIXTURE_NAMES.map((name) => fakeExtensionEntry(name));
    const start = async (index: number) => {
      const config = testKernelConfig(
        { pg: prepared.url, redis: infra.redisUrl },
        {
          extensions,
          roles: ["api", "worker", "gateway"],
          db: prepared,
          extensionHost: {
            dir: join(opts.workDir, `cache-${kind}-${index}`),
            capacity: { laneClass: "standard", ...opts.capacity },
            ...(isolation && {
              isolation: {
                engineUrl: isolation.engineUrl,
                image: isolation.image,
                socketDir: isolation.socketDir,
                ...(isolation.postgresSocket && { postgresSocket: isolation.postgresSocket }),
              },
            }),
          },
        },
      );
      return infra.processes.start(`kernel-${kind}-${index}`, opts.workDir, {
        role: "replica",
        ...(installed && { installedConnector: true }),
        kind,
        config,
        ...(isolation && { modelSha512: isolation.modelSha512 }),
        ...(infra.spans && { spans: true as const }),
        ...(infra.diagnostics && { diagnostics: infra.diagnostics }),
        ...(isolation &&
          (infra.diagnostics || infra.tracedWindow) && { engineSocket: isolation.engineSocket }),
        ...(kind === "isolated" &&
          index === 0 &&
          opts.stallDirectory && { stallDirectory: opts.stallDirectory }),
      });
    };
    for (let i = 0; i < opts.replicas; i++) workers.push(await start(i));
    const workerFor = (index: number) => {
      const worker = workers[index];
      if (!worker) throw new Error(`Unknown ${kind} replica ${index}`);
      return worker;
    };
    const ownerLogin = `load-owner-${kind}`;
    const install = async (archive: string, upgrade: boolean) => {
      await workerFor(0).request("installConnector", { archive, upgrade });
    };
    const connectorVersion = () => workerFor(0).request("connectorVersion", undefined);
    if (installed && scale) {
      if (leader) await install(await scale.archive(false), false);
      await scale.sync("connector-installed");
      if ((await connectorVersion()) !== "0.1.0") throw new Error("Initial revision unavailable");
    }
    const { orgs, orgId } = await provisionArmOrgs(
      prepared.url,
      ownerLogin,
      workerFor(0),
      scale,
      leader,
    );
    const urls = upstreamUrls(infra, kind);
    for (const id of orgs)
      await allowFakeOrigins(admin.href, id, [
        urls.model,
        urls.channel,
        urls.mcp,
        ...(urls.heavyMcp !== undefined ? [urls.heavyMcp] : []),
      ]);

    if (scale) await scale.sync(`ready-${kind}`);
    ready = true;
    const active = new Set<Promise<CallResult>>();
    return {
      ...(installed && {
        install,
        connectorVersion,
        replace: async () => {
          const old = workerFor(0);
          const next = await start(1);
          try {
            if ((await next.request("connectorVersion", undefined)) !== "0.1.0")
              throw new Error("Replacement did not converge");
            await next.request("phase", { phase: "steady-a" });
          } catch (error) {
            await next.close();
            throw error;
          }
          workers[0] = next;
          await Promise.allSettled([...active]);
          await old.close();
        },
      }),
      kind,
      orgId,
      database: admin.pathname.slice(1),
      replicas: workers.map((worker, index) => ({ index, pid: worker.pid })),
      call: (index, workload, input, accountId, otherOrg) => {
        const worker = workerFor(index);
        const id = otherOrg ? (orgs[1] ?? orgId) : orgId;
        const dispatch = async () => {
          const request = { orgId: id, workload, input, accountId };
          if (workload !== "channel") return worker.request("call", request);
          const message = input as ChannelInput;
          const connectionId = await worker.request("prepareChannel", {
            orgId: id,
            input: message,
          });
          const [result] = await Promise.all([
            worker.request("call", request),
            waitFor(
              () =>
                infra.upstream.request("pushChannel", { connectionId, input: message, accountId }),
              30000,
              "channel gateway connection",
            ),
          ]);
          return result;
        };
        const call = dispatch();
        if (!installed) return call;
        active.add(call);
        return call.finally(() => active.delete(call));
      },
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
      async rpcFrames() {
        if (kind === "control") return [];
        const rows = await Promise.all(
          workers.map((worker) => worker.request("rpcFrames", undefined)),
        );
        return rows.flatMap((replica, index) => replica.map((row) => ({ ...row, replica: index })));
      },
      async laneStarts() {
        if (kind === "control") return [];
        const rows = await Promise.all(
          workers.map((worker) => worker.request("laneStarts", undefined)),
        );
        return rows.flatMap((replica, index) => replica.map((row) => ({ ...row, replica: index })));
      },
      async laneStops() {
        if (kind === "control") return [];
        const rows = await Promise.all(
          workers.map((worker) => worker.request("laneStops", undefined)),
        );
        return rows.flatMap((replica, index) => replica.map((row) => ({ ...row, replica: index })));
      },
      async subscriberFaults() {
        const rows = await Promise.all(
          workers.map((worker) => worker.request("subscriberFaults", undefined)),
        );
        return rows.flatMap((replica, index) => replica.map((row) => ({ ...row, replica: index })));
      },
      async trace(on) {
        await Promise.all(workers.map((worker) => worker.request("trace", { on })));
      },
      async kernelResources() {
        const rows = await Promise.all(
          workers.map((worker) => worker.request("kernelResources", undefined)),
        );
        return rows.reduce(
          (sum, row) => ({
            heapAfterGcBytes: sum.heapAfterGcBytes + row.heapAfterGcBytes,
            handles: sum.handles + row.handles,
          }),
          { heapAfterGcBytes: 0, handles: 0 },
        );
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
