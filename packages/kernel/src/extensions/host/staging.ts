import { createHash } from "node:crypto";
import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { kernelDb } from "../../db/kernel-schema.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { packagePath } from "../../packages/tgz.js";
import { untilAborted } from "../../until-aborted.js";
import { type InstallWarmPermit, mayPrewarmInstall } from "../approved-permissions.js";
import { deploymentConfigHash } from "../config-hash.js";
import { extensionFileIssues } from "../config-issues.js";
import { schemaFields } from "../deployment-config-store.js";
import type { ExtensionInstance } from "../instance.js";
import type { IsolatedLanes, WarmLaneTarget } from "../isolated/lanes.js";
import { isolatedSectionGrant, revisionPlacementOf, withTestAdmission } from "../isolated/tier.js";
import { parseLoadGate } from "../org-levels.js";
import { permissionSetOfSection, readMigrationSql } from "../package.js";
import { type GrantSurface, readGrantSurfaceBySha256 } from "../revocation-leases.js";
import { packageRootOf } from "../sync.js";
import { testAdmission, testPoints } from "./admission.js";
import { assertReloadDependencies, isolatedManifestOf } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import {
  CutoverAuthorityError,
  CutoverCapacityError,
  type InstalledExtensionLoader,
  type InstallStage,
  type InstanceSpec,
  type StageInstallInput,
} from "./types.js";

async function runAuthorityCheck(
  host: HostRuntime,
  db: ReturnType<typeof kernelDb>,
  name: string,
  signal: AbortSignal,
  permit: InstallWarmPermit,
  targets: WarmLaneTarget[],
): Promise<{ eligible: WarmLaneTarget[]; stable: boolean }> {
  signal.throwIfAborted();
  const epoch = host.grantEpoch.fresh();
  if (epoch === undefined) throw new CutoverAuthorityError("epoch_unavailable");
  const eligible: WarmLaneTarget[] = [];
  for (const target of targets) {
    signal.throwIfAborted();
    const org = target.orgId;
    const allowed =
      org === undefined
        ? await mayPrewarmInstall(db, permit)
        : await withOrgScope(
            org,
            async () =>
              (await mayPrewarmInstall(db, permit, org)) &&
              (await host.effective.get(org, name)).ok,
          );
    if (allowed) eligible.push(target);
  }
  signal.throwIfAborted();
  if (!(await mayPrewarmInstall(db, permit))) throw new CutoverAuthorityError("authority");
  const current = host.grantEpoch.fresh();
  if (current === undefined) throw new CutoverAuthorityError("epoch_unavailable");
  return { eligible, stable: current === epoch };
}

async function confirmStageAuthority(
  host: HostRuntime,
  db: ReturnType<typeof kernelDb>,
  name: string,
  signal: AbortSignal,
  permit: InstallWarmPermit,
  targets: WarmLaneTarget[] = [],
): Promise<WarmLaneTarget[]> {
  const first = await untilAborted(
    runAuthorityCheck(host, db, name, signal, permit, targets),
    signal,
  );
  if (first.stable) return first.eligible;
  // The epoch covers the whole deployment. Recheck the same attempt and targets once under the
  // new epoch, within the original stage budget. Never normalize a withdrawal into a smaller
  // successful warm-up.
  const second = await untilAborted(
    runAuthorityCheck(host, db, name, signal, permit, targets),
    signal,
  ).catch((err: unknown) => {
    signal.throwIfAborted();
    if (err instanceof CutoverAuthorityError) throw err;
    throw new CutoverAuthorityError("recheck_failed");
  });
  if (!second.stable) throw new CutoverAuthorityError("epoch_changed");
  if (
    second.eligible.length !== first.eligible.length ||
    second.eligible.some((t, i) => t !== first.eligible[i])
  )
    throw new CutoverAuthorityError("authority");
  return second.eligible;
}

async function createInstallStage(args: {
  host: HostRuntime;
  db: ReturnType<typeof kernelDb>;
  loader: InstalledExtensionLoader;
  input: StageInstallInput;
  previous: ExtensionInstance | undefined;
  signal: AbortSignal;
}): Promise<InstallStage> {
  const { host, db, loader, input, previous, signal } = args;
  const name = input.plugin;
  const section = input.section as PluginExtensionSection;
  const d = { name, version: input.target_version, sha256: input.target_sha, section };
  // Only the staged registration uses this reviewed surface. Its lease stays suspended until the
  // real grant and the matching install generation commit.
  const surface: GrantSurface | undefined = input.review_intent
    ? {
        keys: input.review_intent.keys,
        realms: input.review_intent.realms,
        disabledKeys: [],
        retiredKeys: [],
        retiredForcing: {},
        state: "approved",
        generation: 0,
      }
    : await readGrantSurfaceBySha256(db, d.sha256);
  if (
    revisionPlacementOf(d, host.hostIsolation(), surface, testPoints(host, name)).placement !==
    "isolated"
  )
    throw new Error("The target no longer admits isolated execution");
  const entryUrl = await loader.sync({
    ...d,
    source: "file",
    required: false,
    catalogItemId: null,
    sha512: null,
    migratedSha: null,
  });
  const root = packageRootOf(entryUrl, packagePath(section.entry));
  const reviewed = section.migrations === undefined ? undefined : await loader.packageFiles(d);
  const permissions = permissionSetOfSection(
    section,
    await readMigrationSql(root, section, reviewed),
  );
  const permit: InstallWarmPermit = {
    plugin: name,
    attemptId: input.id,
    sha256: d.sha256,
    configHash: input.config_hash,
    permissions,
  };
  await confirmStageAuthority(host, db, name, signal, permit);
  const manifest = isolatedManifestOf(section);
  const schema = manifest.config?.deployment;
  const [issue] = extensionFileIssues(host.config.extensionFiles, name, schemaFields(schema));
  if (issue) throw new Error(issue.message);
  const raw = await host.rawConfigOf(name, schema);
  const parsed = schema ? parseLoadGate(schema, raw) : undefined;
  if (parsed && !parsed.success) throw new Error("The target deployment config is invalid");
  const config = parsed?.data ?? raw;
  const spec: InstanceSpec = {
    manifest,
    entryUrl,
    permissions,
    config,
    source: "install",
    sha256: d.sha256,
    configHash: deploymentConfigHash(schema, config),
    isolated: {
      root,
      section,
      grant: withTestAdmission(isolatedSectionGrant(d, surface), testAdmission(host, d.name)),
    },
  };
  assertReloadDependencies(host, spec);
  let registered!: (value: { lanes: IsolatedLanes; policy: boolean }) => void;
  let release!: (published: boolean) => void;
  const ready = new Promise<{ lanes: IsolatedLanes; policy: boolean }>((resolve) => {
    registered = resolve;
  });
  const decision = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const instance = host.setup(
    spec,
    Math.ceil(Number(input.remaining)) + host.reloadSetupTimeoutMs(),
    undefined,
    {
      permit,
      beforeBind: async (lanes, policy) => {
        registered({ lanes, policy });
        if (!(await untilAborted(decision, host.abort.signal)))
          throw new Error("Cutover cancelled");
      },
    },
  );
  void instance.catch(() => {});
  try {
    const result = await untilAborted(
      Promise.race([
        ready,
        instance.then(() => {
          throw new Error("Missing stage");
        }),
      ]),
      signal,
    );
    const stage: InstallStage = {
      ...result,
      permit,
      configHash: spec.configHash,
      previous,
      release,
      instance,
      generation: input.previous_generation,
      remainingMs: input.drain_seconds * 1000,
    };
    host.installStages.set(name, stage);
    return stage;
  } catch (error) {
    release(false);
    throw error;
  }
}

function freezeStagePredecessor(
  host: HostRuntime,
  input: StageInstallInput,
  previous: ExtensionInstance,
  stage: InstallStage,
  signal: AbortSignal,
): void {
  signal.throwIfAborted();
  const name = input.plugin;
  const old = host.isolatedLanes.get(previous);
  if (!old) throw new Error("Missing serving lanes");
  const resume = old.freezeDispatch();
  previous.inflight.installGate = {
    source: old.admissionIdentity,
    wait: (waitSignal, deadline) => old.beforeAdmission(waitSignal, deadline),
    config: async (orgId) => {
      if (orgId === undefined) return host.registry.deploymentConfig(name);
      if ((await host.enabledPlugins(orgId)).has(name)) {
        const effective = await host.effective.get(orgId, name);
        if (effective.ok) return effective.config;
      }
      throw new Error("The replacement is unavailable in this organization");
    },
  };
  stage.resume = () => {
    delete previous.inflight.installGate;
    resume();
  };
  host.predecessors.set(previous, {
    attemptId: input.id,
    generation: stage.generation,
    deadline: performance.now() + stage.remainingMs,
  });
}

async function collectStageTargets(
  host: HostRuntime,
  name: string,
  previous: ExtensionInstance | undefined,
  stage: InstallStage,
  signal: AbortSignal,
): Promise<WarmLaneTarget[]> {
  const targets = previous ? (host.isolatedLanes.get(previous)?.warmTargets() ?? []) : [];
  if (!stage.policy) return targets;
  const limit = host.capacity().servingLanes;
  if (!host.laneDemand) throw new Error("Cannot read policy demand");
  let after: string | undefined;
  do {
    const page = await host.laneDemand.policyOrgs(name, limit + 1, after);
    for (const orgId of page) {
      if (targets.some((t) => t.orgId === orgId)) continue;
      targets.push({ orgId, mode: "org", count: 1 });
    }
    after = page.length > limit ? page.at(-1) : undefined;
    signal.throwIfAborted();
  } while (after);
  return targets;
}

export async function stageInstall(
  host: HostRuntime,
  input: StageInstallInput,
  freeze: boolean,
): Promise<{ permit: InstallWarmPermit; targetsHash: string }> {
  const budget = AbortSignal.timeout(Math.max(1, Math.ceil(Number(input.remaining))));
  // abort-any(rare): bounded by the active attempt and host lifetime
  const signal = AbortSignal.any([budget, host.abort.signal]);
  // Wait outside host serialization so withdrawal and shutdown can still proceed.
  const source = freeze ? host.registry.current(input.plugin) : undefined;
  const resumeGroups = source ? await host.hooks.pausePolicyGroups(source, signal) : undefined;
  const preparing = host.serial(async () => {
    host.assertProfile();
    signal.throwIfAborted();
    const loader = host.installLoader;
    const name = input.plugin;
    const previous = host.registry.current(name);
    if (
      !loader ||
      host.stopping ||
      host.hostIsolation() !== "available" ||
      (previous &&
        (!previous.isolated ||
          previous.sha256 !== input.previous_sha ||
          previous.source !== "install"))
    )
      throw new Error("The serving revision is not available for cutover");
    const db = kernelDb(host.deps.db);
    // A still-fresh cache or an in-flight poll may predate this approval.
    // Keep the two fences separate: setup between them may take seconds.
    if ((await untilAborted(host.grantEpoch.refreshAfterCommit(), signal)) === undefined)
      throw new CutoverAuthorityError("epoch_unavailable");
    let stage = host.installStages.get(name);
    if (stage && stage.permit.attemptId !== input.id) {
      await discardStage(host, name);
      stage = undefined;
    }
    if (!stage) {
      if (freeze) throw new Error("The replica missed the warm phase");
      stage = await createInstallStage({ host, db, loader, input, previous, signal });
    }
    if (stage.previous !== previous)
      throw new Error("The serving generation changed during preparation");
    if (freeze && previous !== source)
      throw new Error("The policy generation changed before freeze");
    if (freeze && previous && !stage.resume) {
      freezeStagePredecessor(host, input, previous, stage, signal);
    }
    const targets = await collectStageTargets(host, name, previous, stage, signal);
    const eligible = await confirmStageAuthority(host, db, name, signal, stage.permit, targets);
    eligible.sort((a, b) => (a.orgId ?? "").localeCompare(b.orgId ?? ""));
    const targetsHash = createHash("sha256")
      .update(JSON.stringify([stage.configHash, eligible]))
      .digest("hex");
    return { stage, eligible, targetsHash };
  });
  const { stage, eligible, targetsHash } = await preparing.finally(resumeGroups);
  // Waiting for spare capacity must not serialize unrelated reconciliation or withdrawal.
  const total = eligible.reduce((sum, t) => sum + t.count, 0);
  if (!freeze && stage.lanes.warmStatus(eligible) < total) {
    // Preserve the serving snapshot while warming its replacement. Count only ready, non-closing
    // lanes on A. Temporary charges (e.g. a retiring child) can still clear, so quota.atCapacity
    // alone must never reject the attempt.
    const serving = stage.previous
      ? host.isolatedLanes.get(stage.previous)?.warmTargets()
      : undefined;
    const retained = serving?.reduce((sum, t) => sum + t.count, 0) ?? 0;
    const missing = retained + total - host.capacity().servingLanes;
    if (missing > 0) throw new CutoverCapacityError(missing);
    await stage.lanes.prewarm(eligible, signal, "cutover");
  }
  if (
    signal.aborted ||
    host.stopping ||
    host.installStages.get(input.plugin) !== stage ||
    host.registry.current(input.plugin) !== stage.previous ||
    stage.lanes.warmStatus(eligible) !== total ||
    (freeze && stage.frozen !== targetsHash)
  )
    throw new Error("The staged capacity changed or could not be reserved");
  stage.frozen = targetsHash;
  return { permit: stage.permit, targetsHash };
}

export function stagedAttempts(host: HostRuntime): InstallWarmPermit[] {
  return [...host.installStages.values()].map((s) => s.permit);
}

export function discardInstall(host: HostRuntime, permit: InstallWarmPermit): Promise<void> {
  return host.serial(async () => {
    if (host.installStages.get(permit.plugin)?.permit.attemptId === permit.attemptId)
      await discardStage(host, permit.plugin);
  });
}

export async function discardStage(host: HostRuntime, plugin: string): Promise<void> {
  const stage = host.installStages.get(plugin);
  if (!stage) return;
  host.installStages.delete(plugin);
  if (stage.previous) host.predecessors.delete(stage.previous);
  stage.resume?.();
  stage.release(false);
  await stage.instance.then(
    (i) => host.disposeQuietly(i, 0),
    () => {},
  );
}
