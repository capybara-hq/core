import type { ObjectStore } from "@capybara-hq/plugin-sdk";
import { ClientBuilds } from "../client/client-builds.service.js";
import type { KernelConfig } from "../config/schema.js";
import { ApiError } from "../errors.js";
import { type ExtensionCli, openExtensionCli } from "../extensions/cli.js";
import type { KernelLogger } from "../log.js";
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

/** Why the CLI has no object store (P5.2). */
export const CLI_OBJECT_STORE_REFUSAL =
  "object storage runs only in the isolated extension tier and the CLI has no isolated host; import plugins from /admin/plugins in the admin console";

/**
 * The deployment's object store in the CLI process: none. Object storage runs only in the isolated
 * tier (P5.2) and the CLI hosts no extensions, so it never sets a provider up in process, whether
 * config-declared or installed; what needs the store is imported in the admin console instead.
 */
export function loadCliObjectStore(): CliObjectStore {
  return { store: undefined, reason: CLI_OBJECT_STORE_REFUSAL };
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
      `Object storage is not available to the CLI: ${this.reason ?? "unknown"}`,
    );
  }
}

/**
 * The CLI's plugin catalog context (`capybara plugins *`): {@link openExtensionCli} with the
 * catalog's {@link CatalogImportModule} and {@link CatalogModule} (whose platform plugin update
 * `capybara bootstrap` raises a pinned plugin without an extension with), so {@link PluginImport},
 * {@link CatalogService} and {@link PlatformPluginUpdater} are the kernel's providers. Imports run with actor `null` (the operator of the
 * deployment, like `capybara extensions install`: no super-admin re-check, audits without an
 * actor, revision grants recorded with source `operator_cli`). The CLI has no object store
 * ({@link loadCliObjectStore}): a plugin whose files (skills, connector templates, icons, client
 * code) need it is refused with `storage.unavailable`; connector templates of connectors the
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
  try {
    const { store, ...rest } = loadCliObjectStore();
    const storage = new CliStorage(
      {
        provider: () => store,
        plugins: async () => cli.inspected.map((p) => p.manifest.name),
      },
      "reason" in rest ? rest.reason : undefined,
    );
    // Plugin files would go to that store, which refuses them; connector templates get static
    // checks only (the CLI loads no connector; the org install re-checks them). Config-declared
    // names come from the inspection (the registry), marketplace imports are not offered by the CLI.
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
      close: () => cli.close(),
    };
  } catch (e) {
    await cli.close();
    throw e;
  }
}
