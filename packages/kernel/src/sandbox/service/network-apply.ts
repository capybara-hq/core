import { rootsOf } from "@capybara-hq/plugin-sdk";
import { deviceUnavailable } from "../../devices/access.js";
import { ApiError } from "../../errors.js";
import { recordNetworkRepublish } from "../../infra/metrics/kernel-metrics.js";
import { WORKER_AUTHORITY } from "../device-call-authority.js";
import { orgDeviceSandboxOf, readDeviceSandboxSettingsView } from "../device-sandbox-settings.js";
import { retainDockerResources } from "../docker-resources.js";
import { type SandboxLease, SandboxLockLostError } from "../leases.js";
import { type DeviceLimits, hasPendingLimits } from "../modes.js";
import { baselineRules } from "../operation-rules.js";
import type { DeviceProviderEntry } from "../providers.js";
import { resolvePublicNetwork } from "../public-network.js";
import type { NetworkApplyJob } from "../service-network-jobs.js";
import type { SandboxUseContext } from "../use-context.js";
import {
  confirmedPublication,
  forDispatch,
  isInstance,
  mustApply,
  narrowing,
  publishedLimits,
  uncertainResume,
  unsupportedNetwork,
} from "./helpers.js";
import { applyLimits } from "./lifecycle-create.js";
import { clearDestroyedLimits, markPending } from "./network-fencing.js";
import { bindProvider } from "./policy-status.js";
import {
  type Fence,
  type Instance,
  type Row,
  type SandboxHost,
  SWEEP_OP_TIMEOUT_MS,
} from "./types.js";

/** The job carries an identity, never a policy. A replay after a later publication
 * repairs the latest boundary, including a lost acknowledgement of an earlier stat. */
export async function reconcileNetwork(host: SandboxHost, job: NetworkApplyJob): Promise<void> {
  const { orgId, deviceId } = job;
  if (
    !orgId ||
    !deviceId ||
    !["platform", "org"].includes(job.level) ||
    !Number.isSafeInteger(job.epoch) ||
    job.epoch < 1
  )
    throw new Error("Invalid network application job");
  await host.applyLimitsIfRunning(
    { deviceId, orgId },
    AbortSignal.timeout(host.config.get().sandbox.lockWaitSeconds * 1000),
    false,
    job,
  );
}

/** Both reads run in short authority transactions. Provider I/O is between them.
 * Commit the acknowledgement only while the observed epochs and lease still agree. */
export async function networkSnapshot(
  host: SandboxHost,
  job: NetworkApplyJob,
  p: DeviceProviderEntry,
  complete?: { revision: string; lease: SandboxLease; fence: Fence },
) {
  const subject = { orgId: job.orgId, deviceId: job.deviceId };
  return host.withNetworkAuthority(job, async (vector) => {
    host.assertNetworkProvider(p);
    const org = await host.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", job.orgId)
      .executeTakeFirstOrThrow();
    const platform = await readDeviceSandboxSettingsView(host.db.db, host.config, host.log);
    const network = resolvePublicNetwork(
      platform.network,
      orgDeviceSandboxOf(org.settings).deviceNetwork,
    );
    const revision = JSON.stringify([vector, network]);
    const want = await host.deviceLimits(subject, {
      policy: {
        mode: "sandbox",
        allowedMode: "sandbox",
        network: {
          kind: network.mode === "open" ? "open-public" : "allowlist",
          hosts: [...network.hosts],
        },
      },
    });
    if (complete) {
      const { lease, fence } = complete;
      if (revision !== complete.revision || lease.signal.aborted)
        throw new SandboxLockLostError(job.deviceId, "generation");
      const prior =
        p.plugin === "device-docker"
          ? await host.db
              .selectFrom("device_instances")
              .select("instance_limits")
              .where("org_id", "=", job.orgId)
              .where("device_id", "=", job.deviceId)
              .where("generation", "=", fence.gen)
              .executeTakeFirstOrThrow()
          : undefined;
      const result = await host.db
        .updateTable("device_instances")
        .set({
          generation: fence.gen + 1,
          instance_limits: retainDockerResources(
            p.plugin,
            prior?.instance_limits,
            publishedLimits(want, fence),
          ),
        })
        .where("org_id", "=", job.orgId)
        .where("device_id", "=", job.deviceId)
        .where("status", "=", "running")
        .where("provider", "=", p.plugin)
        .where("generation", "=", fence.gen)
        .executeTakeFirstOrThrow();
      if (result.numUpdatedRows !== 1n) throw new SandboxLockLostError(job.deviceId, "generation");
    }
    return { revision, want, vector };
  });
}

function isStoppedForNetworkJob(row: Row | undefined): boolean {
  return (
    !row ||
    row.status === "destroyed" ||
    ((row.status === "none" || row.status === "suspended") &&
      !hasPendingLimits(row.instance_limits))
  );
}

async function preflightLimitsProbe(
  host: SandboxHost,
  use: Pick<SandboxUseContext, "deviceId" | "orgId">,
  probe: DeviceProviderEntry,
  needsApply: (p: DeviceProviderEntry, row: Row, want: DeviceLimits) => boolean,
): Promise<"continue" | "unchanged" | "not_running"> {
  const before = await host.readRow(use);
  if (!host.usable(before, probe, null) && !uncertainResume(before, probe)) return "not_running";
  if (!uncertainResume(before, probe)) {
    // The retained instance can outlive its device. Match the live check under the lease
    // if the policy read sees deletion first. Maintenance never runs this preflight.
    let target: DeviceLimits;
    try {
      target = await host.deviceLimits(use);
    } catch (error) {
      if (error instanceof ApiError && error.code === "device.not_found") return "not_running";
      throw error;
    }
    if (!needsApply(probe, before, target)) return "unchanged";
  }
  return "continue";
}

async function settleStoppedNetworkJob(
  host: SandboxHost,
  job: NetworkApplyJob,
  row: Row | undefined,
  provider: string | null,
  lease: SandboxLease,
): Promise<void> {
  if (row?.status === "destroyed" && hasPendingLimits(row.instance_limits))
    await clearDestroyedLimits(host, job, row, provider, lease);
  else await host.withNetworkAuthority(job, async () => {});
  if (!(await lease.renew())) throw new SandboxLockLostError(job.deviceId);
}

async function executeLimitsUpdate(
  host: SandboxHost,
  use: Pick<SandboxUseContext, "deviceId" | "orgId">,
  p: DeviceProviderEntry,
  row: Row & { handle: NonNullable<Row["handle"]> },
  lease: SandboxLease,
  sig: AbortSignal,
  job: NetworkApplyJob | undefined,
  snapshot: Awaited<ReturnType<typeof networkSnapshot>> | undefined,
  needsApply: (p: DeviceProviderEntry, row: Row, want: DeviceLimits) => boolean,
): Promise<"applied" | "unchanged" | "not_running"> {
  const env = use.deviceId;
  if (job) await host.leases.endNetworkStreams(lease);
  const fence = await host.lifecycleFence(row, p, snapshot?.vector);
  await host.fenced(lease, env, fence, {});
  const want = snapshot?.want ?? (await host.deviceLimits(use));
  if (job && unsupportedNetwork(p, want)) {
    await markPending(host, row, lease, fence, want);
    await host.quarantine(row, p, lease, fence, row.handle, true);
    return "not_running";
  }
  if (uncertainResume(row, p)) {
    await host.quarantine(row, p, lease, fence, row.handle);
    baselineRules(p.impl.declarations, want.network);
    return "not_running";
  }
  if (!needsApply(p, row, want)) return "unchanged";
  await applyLimits(
    host,
    null,
    p,
    lease,
    row,
    row.handle,
    fence,
    sig,
    want,
    job && snapshot
      ? async () => {
          if (!(await lease.renew())) throw new SandboxLockLostError(env);
          await networkSnapshot(host, job, p, { revision: snapshot.revision, lease, fence });
        }
      : undefined,
  );
  return "applied";
}

async function applyLimitsUnderLease(
  host: SandboxHost,
  use: Pick<SandboxUseContext, "deviceId" | "orgId">,
  probe: DeviceProviderEntry | undefined,
  job: NetworkApplyJob | undefined,
  lease: SandboxLease,
  sig: AbortSignal,
  needsApply: (p: DeviceProviderEntry, row: Row, want: DeviceLimits) => boolean,
): Promise<"applied" | "unchanged" | "not_running"> {
  const env = use.deviceId;
  // under the lease, as `ensure` checks: a device deleted while this waited gets nothing
  // recreated on it
  const live = await host.db
    .selectFrom("devices")
    .select("provider")
    .where("id", "=", env)
    .where("org_id", "=", use.orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!live) return "not_running";
  // read again under the lease: another holder may have applied, suspended or replaced it
  const row = await host.readRow(use);
  // Check stopped rows under the lease, even when the provider is unloaded.
  if (job && isStoppedForNetworkJob(row)) {
    await settleStoppedNetworkJob(host, job, row, live.provider, lease);
    return "not_running";
  }
  const found = probe ?? host.providers.forDevice(live.provider);
  if (!found) throw deviceUnavailable(live.provider);
  // the kernel's own limits work, under this exclusive lease
  const p = bindProvider(host, found, { deviceId: env, lease, authority: WORKER_AUTHORITY });
  if (job && p.impl.declarations.owner) return "not_running";
  const snapshot = job ? await networkSnapshot(host, job, p) : undefined;
  if (job && !(await lease.renew())) throw new SandboxLockLostError(env);
  if (!host.usable(row, p, null) && !uncertainResume(row, p)) {
    if (job) throw new Error("Unconfirmed network instance state");
    return "not_running";
  }
  if (snapshot && !uncertainResume(row, p) && !needsApply(p, row, snapshot.want))
    return "unchanged";
  return executeLimitsUpdate(host, use, p, row, lease, sig, job, snapshot, needsApply);
}

/**
 * Refresh the running instance under an exclusive lease. A service or viewer may never
 * create, wake or replace it.
 */
export async function applyLimitsIfRunning(
  host: SandboxHost,
  use: Pick<SandboxUseContext, "deviceId" | "orgId">,
  signal: AbortSignal,
  narrowingOnly = false,
  job?: NetworkApplyJob,
): Promise<"applied" | "unchanged" | "not_running"> {
  const env = use.deviceId;
  const needsApply = (p: DeviceProviderEntry, row: Row, want: DeviceLimits) =>
    unsupportedNetwork(p, want) ||
    (mustApply(row, want) && (!narrowingOnly || narrowing(row, want)));
  const probe = job ? undefined : await host.require(env, use.orgId);
  if (probe) {
    const preflight = await preflightLimitsProbe(host, use, probe, needsApply);
    if (preflight !== "continue") return preflight;
  }
  const lease = await host.leases.acquireExclusive(
    env,
    signal,
    host.config.get().sandbox.lockWaitSeconds * 1000,
    { intent: true, networkProbe: !!job },
  );
  try {
    // abort-any(rare): once per sandbox limits change
    const sig = AbortSignal.any([AbortSignal.timeout(SWEEP_OP_TIMEOUT_MS), lease.signal]);
    return await applyLimitsUnderLease(host, use, probe, job, lease, sig, needsApply);
  } finally {
    await lease.release();
  }
}

/**
 * The one republication answering a `NetworkRepublishRequiredError` (#2312 C4b; amendment A).
 */
export async function republishNetwork(
  host: SandboxHost,
  ctx: SandboxUseContext,
  found: DeviceProviderEntry,
  held: Instance,
  signal: AbortSignal,
): Promise<boolean> {
  const env = ctx.deviceId;
  try {
    const lease = await host.leases.acquireExclusive(
      env,
      signal,
      host.config.get().sandbox.lockWaitSeconds * 1000,
      { intent: true },
    );
    try {
      const row = await host.readRow(ctx);
      const publication = row && confirmedPublication(row);
      if (!host.usable(row, found, null) || !isInstance(row, held) || publication === undefined)
        return false;
      // the kernel's own network work, under this exclusive lease
      const p = bindProvider(host, found, { deviceId: env, lease, authority: WORKER_AUTHORITY });
      const handle = forDispatch(row.handle, publication);
      const network = await host.verifiedNetwork(ctx.orgId, env, handle);
      // abort-any(rare): once per refused network publication
      const sig = AbortSignal.any([signal, lease.signal]);
      await p.impl.stat(
        handle,
        {
          path: rootsOf(handle).workspace,
          rules: baselineRules(p.impl.declarations, network),
        },
        sig,
      );
      if (!(await lease.renew())) throw new SandboxLockLostError(env);
      host.log.info("republished the device's network after a refused shared call", {
        deviceId: env,
      });
      recordNetworkRepublish("restored");
      return true;
    } finally {
      await lease.release();
    }
  } catch (err) {
    host.log.warn("cannot republish the device's network; it has no egress until then", {
      deviceId: env,
      err,
    });
    recordNetworkRepublish("failed");
    return false;
  }
}
