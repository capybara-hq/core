import { type ExtensionManifest, POLICY_HOOK_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import { kernelDb } from "../../db/kernel-schema.js";
import type { PendingExtension } from "../admission.js";
import {
  approvedInstallForDiagnostic,
  revisionKey,
  revisionsLiveReplicasServe,
  servingKeysOf,
} from "../approved-permissions.js";
import { configFormSchema, describeConfigUiProblems } from "../config-json-schema.js";
import type { HostIsolation } from "../execution-realm.js";
import type { DesiredExtension } from "../installs.js";
import type { SandboxProbe } from "../isolated/backend.js";
import type { ReplicaIsolationRecord } from "../isolated/status.js";
import { decidePlacement, type RevisionPlacement, revisionPlacementOf } from "../isolated/tier.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { permissionKeys } from "../permission-set.js";
import { type GrantSurface, readGrantSurfacesBySha256 } from "../revocation-leases.js";
import { type ExtensionLoadStatus, ISOLATION_UNAVAILABLE, replicaReportId } from "../sources.js";
import { declaredRevisionFacts } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { getSandboxBackend } from "./runtime-init.js";
import { type InstallFailureReason, ISOLATION_DIAGNOSTIC_TTL_MS } from "./types.js";

export function hostIsolation(host: HostRuntime): HostIsolation {
  if (!host.config.get().extensionHost.isolation) return "not_configured";
  return host.isolationState ?? "failing";
}

/**
 * Probes the isolation supervisor with the same read-only Engine and image checks a sandbox start
 * runs (Linux, cgroup v2, the mandatory security options, the local runtime image).
 */
export async function probeIsolation(host: HostRuntime): Promise<HostIsolation> {
  const isolation = host.config.get().extensionHost.isolation;
  if (!isolation) {
    host.isolationState = undefined;
    host.lastProbe = undefined;
    return "not_configured";
  }
  let result: SandboxProbe;
  try {
    result = await getSandboxBackend(host, isolation).probe();
  } catch (err) {
    // A probe that could not run is no readiness signal: never keep an earlier `available`.
    host.isolationState = "failing";
    throw err;
  }
  host.lastProbe = { result, at: new Date() };
  host.isolationState = result.ok ? "available" : "failing";
  return host.isolationState;
}

/**
 * What this replica records for the isolation status projection (`ReplicaIsolationStore`): its
 * last probe and the placements of its last convergence.
 */
export function isolationRecord(host: HostRuntime): ReplicaIsolationRecord {
  return { probe: host.lastProbe, placement: host.placements };
}

/**
 * The newest grant of each install's revision, or undefined when the read failed: a revision
 * already serving then keeps its admission (a read error is never a refusal), and any other
 * revision is admitted as without a grant.
 */
export async function readGrantSurfaces(
  host: HostRuntime,
  desired: DesiredExtension[],
): Promise<Map<string, GrantSurface> | undefined> {
  try {
    return await readGrantSurfacesBySha256(
      kernelDb(host.deps.db),
      desired.map((d) => d.sha256),
    );
  } catch (err) {
    host.log.warn("reading extension revision grants for admission failed", { err });
    return undefined;
  }
}

/**
 * Records where the convergence placed each admitted install (plan task 1.5a), for the isolation
 * status projection and the inventory.
 */
export function recordPlacements(
  host: HostRuntime,
  isolation: HostIsolation,
  placements: RevisionPlacement[],
  unavailable: ReadonlyMap<string, string>,
  awaitingReview: ReadonlyMap<string, string>,
  desired: readonly DesiredExtension[],
): void {
  host.placementDraft = { host: isolation, placements, unavailable, awaitingReview, desired };
  for (const name of unavailable.keys()) {
    if (host.unavailableLogged.has(name)) continue;
    host.log.error(
      "isolation supervisor failing: this replica does not serve an extension that runs isolated",
      {
        plugin: name,
        host: isolation,
        reason: ISOLATION_UNAVAILABLE,
        replica: replicaReportId(host.status.replicaId, host.config.get().masterKey),
      },
    );
  }
  host.unavailableLogged = new Set(unavailable.keys());
}

/**
 * The placement record of this replica (plan task 1.5a), written after convergence activated what
 * it could: where each serving revision actually runs, and revisions not served for placement
 * reasons (pending review, isolation unavailable here).
 */
export function commitPlacements(host: HostRuntime): void {
  const draft = host.placementDraft;
  if (!draft) return;
  host.placementDraft = undefined;
  const byName = new Map(draft.desired.map((d) => [d.name, d]));
  const recorded: RevisionPlacement[] = [];
  const seen = new Set<string>();
  const actual = (name: string): RevisionPlacement["placement"] | undefined => {
    const inst = host.registry.current(name);
    if (!inst) return undefined;
    // The serving instance's own execution: an isolated archive declared in config runs
    // isolated too, though only installs record an execution tier.
    return inst.isolated ? "isolated" : "in_process";
  };
  for (const p of draft.placements) {
    const d = byName.get(p.plugin);
    const inst = host.registry.current(p.plugin);
    seen.add(p.plugin);
    if (d && inst?.sha256 === d.sha256) {
      recorded.push({ ...p, placement: actual(p.plugin) ?? p.placement });
    } else if (
      (p.placement === "unavailable" && draft.unavailable.has(p.plugin)) ||
      (p.placement === "pending_review" && draft.awaitingReview.has(p.plugin))
    ) {
      recorded.push(p);
    }
  }
  // Sent back to review by a revocation (no decision was placed for it).
  for (const name of draft.awaitingReview.keys()) {
    const d = byName.get(name);
    if (!d || seen.has(name)) continue;
    recorded.push({
      ...revisionPlacementOf(d, draft.host, undefined, testIsolatedPointsFor(host.options, d.name)),
      uncovered: {},
      placement: "pending_review",
    });
  }
  for (const [name, info] of host.declaredInfo) {
    const mode = actual(name);
    if (mode === undefined || host.specs.get(name)?.source !== "config") continue;
    recorded.push({
      ...decidePlacement({
        plugin: name,
        version: info.manifest.version,
        section: info.facts.section as DesiredExtension["section"],
        keys: permissionKeys(info.facts.set),
        host: draft.host,
        grant: undefined,
        testIsolatedPoints: testIsolatedPointsFor(host.options, info.facts.revision),
      }),
      uncovered: {},
      placement: mode,
    });
  }
  host.placements = recorded;
  host.routeIsolationTargets = new Map(
    recorded.flatMap((p) => {
      const target = byName.get(p.plugin);
      return p.placement === "unavailable" && target ? [[p.plugin, target] as const] : [];
    }),
  );
  host.routeIsolationChecks.clear();
}

export async function reportAdmissionRefusal(
  host: HostRuntime,
  plugin: string,
  sha256: string,
  detail: string,
  action: string,
): Promise<void> {
  const recorded = await kernelDb(host.deps.db)
    .insertInto("extension_admission_refusals")
    .values({ plugin, sha256 })
    .onConflict((conflict) => conflict.doNothing())
    .returning("plugin")
    .executeTakeFirst();
  if (recorded) {
    host.log.error("Extension revision refused", {
      plugin,
      sha256,
      detail: host.log.redact(detail).slice(0, 500),
      action,
    });
  }
}

/** Deduplicated error logging for install load failures: logs once per `<sha>:<reason>`. */
export function logFailure(
  host: HostRuntime,
  plugin: string,
  sha256: string | null,
  reason: InstallFailureReason,
  err: unknown,
  fields: Record<string, unknown>,
): void {
  const key = `${sha256}:${reason}`;
  if (host.loggedFailures.get(plugin) === key) return;
  host.loggedFailures.set(plugin, key);
  host.log.error("installed extension not loaded", {
    plugin,
    sha256,
    reason,
    err,
    ...fields,
  });
}

/** Records or replaces a pending extension entry for `ExtensionHost.pending`. */
export function notePending(host: HostRuntime, p: PendingExtension): void {
  const at = host.pendingPlugins.findIndex((x) => x.plugin === p.plugin);
  if (at >= 0) host.pendingPlugins[at] = p;
  else host.pendingPlugins.push(p);
}

/** Removes an extension from the pending list. */
export function dropPending(host: HostRuntime, plugin: string): void {
  const at = host.pendingPlugins.findIndex((x) => x.plugin === plugin);
  if (at >= 0) host.pendingPlugins.splice(at, 1);
}

/**
 * Checks the config UI hints of a loaded module's deployment schema (spec §4.1). Invalid hints
 * never fail the load: the form schemas drop their `x-ui`, one warning per `<name>@<version>` is
 * logged, and the returned text goes into the status detail (null when valid).
 */
export function checkConfigUi(host: HostRuntime, manifest: ExtensionManifest): string | null {
  const parts: string[] = [];
  for (const level of ["deployment"] as const) {
    const schema = manifest.config?.[level];
    if (!schema) continue;
    try {
      const { problems } = configFormSchema(schema as z.ZodTypeAny, level, {
        provides: manifest.provides,
      });
      if (problems.length > 0) parts.push(describeConfigUiProblems(level, problems));
    } catch (err) {
      parts.push(
        `${level} config UI hints could not be checked (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  if (parts.length === 0) return null;
  const detail = parts.join("; ");
  const key = `${manifest.name}@${manifest.version}`;
  if (!host.configUiWarned.has(key)) {
    host.configUiWarned.add(key);
    host.log.warn(
      "extension config UI hints are invalid and ignored: its config forms show plain fields",
      { plugin: manifest.name, version: manifest.version, detail },
    );
  }
  return detail;
}

/** Appends a note to an existing replica status row; warns only on write failure. */
export async function noteStatus(host: HostRuntime, plugin: string, detail: string): Promise<void> {
  try {
    await host.status.note(plugin, detail);
  } catch (e) {
    host.log.warn("cannot write plugin replica status", { plugin, err: e });
  }
}

/**
 * The sha512 of the config-declared revision this replica serves for `plugin` (its grant's
 * identity, `declaredRevisionFacts`): the activation that loaded the current instance. Null when
 * nothing runs here or the plugin is an install.
 */
function servedDeclaredSha512(host: HostRuntime, plugin: string, serving: boolean): string | null {
  const a = host.declaredActivations.get(plugin);
  if (!serving || a === undefined || host.registry.current(plugin)?.source !== "config") {
    return null;
  }
  return declaredRevisionFacts(a.manifest, a.set, a.isolated).revision.sha512;
}

function resolveServingSha256(
  s: ExtensionLoadStatus,
  cur: { sha256: string | null } | undefined,
): string | null {
  if (s.servingSha256 !== undefined) return s.servingSha256;
  if (s.state === "loaded") return s.sha256;
  return cur?.sha256 ?? null;
}

/**
 * Writes this replica's load status; a failure only warns (the status is for the admin console
 * and never affects the load).
 */
export async function writeStatus(host: HostRuntime, status: ExtensionLoadStatus): Promise<void> {
  const waiting = status.state === "failed" || status.state === "pending";
  if (
    host.requiredStorage?.name === status.plugin &&
    host.requiredStorage.sha256 === status.sha256
  ) {
    host.storageReason = waiting
      ? (status.reason ?? status.state)
      : "lane, backend or current grant";
    if (waiting && host.storageReason !== "config") host.initialStorage = undefined;
  }
  const cur = waiting ? host.registry.current(status.plugin) : undefined;
  const other =
    cur && (cur.sha256 !== status.sha256 || cur.version !== status.version) ? cur : null;
  const enriched: ExtensionLoadStatus = {
    ...status,
    ...(waiting &&
      status.servingVersion === undefined && { servingVersion: other?.version ?? null }),
    servingSha256: resolveServingSha256(status, cur),
    // A config-declared extension's served revision (an install's is its package's digest): the
    // activation that loaded the instance serving here, if any.
    servingSha512:
      status.servingSha512 !== undefined
        ? status.servingSha512
        : servedDeclaredSha512(host, status.plugin, status.state === "loaded" || cur !== undefined),
  };
  if (enriched.source === "install") {
    if (enriched.state === "unloaded") host.installRows.delete(enriched.plugin);
    else
      host.installRows.set(enriched.plugin, {
        version: enriched.version,
        sha256: enriched.sha256 as string,
      });
  }
  await persistStatus(host, enriched);
}

export async function persistStatus(host: HostRuntime, s: ExtensionLoadStatus): Promise<void> {
  host.failedStatusWrites.set(s.plugin, s);
  try {
    await host.status.write(s);
    if (host.failedStatusWrites.get(s.plugin) === s) host.failedStatusWrites.delete(s.plugin);
  } catch (e) {
    host.log.warn("cannot write plugin replica status", { plugin: s.plugin, err: e });
  }
}

/**
 * Policy expectations follow the grants and deployment state for every execution tier: the mounts
 * the live grant of each desired install's and config-declared extension's revision serves
 * (`permissions.hooks.policy:<mount>`).
 */
export async function refreshPolicyExpectations(
  host: HostRuntime,
  desired: readonly DesiredExtension[],
): Promise<void> {
  const db = kernelDb(host.deps.db);
  // The desired revisions, and the ones live replicas still serve (an upgrade waiting for
  // review keeps serving the old one, whose policy hooks stay expected), only for plugins the
  // deployment still wants.
  const wanted = new Set([...host.declaredInfo.keys(), ...desired.map((d) => d.name)]);
  const revisions = [
    ...[...host.declaredInfo.values()].map((d) => d.facts.revision),
    ...desired.map((d) => ({ plugin: d.name, version: d.version, sha512: d.sha512 })),
    ...(await revisionsLiveReplicasServe(db)).filter((r) => wanted.has(r.plugin)),
  ].flatMap((r) => (r.sha512 === null ? [] : [{ ...r, sha512: r.sha512 }]));
  const keys = await servingKeysOf(db, revisions);
  const next = new Map<string, Set<string>>();
  for (const r of revisions) {
    for (const key of keys.get(revisionKey(r)) ?? []) {
      if (!key.startsWith(POLICY_HOOK_KEY_PREFIX)) continue;
      const mounts = next.get(r.plugin) ?? new Set<string>();
      mounts.add(key.slice(POLICY_HOOK_KEY_PREFIX.length));
      next.set(r.plugin, mounts);
    }
  }
  host.policyExpected = new Map([...next].map(([name, mounts]) => [name, [...mounts].sort()]));
}

/**
 * Plugins that deployment state expects to run `policy` hooks on the mount point (M-1): enabled
 * and approved, with the mount in `permissions.policyHooks`. In-process, no I/O.
 */
export function expectedPolicy(host: HostRuntime, mount: string): string[] {
  return [...host.policyExpected].flatMap(([name, mounts]) =>
    mounts.includes(mount) ? [name] : [],
  );
}

/**
 * Only a locally refused revision can reach the grant read. A short single-flight cache keeps
 * repeated unauthenticated requests off the database. The answer controls error text only.
 */
export async function routeIsolationBlock(host: HostRuntime, plugin: string): Promise<boolean> {
  const target = host.routeIsolationTargets.get(plugin);
  if (!target || host.registry.current(plugin) || host.hostIsolation() !== "failing") {
    return false;
  }
  const now = performance.now();
  let check = host.routeIsolationChecks.get(plugin);
  if (!check || check.expiresAt <= now) {
    check = {
      expiresAt: now + ISOLATION_DIAGNOSTIC_TTL_MS,
      authorized: approvedInstallForDiagnostic(kernelDb(host.deps.db), {
        plugin,
        sha256: target.sha256,
        version: target.version,
      }).catch(() => false),
    };
    host.routeIsolationChecks.set(plugin, check);
  }
  return (
    (await check.authorized) &&
    check.expiresAt > performance.now() &&
    host.routeIsolationTargets.get(plugin) === target &&
    host.hostIsolation() === "failing" &&
    !host.registry.current(plugin)
  );
}
