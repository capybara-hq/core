import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExtensionManifest,
  extensionPointRefs,
  OBJECT_STORE_EXTENSION_POINT,
  type ObjectStore,
  PRIVATE_ENDPOINT_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import { ClientBuilds } from "../client/client-builds.service.js";
import type { KernelConfig } from "../config/schema.js";
import { createExtensionNet } from "../ctx/net.js";
import { ApiError } from "../errors.js";
import { loadBootstrapManifest } from "../extensions/bootstrap-extra.js";
import { type ExtensionCli, openExtensionCli } from "../extensions/cli.js";
import { assertSecretsReachable } from "../extensions/host.js";
import { importExtensionModule, matchesSection } from "../extensions/instance.js";
import { installedExtensionTier, revisionPlacementOf } from "../extensions/isolated/tier.js";
import { type PermissionSet, permissionKeys } from "../extensions/permission-set.js";
import { type RevisionDecision, revisionServingKeys } from "../extensions/revision-approvals.js";
import { packageRootOf, syncPackage } from "../extensions/sync.js";
import type { KernelLogger } from "../log.js";
import { packagePath } from "../packages/tgz.js";
import { PrefixedStorage } from "../storage/storage.service.js";
import { CatalogImportModule, CatalogModule } from "./catalog.module.js";
import { CatalogService } from "./catalog.service.js";
import { PluginImport } from "./plugin-import.js";
import { PlatformPluginUpdater } from "./plugin-upgrade.js";

/** {@link openCatalogCli}'s result: the extension CLI context plus the catalog services. */
export interface CatalogCli extends ExtensionCli {
  catalog: CatalogService;
  /** Plugin import (prepare / confirm). The CLI acts without an account (actor `null`). */
  imports: PluginImport;
  /**
   * The platform plugin update (`capybara bootstrap` raises a pinned plugin without an extension
   * with it), acting without an account (actor `null`).
   */
  updater: PlatformPluginUpdater;
}

/** What the CLI can do with the deployment's object store, and why not when it cannot. */
export type CliObjectStore = { store: ObjectStore } | { store: undefined; reason: string };

/**
 * Sets up the deployment's object-store extension inside the CLI process. The CLI hosts no
 * extensions, so this runs only the provider's `setup` with a context that offers `config`,
 * `provide` and `net` (the kernel's guarded client, for the platform only; any other ctx access
 * fails). It uses a provider only when replicas would load it:
 * - a config-declared one: its revision's own grant admits it and its deployment config is valid;
 * - else an install record desired enabled (e.g. the bootstrap plugin object-store-s3) whose
 *   reviewed manifest provides `object-store@1` and whose name no config-declared extension takes:
 *   a package with migrations has had them run for its sha256 (`migrated_sha`; the CLI never
 *   migrates), its revision's own grant admits it (the replicas' admission rule),
 *   the package syncs into `syncDir` (checked against its sha256), its module matches the reviewed
 *   manifest, and its deployment config is valid.
 * Config-declared providers are tried first, then install records by name.
 */
export async function loadCliObjectStore(
  cli: Pick<
    ExtensionCli,
    | "inspected"
    | "deploymentConfigs"
    | "deploymentConfigOf"
    | "declaredAdmission"
    | "revisionApprovals"
    | "config"
    | "configIssues"
    | "installs"
    | "packageSet"
    | "readPackage"
  >,
  log: Pick<KernelLogger, "warn">,
  syncDir: string,
  /** The CLI's lifetime: ends the selected store's reused connections on close. */
  stop: AbortSignal = new AbortController().signal,
): Promise<CliObjectStore> {
  const providers = cli.inspected.filter((p) =>
    p.manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT),
  );
  const declared = new Set(cli.inspected.map((p) => p.manifest.name));
  const installed = (await cli.installs.desired()).filter(
    (d) =>
      !declared.has(d.name) &&
      extensionPointRefs(d.section.manifest?.provides ?? []).includes(OBJECT_STORE_EXTENSION_POINT),
  );
  if (providers.length === 0 && installed.length === 0) {
    return { store: undefined, reason: "no object-store extension is declared or installed" };
  }
  // the replicas' admission: each revision by its own grant
  const isolated = (name: string) => ({
    store: undefined,
    reason: `${name} requires isolated execution. Import from /admin/plugins in the admin console.`,
  });
  if (providers[0]?.isolated) return isolated(providers[0].manifest.name);
  const reasons: string[] = [];
  const admission =
    providers.length === 0
      ? undefined
      : await cli.declaredAdmission().catch((err: unknown) => {
          log.warn("the CLI could not read the config-declared extension grants", { err });
          reasons.push("the config-declared object stores' revision grants could not be read");
          return undefined;
        });
  /** Runs `setup` with the restricted context; the store it provided, or undefined (reason noted). */
  const setUp = async (
    manifest: ExtensionManifest,
    config: unknown,
    permissions: PermissionSet,
    grant: RevisionDecision,
  ) => {
    const name = manifest.name;
    const declared = new Set(permissionKeys(permissions));
    const served = revisionServingKeys(permissions, grant);
    let store: ObjectStore | undefined;
    // this revision's ctx.net reuses connections until its setup is abandoned or the CLI closes
    const retired = new AbortController();
    // abort-any(rare): CLI only: one object store per command
    const ctx = new Proxy(
      {
        config,
        provide(point: string, impl: unknown) {
          if (point === OBJECT_STORE_EXTENSION_POINT) store = impl as ObjectStore;
        },
        // The kernel's guarded client for the platform's own endpoint (object-store-s3 0.1.0-rc.15
        // and later reach S3 through it): the same policy as a replica's ctx.net, a
        // net.privateEndpoints alias granted to the plugin included. The CLI acts for no org.
        net: createExtensionNet({
          config: { get: () => cli.config },
          allowances: {
            policyFor: async () => {
              throw new Error("the CLI makes no organization-bound ctx.net request");
            },
          },
          log,
          plugin: name,
          privateEndpointDeclared: (alias) =>
            declared.has(`${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`),
          privateEndpointGranted: (alias) => {
            const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`;
            if (served.has(key)) return { allowed: true };
            return {
              allowed: false,
              reason: grant.refusedKeys.includes(key) ? "revoked" : "ungranted",
            };
          },
          signal: AbortSignal.any([retired.signal, stop]),
          reuseConnections: true,
        }),
      },
      {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          throw new Error(`the CLI does not support ctx.${String(prop)}`);
        },
      },
    );
    try {
      // biome-ignore lint/suspicious/noExplicitAny: a restricted context stands in for the full one
      await manifest.setup(ctx as any);
    } catch (err) {
      log.warn("the CLI cannot set up the object store extension", { plugin: name, err });
      reasons.push(`${name} needs more than ctx.config, ctx.provide and ctx.net`);
      retired.abort();
      return undefined;
    }
    if (!store) {
      reasons.push(`${name} provided no object store`);
      retired.abort();
    }
    return store;
  };
  for (const provider of admission === undefined ? [] : providers) {
    const name = provider.manifest.name;
    if (provider.isolated) {
      return isolated(name);
    }
    const decision = admission?.decisions.find((d) => d.plugin === name);
    if (decision?.action === "pending") {
      reasons.push(`${name} awaits permission approval`);
      continue;
    }
    const hasConfig = provider.manifest.config?.deployment !== undefined;
    if (cli.configIssues.has(name) || (hasConfig && !cli.deploymentConfigs.has(name))) {
      reasons.push(`${name} is not configured (pending deployment config)`);
      continue;
    }
    const grant = admission?.grants.get(name);
    if (!grant) continue;
    const store = await setUp(
      provider.manifest,
      cli.deploymentConfigs.get(name) ?? {},
      provider.permissions,
      grant,
    );
    if (store) return { store };
  }
  for (const d of installed) {
    if (
      cli.config.extensionHost?.isolation &&
      revisionPlacementOf(d, "available", undefined).decision.server.mode !== "full-access"
    )
      return isolated(d.name);
    try {
      const tier = await installedExtensionTier(
        d,
        () => loadBootstrapManifest({}),
        { get: (sha) => cli.readPackage(sha) },
        true,
      );
      if (tier !== "trusted") {
        reasons.push(`${d.name} did not pass trusted admission`);
        continue;
      }
    } catch {
      reasons.push(`${d.name} could not be verified for trusted execution`);
      continue;
    }
    // Replicas set it up only after its migrations ran (ensureMigrated records migrated_sha); the
    // CLI never migrates, so a package whose migrations have not run for this sha is skipped
    if (d.section.migrations !== undefined && d.migratedSha !== d.sha256) {
      reasons.push(`${d.name} awaits its migrations (a replica runs them when it loads it)`);
      continue;
    }
    let set: PermissionSet;
    try {
      set = await cli.packageSet(d.sha256);
    } catch (err) {
      log.warn("the CLI cannot read an installed object store package", { plugin: d.name, err });
      reasons.push(`${d.name}: its package cannot be read`);
      continue;
    }
    const grant = await cli.revisionApprovals.decideRevision(
      {
        revision: { plugin: d.name, version: d.version, sha512: d.sha512 },
        set,
        section: d.section,
        required: d.required,
      },
      { catalogItemId: d.catalogItemId },
    );
    if (!grant.wouldServe) {
      reasons.push(`${d.name} awaits permission approval (${grant.status})`);
      continue;
    }
    let manifest: ExtensionManifest;
    try {
      const url = await syncPackage(
        syncDir,
        d.name,
        d.sha256,
        { get: (sha) => cli.readPackage(sha) },
        { maxBytes: cli.config.packages.maxBytes },
      );
      manifest = await importExtensionModule(
        url,
        d.name,
        packageRootOf(url, packagePath(d.section.entry)),
      );
      assertSecretsReachable(manifest);
    } catch (err) {
      log.warn("the CLI cannot load an installed object store extension", { plugin: d.name, err });
      reasons.push(`${d.name} cannot be loaded`);
      continue;
    }
    if (!matchesSection(manifest, d.name, d.section.manifest)) {
      reasons.push(`${d.name}: its module does not match the reviewed manifest`);
      continue;
    }
    const config = await cli.deploymentConfigOf(d.name, manifest.config?.deployment);
    if (!config.ok) {
      reasons.push(`${d.name} is not configured (pending deployment config)`);
      continue;
    }
    const store = await setUp(manifest, config.value, set, grant);
    if (store) return { store };
  }
  return { store: undefined, reason: reasons.join("; ") };
}

/** `storage.unavailable` with the CLI's constraint spelled out (the generic text points to a plugin install). */
class CliStorage extends PrefixedStorage {
  constructor(
    deps: ConstructorParameters<typeof PrefixedStorage>[0],
    private readonly reason: string | undefined,
  ) {
    super(deps);
  }

  override assertAvailable(): void {
    if (this.available) return;
    throw new ApiError(
      "storage.unavailable",
      `Object storage is not available to the CLI (${this.reason ?? "unknown"}). The CLI can use only a config-declared or installed and enabled object-store extension that is approved, configured and whose setup needs only ctx.config and ctx.provide; import this plugin in the admin console instead`,
    );
  }
}

/**
 * The CLI's plugin catalog context (`capybara plugins *`): {@link openExtensionCli} with the
 * catalog's {@link CatalogImportModule} and {@link CatalogModule} (whose platform plugin update
 * `capybara bootstrap` raises a pinned plugin without an extension with), so {@link PluginImport},
 * {@link CatalogService} and {@link PlatformPluginUpdater} are the kernel's providers. Imports run with actor `null` (the operator of the
 * deployment, like `capybara extensions install`: no super-admin re-check, audits without an
 * actor, revision grants recorded with source `operator_cli`). Files of the plugin (skills, connector
 * templates, icons) go to the deployment's object store, set up in-process from the declared or
 * installed object-store extension (see {@link loadCliObjectStore}; an installed package is synced
 * into a temporary directory removed on `close`); connector templates of connectors the
 * plugin does not bring are checked statically only (the CLI loads no connector).
 */
export async function openCatalogCli(
  config: KernelConfig,
  log: KernelLogger,
  opts: { resolveFrom?: string } = {},
): Promise<CatalogCli> {
  const cli = await openExtensionCli(config, log, {
    ...opts,
    modules: [CatalogImportModule, CatalogModule],
  });
  let syncDir: string | undefined;
  // the selected object store's connections live as long as this CLI context
  const netStop = new AbortController();
  const removeSyncDir = async () => {
    if (syncDir !== undefined) await rm(syncDir, { recursive: true, force: true }).catch(() => {});
  };
  try {
    syncDir = await mkdtemp(join(tmpdir(), "capybara-cli-"));
    const { store, ...rest } = await loadCliObjectStore(cli, log, syncDir, netStop.signal);
    const storage = new CliStorage(
      {
        provider: () => store,
        plugins: async () => cli.inspected.map((p) => p.manifest.name),
      },
      "reason" in rest ? rest.reason : undefined,
    );
    // Plugin files go to that store; connector templates get static checks only (the CLI loads
    // no connector; the org install re-checks them). Config-declared names come from the
    // inspection (the registry), marketplace imports are not offered by the CLI.
    const imports = cli.app.get(PluginImport);
    imports.useCliStorage(storage);
    // and so do the client files of a package with client code (stored with the package)
    cli.app.get(ClientBuilds).useCliStorage(storage);
    const catalog = cli.app.get(CatalogService);
    return {
      ...cli,
      catalog,
      imports,
      updater: cli.app.get(PlatformPluginUpdater),
      async close() {
        netStop.abort();
        await cli.close();
        await removeSyncDir();
      },
    };
  } catch (e) {
    netStop.abort();
    await cli.close();
    await removeSyncDir();
    throw e;
  }
}
