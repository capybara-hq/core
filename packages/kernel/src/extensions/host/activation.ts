import { setTimeout as delay } from "node:timers/promises";
import { type ExtensionManifest, OBJECT_STORE_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { core } from "zod";
import { getPath } from "../../config/fields.js";
import { withExtensionCredential } from "../../db/extension-db-pool.js";
import { kernelDb } from "../../db/kernel-schema.js";
import type { PendingExtension } from "../admission.js";
import { deploymentConfigHash } from "../config-hash.js";
import { extensionFileIssues, toIssues } from "../config-issues.js";
import { dbLoginFailureOf, dbLoginGate, readExtensionDbLoginState } from "../db-login-state.js";
import { schemaFields } from "../deployment-config-store.js";
import { type ExtensionInstance, ManifestMismatchError } from "../instance.js";
import { assertIsolatedSection } from "../isolated/admission.js";
import { StorageReadinessError } from "../isolated/storage-readiness.js";
import { parseLoadGate } from "../org-levels.js";
import { fixtureRevision } from "./admission.js";
import { assertReloadDependencies, isolatedManifestOf, migratePlugin } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { discardStage } from "./staging.js";
import { dropPending, notePending } from "./status.js";
import {
  type Activation,
  CLOSED_DURING_LOAD,
  errMsg,
  hasHostServices,
  IN_PROCESS_STORE_FULL_ACCESS,
  IN_PROCESS_STORE_REFUSAL,
  type InstallFailureReason,
  type InstallStage,
  type InstanceSpec,
  pendingReasonOf,
  warnPending,
} from "./types.js";

type FailSoftFn = (
  reason: InstallFailureReason,
  e: unknown,
  admission?: { action: string; refuseDeclaration?: boolean },
) => Promise<undefined>;

type StatusBase = {
  plugin: string;
  version: string;
  sha256: string | null;
  source: Activation["source"];
};

async function resolveActivatedManifest(
  host: HostRuntime,
  a: Activation,
  failSoft: FailSoftFn,
): Promise<ExtensionManifest | undefined> {
  let manifest = a.manifest;
  // P5.2: an object store never runs in the kernel process (test fixtures excepted), and no
  // other provider is elected in its place: before any of its code is imported.
  if (
    !a.isolated &&
    !fixtureRevision(host, a) &&
    manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT)
  ) {
    const isolation = host.config.get().extensionHost.isolation !== undefined;
    return failSoft(
      "setup_failed",
      new Error(isolation ? IN_PROCESS_STORE_FULL_ACCESS : IN_PROCESS_STORE_REFUSAL),
      {
        action: isolation
          ? "Install a store revision whose capabilities all fit the isolated tier."
          : "Configure extensionHost.isolation and restart the replica.",
      },
    );
  }
  // Approved trusted installs may import here. Pending installs use only their static manifest.
  if (a.importModule && a.decision.action !== "pending") {
    try {
      manifest = await a.importModule();
    } catch (e) {
      if (host.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
      return failSoft(
        e instanceof ManifestMismatchError ? "manifest_mismatch" : "import_failed",
        e,
      );
    }
  }
  if (a.isolated && a.decision.action !== "pending") {
    try {
      // Neither a cached placement nor a declaration flag authorizes host services.
      assertIsolatedSection(
        a.isolated.section,
        hasHostServices(a.isolated) ? await host.isolatedGrantFor(a) : a.isolated.grant,
      );
      manifest = isolatedManifestOf(a.isolated.section);
    } catch (error) {
      return failSoft("import_failed", error, {
        action:
          "Install a revision that declares supported isolated capabilities and configuration.",
        refuseDeclaration: true,
      });
    }
  }
  return manifest;
}

async function checkActivationFileConfig(
  host: HostRuntime,
  a: Activation,
  name: string,
  schema: core.$ZodType | undefined,
  base: StatusBase,
  retryLater: () => void,
): Promise<boolean> {
  if (!host.config.extensionFiles.length) return true;
  const issues = extensionFileIssues(host.config.extensionFiles, name, schemaFields(schema));
  if (!issues.length) return true;
  if (a.source !== "install") host.configValidity.set(name, false);
  const detail = issues.map((i) => i.message).join(" ");
  if (host.configReported.get(name) !== detail) {
    host.configReported.set(name, detail);
    host.log.warn("extension not loaded: invalid file configuration", { plugin: name, detail });
  }
  retryLater();
  await host.writeStatus({ ...base, state: "pending", reason: "config", detail });
  return false;
}

async function handlePendingActivation(
  host: HostRuntime,
  name: string,
  pending: PendingExtension,
  schema: core.$ZodType | undefined,
  parsed: ReturnType<typeof parseLoadGate> | undefined,
  base: StatusBase,
  retryLater: () => void,
): Promise<void> {
  // Awaiting approval: skip config check, migration and setup; still register valid secrets.
  if (parsed?.success) host.reportSecrets(schema, parsed.data);
  const before = host.pendingPlugins.find((p) => p.plugin === name);
  notePending(host, pending);
  retryLater();
  if (
    before?.version !== pending.version ||
    before.reason !== pending.reason ||
    before.status !== pending.status
  ) {
    warnPending(host.log, pending);
  }
  await host.writeStatus({
    ...base,
    state: "pending",
    reason: pendingReasonOf(pending),
    detail: pending.detail ?? null,
  });
}

async function recordInvalidActivationConfig(
  host: HostRuntime,
  a: Activation,
  name: string,
  raw: unknown,
  error: core.$ZodError,
  base: StatusBase,
  retryLater: () => void,
): Promise<void> {
  if (
    host.requiredStorage?.name === name &&
    host.requiredStorage.mayBeNew &&
    host.requiredStorage.sha256 === a.sha256 &&
    !host.registry.current(name) &&
    !Object.hasOwn(host.extensionConfig, name) &&
    !(await host.installs.hasStoredDeploymentConfig(name)) &&
    error.issues.every(
      (issue) =>
        issue.code === "invalid_type" &&
        getPath(raw, issue.path.map(String).join(".")) === undefined,
    )
  ) {
    host.initialStorage = { name, sha256: a.sha256 };
  }
  // Report schema paths and issue kinds only, since custom messages can expose input values.
  const issues = toIssues(error);
  const detail = issues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ");
  const unconfigured =
    a.optionalBootstrap === true &&
    issues.every((issue) => {
      const value = issue.path === "" ? raw : getPath(raw, issue.path);
      return value === undefined || value === "";
    });
  const level = unconfigured ? "info" : "warn";
  const report = `${level}:${detail}`;
  if (host.configReported.get(name) !== report) {
    host.configReported.set(name, report);
    const next =
      "set it on its extension page in Admin → Plugins or in the startup config; it loads without a restart";
    host.log[level](
      unconfigured
        ? `optional preinstalled extension is waiting for deployment config (${next})`
        : `extension not loaded: its deployment config is missing or invalid (${next})`,
      { plugin: name, source: a.source, detail },
    );
  }
  retryLater();
  await host.writeStatus({ ...base, state: "pending", reason: "config", detail });
}

async function validateActivationConfig(
  host: HostRuntime,
  a: Activation,
  manifest: ExtensionManifest,
  base: StatusBase,
  retryLater: () => void,
): Promise<{ ok: true; config: unknown; schema: core.$ZodType | undefined } | { ok: false }> {
  const name = manifest.name;
  const schema = manifest.config?.deployment;
  const readConfig = !((a.importModule || a.isolated) && a.decision.action === "pending");
  if (readConfig && !(await checkActivationFileConfig(host, a, name, schema, base, retryLater))) {
    return { ok: false };
  }
  let raw: unknown;
  try {
    if (readConfig) raw = await host.rawConfigOf(name, schema);
  } catch (e) {
    if (host.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
    host.log.error("cannot read the stored deployment config of plugin", { plugin: name, err: e });
    retryLater();
    await host.writeStatus({
      ...base,
      state: "pending",
      reason: "config",
      detail: "cannot read the stored deployment config",
    });
    return { ok: false };
  }
  // Load gate (spec A §5.4a): overridable fields may stay empty on the platform; hidden and
  // read-only fields must be complete.
  const parsed = readConfig && schema ? parseLoadGate(schema, raw) : undefined;
  if (a.source !== "install") host.configValidity.set(name, parsed?.success ?? true);
  if (a.decision.action === "pending") {
    await handlePendingActivation(host, name, a.decision.pending, schema, parsed, base, retryLater);
    return { ok: false };
  }
  dropPending(host, name);
  if (schema && parsed) {
    if (!parsed.success) {
      await recordInvalidActivationConfig(host, a, name, raw, parsed.error, base, retryLater);
      return { ok: false };
    }
    host.configReported.delete(name);
    host.reportSecrets(schema, parsed.data);
    return { ok: true, config: parsed.data, schema };
  }
  return { ok: true, config: raw, schema };
}

async function runActivationMigration(
  host: HostRuntime,
  a: Activation,
  manifest: ExtensionManifest,
  base: StatusBase,
  failSoft: FailSoftFn,
): Promise<boolean> {
  const name = manifest.name;
  // The start gate: without a ready login the extension stays off before migration.
  const gate = dbLoginGate(await readExtensionDbLoginState(kernelDb(host.deps.db), name));
  if (gate) {
    if (a.source !== "install") host.pendingActivations.set(name, a);
    await host.writeStatus({ ...base, ...gate });
    return false;
  }
  // The isolated runner must be available before an isolated revision can migrate or activate.
  if (
    a.isolated &&
    !host.config.get().extensionHost.isolation &&
    !(a.isolated.personalStorage && host.personalSlots)
  ) {
    await failSoft(
      "setup_failed",
      new Error("The isolated extension supervisor is not configured"),
      {
        action: "Configure extensionHost.isolation and restart the replica.",
        refuseDeclaration: true,
      },
    );
    return false;
  }
  if (a.isolated) {
    try {
      await host.dbIdentity.resolve(name);
    } catch {
      await failSoft(
        "migration_failed",
        new Error("The isolated extension has no dedicated database identity"),
        { action: "Provision the extension database login with capybara migrate." },
      );
      return false;
    }
  }
  const migrating: Promise<unknown> = a.migrate
    ? a.migrate()
    : host.dbIdentity.resolve(name).then((identity) => {
        // abort-any(rare): once per extension migration
        const signal = a.isolated
          ? AbortSignal.any([
              host.abort.signal,
              AbortSignal.timeout(host.config.get().extensionHost.migrationTimeoutSeconds * 1000),
            ])
          : host.abort.signal;
        // A refused password tries the current, then the pending one, once (28P01 seam).
        return withExtensionCredential(
          identity,
          () => host.dbIdentity.candidates(name),
          (connection) =>
            migratePlugin(
              kernelDb(host.deps.db),
              connection,
              manifest,
              a.migrationsDir,
              host.deps.connectTimeoutMs,
              signal,
              a.isolated,
            ),
          {
            connectTimeoutMs: host.deps.connectTimeoutMs,
            recovery: host.credentialRecovery(name),
          },
        );
      });
  host.migrating = migrating;
  try {
    let result = await migrating;
    if (
      result === "busy" &&
      a.migrate &&
      host.requiredStorage?.name === name &&
      !host.workersOpen
    ) {
      const until =
        performance.now() + host.config.get().extensionHost.migrationTimeoutSeconds * 1000;
      for (
        let pause = 50;
        result === "busy" && performance.now() < until;
        pause = Math.min(1000, pause * 2)
      ) {
        await delay(Math.min(pause, until - performance.now()), undefined, {
          signal: host.abort.signal,
        });
        if (performance.now() < until) result = await a.migrate();
      }
    }
    if (result === "busy") {
      await host.writeStatus({
        ...base,
        state: "pending",
        reason: "migration",
        detail: "another replica is running this package's migrations",
      });
      return false;
    }
    return true;
  } catch (e) {
    if (host.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
    if (a.fatal && !a.isolated) throw e;
    await failSoft("migration_failed", e);
    return false;
  } finally {
    host.migrating = undefined;
  }
}

async function claimStagedInstance(
  host: HostRuntime,
  name: string,
  stage: InstallStage,
  spec: InstanceSpec,
): Promise<ExtensionInstance> {
  if (stage.configHash !== spec.configHash || stage.previous !== host.registry.current(name)) {
    await discardStage(host, name);
    throw new Error("The staged generation changed before activation");
  }
  assertReloadDependencies(host, spec);
  const committed = await kernelDb(host.deps.db)
    .selectFrom("extension_install_attempts as a")
    .innerJoin("extension_installs as i", "i.name", "a.plugin")
    .where("a.id", "=", stage.permit.attemptId)
    .where("a.phase", "=", "published")
    .whereRef("i.install_generation", "=", "a.published_generation")
    .whereRef("i.sha256", "=", "a.target_sha")
    .select(
      sql<number>`greatest(0,extract(epoch from (a.drain_until-clock_timestamp()))*1000)`.as(
        "remaining",
      ),
    )
    .executeTakeFirst();
  if (!committed) {
    await discardStage(host, name);
    throw new Error("The publication no longer matches this stage");
  }
  const old = stage.previous && host.predecessors.get(stage.previous);
  if (old) {
    old.deadline = performance.now() + Number(committed.remaining);
    old.publishedSha = stage.permit.sha256;
  }
  host.installStages.delete(name);
  stage.release(true);
  return stage.instance;
}

/**
 * Admit a reviewed revision, resolve deployment config, migrate, and register it. Ineligible
 * config leaves the extension pending. A same-tier replacement keeps the previous instance
 * available until the new instance registers. Tier transitions drain before replacement.
 */
export async function activateHostExtension(
  host: HostRuntime,
  a: Activation,
  setupTimeoutMs?: number,
  startup = false,
): Promise<ExtensionInstance | undefined> {
  const name = a.manifest.name;
  const base: StatusBase = {
    plugin: name,
    version: a.manifest.version,
    sha256: a.sha256,
    source: a.source,
  };
  // Install records are reconciled from PostgreSQL, while declarations need a local retry.
  const retryLater = () => {
    if (a.source !== "install") host.pendingActivations.set(name, a);
  };
  const failSoft: FailSoftFn = async (reason, e, admission) => {
    const detail = errMsg(e);
    if (admission && a.sha256) {
      await host.reportAdmissionRefusal(name, a.sha256, detail, admission.action);
    } else {
      host.logFailure(name, a.sha256, reason, e, { version: a.manifest.version });
    }
    await host.writeStatus({ ...base, state: "failed", reason, detail, ...dbLoginFailureOf(e) });
    if (e instanceof StorageReadinessError && host.requiredStorage?.name === name)
      host.storageReason = `${reason}: ${detail}`;
    if (a.fatal && a.isolated && admission?.refuseDeclaration) {
      throw new Error(`Configured extension ${name} was refused: ${errMsg(e)}`, { cause: e });
    }
    if (a.isolated) retryLater();
    return undefined;
  };
  const manifest = await resolveActivatedManifest(host, a, failSoft);
  if (!manifest) return undefined;
  if (host.initialStorage?.name === name) host.initialStorage = undefined;
  const validated = await validateActivationConfig(host, a, manifest, base, retryLater);
  if (!validated.ok) return undefined;
  if (host.closed) throw new Error(CLOSED_DURING_LOAD);
  if (!(await runActivationMigration(host, a, manifest, base, failSoft))) return undefined;
  if (host.closed) throw new Error(CLOSED_DURING_LOAD);
  const spec: InstanceSpec = {
    manifest,
    isolated: a.isolated,
    entryUrl: a.entryUrl,
    source: a.source,
    sha256: a.sha256,
    config: validated.config,
    configHash: deploymentConfigHash(validated.schema, validated.config),
    permissions: a.set,
  };
  let inst: ExtensionInstance;
  try {
    const stage = host.installStages.get(name);
    const cold =
      startup &&
      !stage &&
      !host.personalSlots &&
      !host.workersOpen &&
      !host.registry.current(name) &&
      !host.specs.has(name);
    if (
      stage &&
      spec.source === "install" &&
      stage.permit.sha256 === spec.sha256 &&
      spec.isolated
    ) {
      inst = await claimStagedInstance(host, name, stage, spec);
    } else {
      inst = await host.setupReplacement(spec, setupTimeoutMs, a.grant.lease);
    }
    await host.prepareStorage(inst, false, undefined, cold);
  } catch (e) {
    if (host.closed) throw new Error(CLOSED_DURING_LOAD, { cause: e });
    if (a.fatal && !a.isolated) throw e;
    return failSoft("setup_failed", e);
  }
  if (host.closed || host.stopping) {
    await inst.dispose({ drainMs: 0 }).catch((err: unknown) => {
      host.log.warn("plugin context close failed", { plugin: name, err });
    });
    throw new Error(CLOSED_DURING_LOAD);
  }
  // Upgrade: replace load parameters, register new instance first, then retire the old one.
  host.specs.set(name, spec);
  host.withdrawnCutovers.delete(name);
  if (a.source !== "install") host.declaredActivations.set(name, a);
  host.unloadedForDependency.delete(name);
  const old = host.switchGeneration(inst);
  host.loggedFailures.delete(name);
  await host.writeStatus({
    ...base,
    state: "loaded",
    reason: null,
    detail: host.checkConfigUi(manifest),
  });
  if (old) host.retire(old);
  return inst;
}
