import { OBJECT_STORE_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import type { DesiredExtension } from "../installs.js";
import type { ExtensionInstance } from "../instance.js";
import { revisionPlacementOf } from "../isolated/tier.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { electSingleProviders } from "../resolve.js";
import { fixtureRevision, fixtureTrust } from "./admission.js";
import { storageCandidates } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { errMsg, type StorageStartup } from "./types.js";

export function isBrokeredStorage(host: HostRuntime, provider: DesiredExtension): boolean {
  if (provider.personalStorage) return true;
  return (
    revisionPlacementOf(
      provider,
      host.hostIsolation(),
      undefined,
      testIsolatedPointsFor(host.options, provider.name),
    ).decision.server.mode !== "full-access"
  );
}

export function refreshStorageRequirement(host: HostRuntime, desired: DesiredExtension[]): void {
  host.assertProfile();
  const declared = host.declared();
  if (host.requiredStorage && declared.has(host.requiredStorage.name)) return;
  const inventory = desired.filter((d) => !declared.has(d.name));
  const candidates = storageCandidates(inventory);
  const name = electSingleProviders(candidates).owners.get(OBJECT_STORE_EXTENSION_POINT);
  trackInstalledStore(
    host,
    inventory.find((d) => d.name === name),
    inventory,
  );
}

export function trackInstalledStore(
  host: HostRuntime,
  provider: DesiredExtension | undefined,
  inventory: DesiredExtension[],
): void {
  if (!provider?.required) {
    host.requiredStorage = undefined;
    return;
  }
  // Unless it is a test fixture revision, a required store that would run in process is refused
  // (activate), so it stays tracked and never becomes ready: storage fails closed.
  host.requiredStorage =
    fixtureRevision(host, { source: "install", sha256: provider.sha256 }) &&
    !isBrokeredStorage(host, provider)
      ? undefined
      : {
          name: provider.name,
          sha256: provider.sha256,
          mayBeNew:
            !provider.personalStorage &&
            provider.migratedSha === null &&
            !inventory.some((d) => d.blobStore === "object"),
        };
}

export function assertStorageReady(host: HostRuntime): void {
  host.assertProfile();
  const required = host.requiredStorage;
  if (!required) return;
  const current = host.registry.current(required.name);
  if (
    !current &&
    required.mayBeNew &&
    host.initialStorage?.name === required.name &&
    host.initialStorage.sha256 === required.sha256
  )
    return;
  if (
    host.closed ||
    host.stopping ||
    !current ||
    current.sha256 !== required.sha256 ||
    !host.storageGates.get(current)?.ready() ||
    (host.personalSlots && (!current.personalStorage || !host.personalSlots.confirmed())) ||
    host.grantEpoch.fresh() === undefined
  ) {
    if (!host.personalSlots && !host.config.get().extensionHost.isolation && !fixtureTrust(host))
      throw new Error(
        `Required object storage ${required.name} runs only in the isolated extension tier; configure extensionHost.isolation`,
      );
    if (host.storageReason === "approval")
      throw new Error(
        `Required object storage ${required.name} has no serving grant for its installed revision ${required.sha256}. Review it at /admin/plugins/pending. Upgrade required stores only through isolated cutover (#1919).`,
      );
    throw new Error(
      `Required object storage ${required.name} is unavailable (${host.storageReason}). Check revision approval, deployment config, login, migrations, lane capacity and S3 endpoint access.`,
    );
  }
}

function shouldBindColdStorage(
  host: HostRuntime,
  inst: ExtensionInstance,
  cold: boolean,
  preparing: boolean,
  pass: StorageStartup | undefined,
  identity: string | undefined,
): pass is StorageStartup {
  const required = host.requiredStorage;
  return (
    cold &&
    preparing &&
    pass !== undefined &&
    !inst.personalStorage &&
    required?.name === inst.name &&
    required.sha256 === inst.sha256 &&
    identity === undefined
  );
}

export async function prepareStorage(
  host: HostRuntime,
  inst: ExtensionInstance,
  recover = false,
  startup?: AbortSignal,
  cold = false,
): Promise<void> {
  host.assertProfile();
  const gate = host.storageGates.get(inst);
  if (!gate) return;
  const start = performance.now();
  try {
    const lanes = host.isolatedLanes.get(inst);
    const check = host.isolatedWarmChecks.get(inst);
    if (!lanes || !check) throw new Error("Object storage registration is missing");
    host.grantEpoch.start();
    const preparing =
      !recover &&
      (!host.workersOpen || !!inst.personalStorage) &&
      !host.registry.current(inst.name);
    // A legacy supervisor can retire a worker but cannot prove idle liveness.
    if (!recover && inst.personalStorage && !host.personalSlots?.confirmed())
      await host.personalSlots?.checkControl();
    const controlEpoch = host.personalSlots?.controlEpoch();
    const controlLive = () =>
      !inst.personalStorage ||
      (host.personalSlots?.confirmed() && host.personalSlots.controlEpoch() === controlEpoch);
    let identity: string | undefined;
    const sameGrant = (observed: string) => {
      identity ??= observed;
      return identity === observed;
    };
    const timeout = host.reloadSetupTimeoutMs();
    const deadline = performance.now() + timeout;
    await gate.verify(
      lanes,
      async (signal) => {
        await host.grantEpoch.ensureFresh();
        if (!controlLive()) return false;
        const pass = startup || preparing ? { signal, preparing, sameGrant } : undefined;
        if (!shouldBindColdStorage(host, inst, cold, preparing, pass, identity)) {
          return check(undefined, pass);
        }
        // Only the initial check can bind this verifier. Never carry it into recovery.
        if (!(await check(undefined, pass)) || !identity || signal.aborted) return false;
        const bound = { ...pass, deadline, rechecked: false };
        host.coldStorage.set(inst, bound);
        signal.addEventListener(
          "abort",
          () => {
            if (host.coldStorage.get(inst) === bound) host.coldStorage.delete(inst);
          },
          { once: true },
        );
        return true;
      },
      timeout,
      // abort-any(rare): one per local storage verification
      AbortSignal.any([
        host.abort.signal,
        host.stopStorageProbes.signal,
        ...(host.profile ? [host.profile.signal] : []),
        ...(startup ? [startup] : []),
      ]),
    );
    host.assertProfile();
    if (!gate.ready() || !controlLive() || host.closed || host.stopping)
      throw new Error("Object storage generation is unavailable");
  } catch (error) {
    host.log.error("Object storage readiness failed", {
      plugin: inst.name,
      revision: inst.sha256,
      replica: host.status.replicaId,
      roles: host.config.get().roles,
      phase: recover ? "revalidate" : "prepare",
      elapsedMs: Math.round(performance.now() - start),
      reason: errMsg(error),
    });
    if (!recover) await host.disposeQuietly(inst, 0);
    throw error;
  }
}
