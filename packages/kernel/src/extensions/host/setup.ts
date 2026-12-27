import { OBJECT_STORE_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { type ExtensionInstance, setupInstance, warnUpgrades } from "../instance.js";
import { inProcessE2bRefused } from "../isolated/admission.js";
import type { IsolatedLanes } from "../isolated/lanes.js";
import { StorageReadiness } from "../isolated/storage-readiness.js";
import { channelFixtureFor } from "../isolation-test-seam.js";
import type { AdmissionLeaseState } from "../revocation-leases.js";
import { devicePublisherFor } from "./admission.js";
import { declaredRevisionFacts } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import {
  buildIsolatedManifest,
  type IsolatedSetupRefs,
  type SetupStageHandle,
} from "./setup-isolated.js";
import { CLOSED_DURING_LOAD, type InstanceSpec, type StorageStartup } from "./types.js";

export type { SetupStageHandle } from "./setup-isolated.js";

/** Logs once per load what slot resolution left out or flagged (UI slots spec §3.2). */
function logUiResolution(host: HostRuntime, inst: ExtensionInstance): ExtensionInstance {
  const at = { plugin: inst.name, version: inst.version };
  if (inst.uiDropped.length > 0) {
    host.log.warn("plugin ui contributions dropped", { ...at, dropped: inst.uiDropped });
  }
  if (inst.uiUnknownAnchors.length > 0) {
    host.log.warn("plugin ui anchors unknown", { ...at, anchors: inst.uiUnknownAnchors });
  }
  return inst;
}

function buildStorageGate(
  host: HostRuntime,
  name: string,
  authority: AbortController | undefined,
  providesStore: boolean,
  getActive: () => ExtensionInstance | undefined,
): StorageReadiness | undefined {
  if (!authority || !providesStore) return undefined;
  return new StorageReadiness(authority.signal, {
    probe: async () =>
      host.storageContext(async () => {
        const active = getActive();
        if (active && !host.closed && !host.stopping && host.registry.current(name) === active) {
          await host.prepareStorage(active, true);
        }
      }),
    reconcile: () =>
      host.storageContext(() => {
        const active = getActive();
        if (
          active &&
          host.workersOpen &&
          !host.closed &&
          !host.stopping &&
          host.registry.current(name) === active
        ) {
          void host
            .converge()
            .catch(() => host.log.warn("Storage recovery reconciliation failed", { plugin: name }));
        }
      }),
  });
}

function attachInstanceHandles(args: {
  host: HostRuntime;
  active: ExtensionInstance;
  spec: InstanceSpec;
  admission: AdmissionLeaseState | undefined;
  authority: AbortController | undefined;
  storageGate: StorageReadiness | undefined;
  lanes: IsolatedLanes | undefined;
  warmCheck: ((orgId?: string, startup?: StorageStartup) => Promise<boolean>) | undefined;
}): void {
  const { host, active, spec, admission, authority, storageGate, lanes, warmCheck } = args;
  if (authority) host.isolatedAuthority.set(active, authority);
  if (storageGate) {
    host.storageGates.set(active, storageGate);
    if (spec.isolated?.personalStorage && admission?.state.generation !== undefined) {
      active.personalStorage = spec.isolated.personalStorage;
      active.personalStorageGeneration = admission.state.generation;
      active.verifyStorageGrant = () => warmCheck?.() ?? Promise.resolve(false);
    }
    active.storageReady = () => {
      try {
        host.assertProfile();
      } catch {
        return false;
      }
      return (
        !host.closed &&
        !host.stopping &&
        (!host.personalSlots || host.personalSlots.confirmed()) &&
        storageGate.ready() &&
        host.grantEpoch.fresh() !== undefined
      );
    };
  }
  if (lanes) host.isolatedLanes.set(active, lanes);
  if (warmCheck) host.isolatedWarmChecks.set(active, warmCheck);
}

async function raceSetupTimeout(
  host: HostRuntime,
  spec: InstanceSpec,
  p: Promise<ExtensionInstance>,
  timeoutMs: number,
  getCtx: () => KernelExtensionContext | undefined,
): Promise<ExtensionInstance> {
  let timer: NodeJS.Timeout | undefined;
  let onClose: () => void = () => {};
  const stop = new Promise<"timeout" | "closed">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    onClose = () => resolve("closed");
    if (host.abort.signal.aborted) onClose();
    else host.abort.signal.addEventListener("abort", onClose, { once: true });
  });
  try {
    const r = await Promise.race([p.then((inst) => ({ inst })), stop]);
    // A late instance that is disposed right away never logs its UI resolution.
    if (typeof r === "object") return logUiResolution(host, r.inst);
    // Setup stalled: close its ctx (revoking registrations immediately) and dispose late result.
    p.then(
      (inst) => host.disposeQuietly(inst, 0),
      () => {},
    );
    const ctx = getCtx();
    if (host.settingUp === ctx) host.settingUp = undefined;
    await ctx?.close().catch((err: unknown) => {
      host.log.warn("plugin context close failed", { plugin: spec.manifest.name, err });
    });
    if (r === "closed") throw new Error(CLOSED_DURING_LOAD);
    throw new Error(
      `plugin ${spec.manifest.name}: setup did not finish within ${timeoutMs} ms during reload; the previous instance is kept`,
    );
  } finally {
    clearTimeout(timer);
    host.abort.signal.removeEventListener("abort", onClose);
  }
}

/**
 * Build a new generation. Track its context during setup so shutdown can close it immediately.
 * A reload deadline closes incomplete setup and any late instance that reaches registration.
 */
export async function setupHostInstance(
  host: HostRuntime,
  spec: InstanceSpec,
  timeoutMs?: number,
  admission?: AdmissionLeaseState,
  stage?: SetupStageHandle,
): Promise<ExtensionInstance> {
  host.assertProfile();
  const devicePublisher = await devicePublisherFor(host, spec, !!stage);
  if (host.imports.record(spec.manifest.name, spec.entryUrl)) {
    warnUpgrades(host.log, host.imports);
  }
  const name = spec.manifest.name;
  let ctx: KernelExtensionContext | undefined;
  let active: ExtensionInstance | undefined;
  let startLease: (() => Promise<void>) | undefined;
  let lanes: IsolatedLanes | undefined;
  let warmCheck: ((orgId?: string, startup?: StorageStartup) => Promise<boolean>) | undefined;
  const authority = spec.isolated ? new AbortController() : undefined;
  const storageGate = buildStorageGate(
    host,
    name,
    authority,
    spec.manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT),
    () => active,
  );
  let extensionDb: ReturnType<HostRuntime["openExtensionDb"]> | undefined;
  const refs: IsolatedSetupRefs = {
    getActive: () => active,
    getLanes: () => lanes,
    setLanes: (value) => {
      lanes = value;
    },
    getStartLease: () => startLease,
  };
  const p = (async () => {
    const identity = await host.dbIdentity.resolve(name);
    extensionDb = host.openExtensionDb(identity, name);
    let manifest = spec.manifest;
    if (spec.isolated && authority) {
      const built = await buildIsolatedManifest({
        host,
        spec,
        isolated: spec.isolated,
        identity,
        authority,
        storageGate,
        admission,
        stage,
        devicePublisher,
        refs,
      });
      manifest = built.manifest;
      warmCheck = built.warmCheck;
    }
    const declaredSha512 =
      spec.source === "install"
        ? null
        : declaredRevisionFacts(spec.manifest, spec.permissions, spec.isolated).revision.sha512;
    if (inProcessE2bRefused(manifest.name, Boolean(spec.isolated))) {
      throw new Error(
        "plugin device-e2b: the in-process provider is refused; device-e2b runs isolated with the kernel-brokered E2B transport",
      );
    }
    active = await setupInstance(host.loadDeps, manifest, {
      channelFixture:
        spec.source === "config" && !spec.isolated
          ? channelFixtureFor(host.options, manifest, spec.entryUrl)
          : undefined,
      deferLease: stage
        ? (start) => {
            startLease = start;
          }
        : undefined,
      entryUrl: spec.entryUrl,
      source: spec.source,
      sha256: spec.sha256,
      ...(declaredSha512 !== null && {
        revision: { version: spec.manifest.version, sha512: declaredSha512 },
      }),
      admission,
      config: spec.config,
      configHash: spec.configHash,
      permissions: spec.permissions,
      extensionDb,
      inProcess: !spec.isolated,
      onCtx: (c) => {
        if (c) ctx = c;
        if (c || host.settingUp === ctx) host.settingUp = c;
      },
    });
    attachInstanceHandles({
      host,
      active,
      spec,
      admission,
      authority,
      storageGate,
      lanes,
      warmCheck,
    });
    return active;
  })().catch(async (error: unknown) => {
    authority?.abort();
    if (!ctx) await extensionDb?.destroy();
    throw error;
  });
  if (timeoutMs === undefined) return p.then((inst) => logUiResolution(host, inst));
  return raceSetupTimeout(host, spec, p, timeoutMs, () => ctx);
}
