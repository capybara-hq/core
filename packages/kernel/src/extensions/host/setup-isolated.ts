import type { ExtensionManifest } from "@capybara-hq/plugin-sdk";
import { ExtensionEffects } from "../../ctx/durable-effects.service.js";
import { ExtensionEffectKeys } from "../../ctx/durable-keys.js";
import type { ExtensionDbConnection } from "../../db/extension-db.js";
import { kernelDb } from "../../db/kernel-schema.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { readIsolatedGrant } from "../isolated/authorization.js";
import { takeDockerRow } from "../isolated/device-docker-host.js";
import { IsolatedExtensionQuota } from "../isolated/lanes.js";
import { IsolationObserver } from "../isolated/metrics.js";
import { isolatedDestinationAllowed } from "../isolated/network-allowance.js";
import { isolatedRevision } from "../isolated/revision.js";
import type { StorageReadiness } from "../isolated/storage-readiness.js";
import { instanceRevision } from "../revision-grants.js";
import type { AdmissionLeaseState } from "../revocation-leases.js";
import { type devicePublisherFor, reviewedPackageFilesOf } from "./admission.js";
import { declaredRevisionFacts, isolatedModelStart } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { dbCredentials, e2bCreateBackend, warnConnectionBudget } from "./runtime-init.js";
import {
  buildDemandAuthorizer,
  buildIsolatedAuthorizer,
  buildWarmGrantChecker,
  type IsolatedSetupRefs,
  resolveIsolatedBackend,
  type SetupStageHandle,
  validatePersonalStorage,
} from "./setup-isolated-auth.js";
import {
  hasHostServices,
  type InstanceSpec,
  type IsolatedSource,
  type StorageStartup,
} from "./types.js";

export type { IsolatedSetupRefs, SetupStageHandle } from "./setup-isolated-auth.js";

export async function buildIsolatedManifest(args: {
  host: HostRuntime;
  spec: InstanceSpec;
  isolated: IsolatedSource;
  identity: ExtensionDbConnection;
  authority: AbortController;
  storageGate: StorageReadiness | undefined;
  admission: AdmissionLeaseState | undefined;
  stage: SetupStageHandle | undefined;
  devicePublisher: Awaited<ReturnType<typeof devicePublisherFor>>;
  refs: IsolatedSetupRefs;
}): Promise<{
  manifest: ExtensionManifest;
  warmCheck: (orgId?: string, startup?: StorageStartup) => Promise<boolean>;
}> {
  const {
    host,
    spec,
    isolated,
    identity,
    authority,
    storageGate,
    admission,
    stage,
    devicePublisher,
    refs,
  } = args;
  const name = spec.manifest.name;
  const isolation = host.config.get().extensionHost.isolation;
  const personal = validatePersonalStorage(host, spec, isolated, admission, isolation, stage);
  const personalStorage = personal
    ? { generation: personal.generation, treeDigest: personal.treeDigest }
    : undefined;
  let quota = host.quota.get(name);
  if (!quota) {
    quota = new IsolatedExtensionQuota(() => host.capacity());
    host.quota.set(name, quota);
  }
  host.usageFlusher.start();

  const revision = spec.sha256 ?? spec.entryUrl;
  const observer = new IsolationObserver(name, revision, host.orgLabels.label, host.usageCounters);
  const modules = host.modules;
  const db = kernelDb(host.deps.db);
  const current = () =>
    refs.getActive() !== undefined &&
    !authority.signal.aborted &&
    !host.closed &&
    host.registry.current(name) === refs.getActive();
  // A config-declared extension's exact revision, its grant's identity.
  const { version: declaredVersion, sha512: declaredSha512 } = declaredRevisionFacts(
    spec.manifest,
    spec.permissions,
    isolated,
  ).revision;
  // No digest: nothing is admitted (fail closed).
  const declaredRevision =
    declaredSha512 === null ? undefined : { version: declaredVersion, sha512: declaredSha512 };
  const checkGrant = (
    orgId?: string,
    sameGrant?: StorageStartup["sameGrant"],
  ): Promise<boolean> => {
    const read = () =>
      readIsolatedGrant(db, {
        personalStorage,
        sameGrant,
        plugin: name,
        installedSha: spec.source === "install" ? spec.sha256 : undefined,
        ...(spec.source !== "install" && { revision: declaredRevision }),
        permissions: spec.permissions,
        orgId,
      });
    return orgId === undefined ? read() : withOrgScope(orgId, read);
  };
  const backend = resolveIsolatedBackend(host, personal, isolation, authority, checkGrant);
  const nodeBudget = backend.capacity();
  const checkWarmGrant = buildWarmGrantChecker({
    host,
    name,
    db,
    pin: personal?.pin,
    authority,
    storageGate,
    stage,
    getActive: refs.getActive,
    current,
    checkGrant,
  });
  const authorize = buildIsolatedAuthorizer({
    host,
    name,
    spec,
    db,
    authority,
    storageGate,
    refs,
    current,
    checkGrant,
  });
  let configuredFloor: number | undefined;
  let pendingFloor = false;
  const refreshFloor = () => {
    if (!host.capacityOverrides || pendingFloor || authority.signal.aborted) return;
    pendingFloor = true;
    void host.capacityOverrides
      .readFor(name)
      .then(
        ({ extension }) => {
          configuredFloor = extension?.minWarmLanes;
        },
        () => {},
      )
      .finally(() => {
        pendingFloor = false;
      });
  };
  refreshFloor();
  const declared = spec.manifest.permissions?.network ?? [];
  warnConnectionBudget(host);
  const slots = host.personalSlots;
  const storageAdmission =
    personal && slots && host.profile
      ? host.profile.bindStorage(
          personal.pin,
          personal.generation,
          host.config.get().roles[0] ?? "",
          {
            checkGrant: () => checkWarmGrant(),
            serving: () => {
              const active = refs.getActive();
              return (
                current() &&
                host.personalSlots === slots &&
                active !== undefined &&
                !host.drainingInstances.has(active) &&
                !host.predecessors.has(active) &&
                active.personalStorage === personal.pin &&
                active.personalStorageGeneration === personal.generation &&
                !!active.storageReady?.()
              );
            },
          },
        )
      : undefined;
  if (personal && !storageAdmission) throw new Error("Missing personal storage admission");
  // abort-any(cached): created once per isolated instance and retained for its lifetime.
  const manifest = await isolatedRevision({
    storageAdmission,
    storageGate,
    staged: true,
    beforeBind: stage
      ? async (boundLanes, policy) => {
          await stage.beforeBind(boundLanes, policy);
          const startLease = refs.getStartLease();
          if (!startLease) throw new Error("Missing staged permission lease");
          await startLease();
        }
      : undefined,
    manifest: spec.manifest,
    revision,
    observer,
    section: isolated.section,
    // A model provider's lanes and binding are keyed by the reviewed archive digest.
    ...(await isolatedModelStart(
      { ...spec, isolated },
      revision,
      (plugin, sha256) => instanceRevision(kernelDb(host.deps.db), plugin, { sha256 }),
      host.options,
    )),
    // A staged start reuses the convergence's admission, except the device realm of host services,
    // read again from the live grant (#2278 L5; the lease refuses per call too).
    grant: stage && !hasHostServices(isolated) ? isolated.grant : await host.isolatedGrantFor(spec),
    // The kernel's permission set (tables parsed from migration SQL), never the author's
    // annotation: what the grant was reviewed for.
    declaresTables: spec.permissions.tables.length > 0,
    identity,
    // The revision's gate follows rotations: the hint and the 28P01 path re-read the row.
    credentials: dbCredentials(host, name),
    backend,
    profile: host.profile,
    deploymentOnly: !!personal,
    session: host.sandboxSession,
    postgresSocket: personal ? "/var/run/postgresql/.s.PGSQL.5432" : isolation?.postgresSocket,
    package: {
      root: isolated.root,
      files: await reviewedPackageFilesOf(host, spec),
    },
    // A TCP upstream without TLS only for a loopback PostgreSQL in dev and tests.
    allowInsecureLoopback: host.config.get().net.allowInsecureLoopback,
    socketDir: isolation?.socketDir ?? "/run/capybara/personal-store",
    nodeBudget,
    runtimeUrl: host.config.get().db.url,
    signal: AbortSignal.any([
      host.abort.signal,
      authority.signal,
      ...(host.profile ? [host.profile.signal] : []),
    ]),
    quota,
    demand: {
      configuredFloor: () => configuredFloor,
      authorize: buildDemandAuthorizer({
        host,
        name,
        authority,
        storageGate,
        stage,
        pin: personal?.pin,
        refs,
        current,
        checkWarmGrant,
      }),
      report: (samples) => {
        if (!current()) return;
        host.laneDemand?.report({
          plugin: name,
          revision,
          replicas: host.demandReplicaCount,
          samples,
        });
        void host.refreshDemandReplicaCount();
        refreshFloor();
      },
      forget: (orgId) => host.laneDemand?.forget(name, revision, orgId),
    },
    readOrgAdmissionPolicy: async (orgId) => {
      const result = await host.capacityOverrides?.readFor(name, orgId);
      if (result?.org) {
        const { weight, maxShare } = result.org;
        return { weight, maxShare };
      }
    },
    onLanes: (value) => {
      refs.setLanes(value);
    },
    onCrash: (retryAfterMs, cause) => {
      storageGate?.lost();
      const exited = cause === "exited";
      host.log.warn(
        exited
          ? "Isolated extension sandbox exited unexpectedly"
          : "Isolated extension sandbox failed to start",
        { plugin: name, retryAfterMs },
      );
      void host.status
        .note(
          name,
          exited
            ? `Isolated sandbox crashed. Retry is delayed by ${retryAfterMs} ms.`
            : `Isolated sandbox failed to start. Retry is delayed by ${retryAfterMs} ms.`,
        )
        .catch(() => {});
    },
    onStartFailure: ({ mode, orgId, failure, category, reason, isolationCheck }) => {
      host.laneStartWarnings(name, (suppressed) =>
        host.log.warn("Isolated extension lane failed to start", {
          plugin: name,
          mode,
          ...(orgId !== undefined && { orgId }),
          failure,
          ...(category !== undefined && { category }),
          ...(reason !== undefined && { reason }),
          ...(isolationCheck !== undefined && { isolationCheck }),
          suppressed,
        }),
      );
    },
    onPgUpstreamRefusal: (reason, suppressed) => {
      host.log.warn("Isolated PostgreSQL multiplexer refused an upstream login", {
        plugin: name,
        reason,
        suppressed,
      });
    },
    cleanupFault: () => {
      host.log.error("Isolated extension sandbox removal could not be confirmed", {
        plugin: name,
      });
      void host.status
        .note(name, "Isolated sandbox cleanup could not be confirmed")
        .catch(() => {});
    },
    rls: host.config.get().db.rls,
    databaseTimeouts: {
      statementMs: host.config.get().db.extensionStatementTimeoutMs,
      idleInTransactionMs: host.config.get().db.extensionIdleTransactionTimeoutMs,
    },
    roles: host.config.get().roles,
    effective: (orgId) => host.effective.get(orgId, name),
    webFetchMaxChars: () => host.config.get().web.fetch.maxPageChars,
    codecSinkBudget: host.codecSinkBudget,
    devicePublisher,
    deviceEngines: {
      ...(devicePublisher?.plugin === "device-docker" && { docker: takeDockerRow }),
      ...(devicePublisher?.plugin === "device-e2b" && {
        e2b: () => ({
          db: host.kernelDbHandle,
          endpoint: host.e2bEndpoint(),
          idleMinutes: () => host.config.get().sandbox.limits.suspendAfterIdleMinutes,
          deploymentId: () => host.config.get().deployment.id,
          create: e2bCreateBackend(host),
        }),
      }),
    },
    policyInputBudget: host.policyInputBudget,
    authorize,
    broker: {
      plugin: name,
      current,
      ...(host.connectorReferences !== undefined && {
        connectorReferences: host.connectorReferences,
      }),
      effects: () => {
        if (!modules) throw new Error("Extension effects are unavailable");
        return modules.get(ExtensionEffects, { strict: false });
      },
      keys: () => {
        if (!modules) throw new Error("Extension effect keys are unavailable");
        return modules.get(ExtensionEffectKeys, { strict: false });
      },
      network: (url, orgId) =>
        isolatedDestinationAllowed(declared, url, orgId, (org) => host.networkPolicies.get(org)),
    },
  });
  return { manifest, warmCheck: checkWarmGrant };
}
