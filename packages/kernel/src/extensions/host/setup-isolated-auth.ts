import type { kernelDb } from "../../db/kernel-schema.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { untilAborted } from "../../until-aborted.js";
import {
  confirmInstallPredecessor,
  type InstallWarmPermit,
  mayPrewarmInstall,
} from "../approved-permissions.js";
import { ExtensionDrainingError } from "../inflight.js";
import type { ExtensionInstance } from "../instance.js";
import type { LaneBackend } from "../isolated/backend.js";
import type { IsolatedLanes } from "../isolated/lanes.js";
import { StorageGrantEpochMoved, type StorageReadiness } from "../isolated/storage-readiness.js";
import { type PersonalStorageIdentity, STORAGE_PLUGIN } from "../personal-storage.js";
import type { AdmissionLeaseState } from "../revocation-leases.js";
import type { HostRuntime } from "./runtime-contract.js";
import { getSandboxBackend } from "./runtime-init.js";
import {
  type InstanceSpec,
  type IsolatedSource,
  type IsolationConfig,
  STARTUP_LANE_WARMUP_MS,
  type StorageStartup,
  type StorageWarmFence,
} from "./types.js";

export type SetupStageHandle = {
  permit: InstallWarmPermit;
  beforeBind: (lanes: IsolatedLanes, policy: boolean) => Promise<void>;
};

export interface IsolatedSetupRefs {
  getActive: () => ExtensionInstance | undefined;
  getLanes: () => IsolatedLanes | undefined;
  setLanes: (lanes: IsolatedLanes) => void;
  getStartLease: () => (() => Promise<void>) | undefined;
}

export function validatePersonalStorage(
  host: HostRuntime,
  spec: InstanceSpec,
  isolated: IsolatedSource,
  admission: AdmissionLeaseState | undefined,
  isolation: IsolationConfig | undefined,
  stage: SetupStageHandle | undefined,
): { pin: PersonalStorageIdentity; generation: number; treeDigest: string } | undefined {
  const pin = isolated.personalStorage;
  if (!pin) return undefined;
  const generation = admission?.state.generation;
  if (
    generation === undefined ||
    !host.personalSlots ||
    isolation ||
    stage ||
    spec.source !== "install" ||
    spec.manifest.name !== STORAGE_PLUGIN ||
    pin.sha256 !== spec.sha256 ||
    pin.version !== spec.manifest.version ||
    pin.entry !== isolated.section.entry
  ) {
    throw new Error("Personal storage placement does not match its admission");
  }
  return { pin, generation, treeDigest: pin.treeDigest };
}

export function resolveIsolatedBackend(
  host: HostRuntime,
  personal: { pin: PersonalStorageIdentity } | undefined,
  isolation: IsolationConfig | undefined,
  authority: AbortController,
  checkGrant: (orgId?: string, sameGrant?: StorageStartup["sameGrant"]) => Promise<boolean>,
): LaneBackend {
  if (personal && host.personalSlots) {
    return host.personalSlots.bind(personal.pin, async () => {
      const epoch = await host.grantEpoch.ensureFresh();
      let digest: string | undefined;
      const admitted =
        epoch !== undefined &&
        (await checkGrant(undefined, (id) => {
          digest = id;
          return true;
        }));
      if (
        !admitted ||
        !digest ||
        host.grantEpoch.fresh() !== epoch ||
        authority.signal.aborted ||
        host.closed ||
        host.stopping
      ) {
        throw new Error("Personal storage grant is not current");
      }
      return digest;
    });
  }
  if (isolation) return getSandboxBackend(host, isolation);
  throw new Error("The isolated extension supervisor is not configured");
}

function readStageOrGrant(
  db: ReturnType<typeof kernelDb>,
  stage: SetupStageHandle | undefined,
  active: ExtensionInstance | undefined,
  orgId: string | undefined,
  checkGrant: (orgId?: string) => Promise<boolean>,
): Promise<boolean> {
  if (stage && !active) {
    if (orgId === undefined) return mayPrewarmInstall(db, stage.permit);
    return withOrgScope(orgId, () => mayPrewarmInstall(db, stage.permit, orgId));
  }
  return checkGrant(orgId);
}

async function verifyStorageWarmGrant(
  host: HostRuntime,
  name: string,
  epoch: string,
  pin: PersonalStorageIdentity | undefined,
  authority: AbortController,
  startup: StorageStartup,
  cutover: StorageWarmFence | undefined,
  getActive: () => ExtensionInstance | undefined,
  current: () => boolean,
  checkGrant: (orgId?: string, sameGrant?: StorageStartup["sameGrant"]) => Promise<boolean>,
): Promise<boolean> {
  // Before publication only the candidate with an empty registry slot can recheck.
  // After publication the same instance must still own the slot.
  const live = () =>
    getActive() !== undefined &&
    !authority.signal.aborted &&
    !host.closed &&
    !host.stopping &&
    !startup.signal.aborted &&
    (!cutover || cutover.live()) &&
    (startup.preparing ? (!host.workersOpen || !!pin) && !host.registry.current(name) : current());
  const verify = () => checkGrant(undefined, startup.sameGrant);
  if (!live() || !(await verify()) || !live()) return false;
  const observed = host.grantEpoch.fresh();
  if (observed === undefined) return false;
  if (observed !== epoch) {
    // Allow one sibling publication within the original readiness deadline.
    if (cutover && !cutover.claimRecheck()) return false;
    if (!(await verify()) || !live()) return false;
    if (host.grantEpoch.fresh() !== observed) throw new StorageGrantEpochMoved();
  }
  if (cutover) cutover.epoch = observed;
  return true;
}

export function buildWarmGrantChecker(args: {
  host: HostRuntime;
  name: string;
  db: ReturnType<typeof kernelDb>;
  pin: PersonalStorageIdentity | undefined;
  authority: AbortController;
  storageGate: StorageReadiness | undefined;
  stage: SetupStageHandle | undefined;
  getActive: () => ExtensionInstance | undefined;
  current: () => boolean;
  checkGrant: (orgId?: string, sameGrant?: StorageStartup["sameGrant"]) => Promise<boolean>;
}) {
  const { host, name, db, pin, authority, storageGate, stage, getActive, current, checkGrant } =
    args;
  return async (
    orgId?: string,
    startup?: StorageStartup,
    cutover?: StorageWarmFence,
  ): Promise<boolean> => {
    const epoch = host.grantEpoch.fresh();
    if (authority.signal.aborted || host.closed || epoch === undefined) return false;
    if (startup && storageGate && orgId === undefined) {
      return verifyStorageWarmGrant(
        host,
        name,
        epoch,
        pin,
        authority,
        startup,
        cutover,
        getActive,
        current,
        checkGrant,
      );
    }
    const ok = await readStageOrGrant(db, stage, getActive(), orgId, checkGrant);
    return ok && !authority.signal.aborted && !host.closed && host.grantEpoch.fresh() === epoch;
  };
}

export function buildIsolatedAuthorizer(args: {
  host: HostRuntime;
  name: string;
  spec: InstanceSpec;
  db: ReturnType<typeof kernelDb>;
  authority: AbortController;
  storageGate: StorageReadiness | undefined;
  refs: IsolatedSetupRefs;
  current: () => boolean;
  checkGrant: (orgId?: string) => Promise<boolean>;
}) {
  const { host, name, spec, db, authority, storageGate, refs, current, checkGrant } = args;
  const canConfirm = () => {
    const active = refs.getActive();
    return (
      current() ||
      (active !== undefined &&
        host.drainingInstances.has(active) &&
        !authority.signal.aborted &&
        !host.closed)
    );
  };
  return (orgId?: string, storage?: { signal: AbortSignal | undefined }) => {
    const active = refs.getActive();
    const preparing = () =>
      orgId === undefined &&
      refs.getActive() !== undefined &&
      storageGate?.isProbe(storage?.signal) === true &&
      !authority.signal.aborted &&
      !host.closed &&
      !host.stopping;
    if (host.stopping || (active && host.drainingInstances.has(active)))
      return Promise.reject(new ExtensionDrainingError(name));
    if (active && host.predecessors.has(active))
      return Promise.reject(new ExtensionDrainingError(name));
    if ((!current() || (!host.workersOpen && !(storage && storageGate?.ready()))) && !preparing())
      return Promise.resolve(undefined);
    const scope = orgId === undefined ? { plugin: name } : { plugin: name, orgId };
    let firstProbeRead = preparing() && !current();
    return host.isolatedGrants.issue(
      scope,
      async () => {
        if (preparing()) {
          const first = firstProbeRead;
          firstProbeRead = false;
          const previous = first ? host.registry.current(name) : undefined;
          const epoch = host.grantEpoch.fresh();
          if (epoch === undefined || !(await checkGrant()) || host.stopping) return false;
          const observed = host.grantEpoch.fresh();
          if (observed === undefined) return false;
          // A periodic recheck can span publication only for this exact instance at the same
          // epoch. Never carry an old result across both changes.
          if (observed === epoch) return preparing() || current();
          // A sibling publishing its status can advance the epoch during the first private
          // admission. issue() tags this read with its original epoch, so it must read PostgreSQL
          // again before it can issue the probe grant.
          return first && preparing() && host.registry.current(name) === previous;
        }
        if (!canConfirm()) return false;
        const old =
          refs.getActive() && host.predecessors.get(refs.getActive() as ExtensionInstance);
        if (!old?.publishedSha && (await checkGrant(orgId))) return canConfirm();
        // Only a retained grant can get here after the local freeze. Admission is fenced at the
        // lanes as well, including previously reserved calls.
        const epoch = host.grantEpoch.fresh();
        if (!old || !spec.sha256 || epoch === undefined) return false;
        const read = () =>
          confirmInstallPredecessor(db, {
            plugin: name,
            attemptId: old.attemptId,
            generation: old.generation,
            sha256: spec.sha256 as string,
            permissions: spec.permissions,
            ...(orgId !== undefined && { orgId }),
          });
        return (
          (await (orgId === undefined ? read() : withOrgScope(orgId, read))) &&
          canConfirm() &&
          host.grantEpoch.fresh() === epoch
        );
      },
      () => {
        if (orgId === undefined) storageGate?.lost();
        refs.getLanes()?.revokeOrg(orgId);
        const cutover = host.isolatedCutovers.get(name);
        const curActive = refs.getActive();
        if (
          orgId !== undefined &&
          cutover !== undefined &&
          cutover.previous === curActive &&
          cutover.targets.some((t) => t.orgId === orgId) &&
          !cutover.withdrawnOrgs.has(orgId)
        ) {
          cutover.withdrawnOrgs.add(orgId);
          if (cutover.candidate) host.isolatedLanes.get(cutover.candidate)?.revokeOrg(orgId);
        }
      },
      authority.signal,
    );
  };
}

export function buildDemandAuthorizer(args: {
  host: HostRuntime;
  name: string;
  authority: AbortController;
  storageGate: StorageReadiness | undefined;
  stage: SetupStageHandle | undefined;
  pin: PersonalStorageIdentity | undefined;
  refs: IsolatedSetupRefs;
  current: () => boolean;
  checkWarmGrant: (
    orgId?: string,
    startup?: StorageStartup,
    cutover?: StorageWarmFence,
  ) => Promise<boolean>;
}) {
  const { host, name, authority, storageGate, stage, pin, refs, current, checkWarmGrant } = args;
  return async (
    group: { mode: "deployment" | "org"; orgId?: string | undefined },
    staging: boolean,
  ): Promise<boolean> => {
    const { orgId } = group;
    const candidate = refs.getActive();
    const pass =
      candidate && staging && group.mode === "deployment" && orgId === undefined
        ? host.coldStorage.get(candidate)
        : undefined;
    if (pass && candidate) {
      const lanes = refs.getLanes();
      const seed = lanes?.storageCutover(group, pass.signal);
      if (!seed || !storageGate || stage || pin) return false;
      const end = Math.min(pass.deadline, performance.now() + STARTUP_LANE_WARMUP_MS);
      const limit = AbortSignal.timeout(STARTUP_LANE_WARMUP_MS);
      const cutover: StorageWarmFence = {
        epoch: undefined,
        live: () =>
          seed.current() &&
          refs.getActive() === candidate &&
          !limit.aborted &&
          performance.now() < end &&
          !host.closed &&
          !host.stopping &&
          !host.workersOpen &&
          !authority.signal.aborted &&
          !candidate.signal.aborted &&
          !host.registry.current(name) &&
          host.requiredStorage?.name === name &&
          host.requiredStorage.sha256 === candidate.sha256 &&
          host.coldStorage.get(candidate) === pass &&
          host.storageGates.get(candidate) === storageGate &&
          host.isolatedLanes.get(candidate) === lanes,
        claimRecheck: () => {
          if (pass.rechecked) return false;
          pass.rechecked = true;
          return true;
        },
      };
      const confirmed = () =>
        cutover.live() && cutover.epoch !== undefined && host.grantEpoch.fresh() === cutover.epoch;
      seed.fence(confirmed);
      const allowed = await untilAborted(checkWarmGrant(undefined, pass, cutover), limit);
      return allowed && confirmed();
    }
    return (
      (staging || current()) &&
      (await untilAborted(checkWarmGrant(orgId), AbortSignal.timeout(STARTUP_LANE_WARMUP_MS))) &&
      (staging || current())
    );
  };
}
