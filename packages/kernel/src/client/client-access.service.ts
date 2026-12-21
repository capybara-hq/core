import { CLIENT_API_VERSION, EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { orgUsable } from "../catalog/org-intent.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { approvedClientBuild } from "../extensions/approved-permissions.js";
import { enabledExtensionsQuery } from "../extensions/enabled.js";
import { STALE_RECONCILE_PERIODS } from "../extensions/lifecycle-topics.js";
import { orgIconScope, type PluginIconScope, PluginIcons } from "../extensions/plugin-icons.js";
import {
  CLIENT_EXTENSIONS_SETTING,
  type ClientExtensionsKillSwitch,
  parseClientExtensions,
  readClientExtensions,
} from "../identity/settings.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { can, type OrgRole } from "../orgs/roles.js";
import { StorageService } from "../storage/storage.service.js";
import { canUseSlot } from "../ui/registry.js";
import { killedBuildCondition } from "./browser-kill.js";
import type {
  ClientExtensionItem,
  ClientExtensionsResponse,
  ClientFileRef,
} from "./client.schemas.js";
import { CLIENT_DIR, clientContentType, clientRelPath } from "./client-files.js";
import { componentsOf, standaloneClientOf } from "./client-manifest.js";

/** A client build the caller may fetch files of (the row the delivery route serves from). */
export interface FetchableBuild {
  plugin: string;
  build: string;
  /** Every manifest key of the build: the entry, the styles and the assets. */
  keys: ReadonlySet<string>;
  /** The build's entry key, or null (a build of stylesheets only). */
  entry: string | null;
  /** The ids of the build's `component` contributions (whatever their slot's role gate). */
  components: ReadonlySet<string>;
  /** Relative to `deployment/`: `platform/client/<plugin>/<sha256>/`. */
  objectPrefix: string;
}

/** A row of {@link ClientAccess.served}. */
interface RunningBuild {
  plugin: string;
  build: string;
  section: unknown;
  entry: string | null;
  styles: string[];
  assets: string[];
  integrity: Record<string, string>;
  object_prefix: string;
}

/** `/api/v1/client/<plugin>/<build>/<path inside dist/client/>` of a manifest key. */
export const clientFileUrl = (plugin: string, build: string, key: string) =>
  `/api/v1/client/${plugin}/${build}/${clientRelPath(key)}`;

const fileRef = (
  r: Pick<RunningBuild, "plugin" | "build" | "integrity">,
  key: string,
): ClientFileRef => ({
  url: clientFileUrl(r.plugin, r.build, key),
  integrity: r.integrity[key] as string,
});

/** A served client file: its bytes and the headers that depend on it. */
export interface ClientFile {
  contentType: string;
  data: Uint8Array;
  /** The verified build digest when serving its entry file. */
  entryBuild: string | null;
}

/** One segment of a client file path as it must appear in the URL (spec §9.1 key charset). */
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const BUILD_RE = /^[0-9a-f]{64}$/;

const notFound = () => new ApiError("client.not_found", "Client file not found");

/**
 * The content type a client file is served with: the stored type, with the stylesheet's charset
 * spelled out (`text/css; charset=utf-8`; stylesheets are checked to be UTF-8 when stored).
 */
const servedType = (key: string): string =>
  key.endsWith(".css") ? "text/css; charset=utf-8" : clientContentType(key);

/**
 * The client file a delivery URL path names, as `{ plugin, build, key }`, or null. `path` is the
 * raw request path after `/api/v1/client/`, never decoded: every segment must already be made of
 * `[A-Za-z0-9._-]` and not be `.` or `..`, so an encoded separator (`%2F`, `%5C`), an encoded dot
 * (`%2e`), a backslash, an empty segment (`//`, a trailing `/`) or a dot segment names nothing.
 * The key is then `./dist/client/<segments>`: the exact manifest spelling, nothing joined or
 * normalised.
 */
export function parseClientPath(
  path: string,
): { plugin: string; build: string; key: string } | null {
  const [plugin, build, ...file] = path.split("/");
  if (plugin === undefined || !EXTENSION_NAME_RE.test(plugin)) return null;
  if (build === undefined || !BUILD_RE.test(build)) return null;
  if (file.length === 0) return null;
  if (!file.every((s) => SEGMENT_RE.test(s) && s !== "." && s !== "..")) return null;
  return { plugin, build, key: `./${CLIENT_DIR}${file.join("/")}` };
}

const stopped = (kill: ClientExtensionsKillSwitch, plugin: string) =>
  !kill.enabled || kill.disabled.includes(plugin);

/**
 * Whether the web host runs a build of this client API version (spec §4.2: one version before
 * 0.1.0). Imports refuse newer ones; a build the host cannot run is never listed in a shell read.
 */
const supported = (r: { api_version: number }) => r.api_version === CLIENT_API_VERSION;

/**
 * Who may load which client code (client extensions spec §9.2, §9.3, §10.2), decided from PG on
 * every request: no process state, nothing cached, so every replica answers the same and a change
 * (an org switch, an upgrade, the kill switch) applies at once.
 *
 * Client code follows the server code that actually runs. A build is **served** when its package
 * is what a live replica serves for an enabled install (`extension_replica_status.serving_sha256`,
 * heartbeat within `STALE_RECONCILE_PERIODS` reconcile intervals: the row's own package when
 * loaded, the older package still running beside a version pending approval or failed) and the
 * live grant of that package's exact revision serves its client keys (`permissions.client` and
 * every `ui.component:<id>` of its manifest). So during an upgrade awaiting approval, or after the new
 * version's migration / setup / import failed, the old build stays served and listed and the new
 * one is not, until a replica serves it; with no live replica nothing is (fails closed). An org
 * upload awaiting the super admin has no install, so nothing of it is served. The kill switch
 * (`clientExtensions`) then stops all builds or those of the listed plugins.
 *
 * A build whose revision lost browser full access (the browser kill switch, plan task 1.5b,
 * `browser-kill.ts`) is not served either. The condition is part of the query every read already runs,
 * so a reload right after the kill, a reconnect's set read or a navigation never loads the revoked
 * code, with no extra round trip.
 */
@Injectable()
export class ClientAccess {
  constructor(
    @Inject(PluginIcons) private readonly icons: Pick<PluginIcons, "named">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  private async attachIcons(items: ClientExtensionItem[], scope: PluginIconScope) {
    const byPlugin = await this.icons.named(new Map(items.map((i) => [i.plugin, i.build])), scope);
    for (const item of items) {
      const icons = byPlugin.get(item.plugin);
      if (icons && Object.keys(icons).length) item.icons = icons;
    }
  }

  /**
   * The client file a delivery request names (`path`: the raw path after `/api/v1/client/`, see
   * {@link parseClientPath}) when the account may fetch it ({@link fetchable}) and the build lists
   * it by that exact key; else 404 `client.not_found` (one answer for every reason, and never the
   * requested path in the message). The bytes come from object storage under the build's prefix;
   * the integrity a browser checks them against came from the `extension_client_builds` row.
   */
  async file(accountId: string, superAdmin: boolean, path: string): Promise<ClientFile> {
    const ref = parseClientPath(path);
    if (ref === null) throw notFound();
    const build = await this.fetchable(accountId, superAdmin, ref.plugin, ref.build);
    if (build === null || !build.keys.has(ref.key)) throw notFound();
    this.storage.assertAvailable();
    const got = await this.storage.deployment().get(build.objectPrefix + clientRelPath(ref.key));
    if (!got) throw notFound();
    return {
      contentType: servedType(ref.key),
      data: new Uint8Array(await new Response(got.body).arrayBuffer()),
      entryBuild: ref.key === build.entry ? build.build : null,
    };
  }

  /**
   * Records that `accountId` loaded `build`'s entry, once: the first load is kept (browser kill
   * containment design §5.1, issue #1537). A kill's exposure report can identify recorded entry
   * deliveries from these rows. Files are cached immutable, so the delivery route calls this
   * about once per account and build. A failed write is logged and never fails the delivery.
   */
  async recordEntryLoad(accountId: string, build: string): Promise<void> {
    try {
      // org-filter: deployment-wide entry delivery record keyed by account and build.
      await asPlatform("Record an authorized client entry delivery", () =>
        this.db.db
          .insertInto("client_build_loads")
          .values({ account_id: accountId, build })
          .onConflict((oc) => oc.columns(["account_id", "build"]).doNothing())
          .execute(),
      );
    } catch (err) {
      this.log.warn("cannot record a client build load", { build, err });
    }
  }

  /**
   * The served client builds (see the class header) as a query to narrow: one row per (extension,
   * served build); during a rollout two replicas may serve two builds of one extension.
   */
  private served(db: KernelSchemaDb) {
    const staleSeconds =
      STALE_RECONCILE_PERIODS * this.config.get().extensionHost.reconcileIntervalSeconds;
    const query = db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_client_builds as b", "b.plugin", "i.name")
      .innerJoin("extension_packages as p", "p.sha256", "b.package_sha256")
      .where("i.desired_state", "=", "enabled")
      .where((eb) => approvedClientBuild(eb, "i.name", "b.package_sha256"))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("extension_replica_status as r")
            .select(sql`1`.as("one"))
            .whereRef("r.plugin", "=", "i.name")
            .whereRef("r.serving_sha256", "=", "b.package_sha256")
            .where(
              "r.heartbeat_at",
              ">",
              sql<Date>`now() - make_interval(secs => ${staleSeconds})`,
            ),
        ),
      )
      .select([
        "i.name as plugin",
        "b.package_sha256 as build",
        "p.section as section",
        "b.entry as entry",
        "b.styles as styles",
        "b.assets as assets",
        "b.integrity as integrity",
        "b.object_prefix as object_prefix",
        "b.api_version as api_version",
      ]);
    // the browser kill switch: a revision that lost browser full access is not served
    return query.where(sql<boolean>`not ${killedBuildCondition("p")}`);
  }

  /**
   * One served build per extension, for the shell reads: the install's current package when a
   * replica serves it, else the newest build a replica still serves (the old one while the new
   * version waits for approval or failed).
   */
  private listed(db: KernelSchemaDb) {
    return this.served(db)
      .distinctOn("i.name")
      .orderBy("i.name")
      .orderBy(sql`(b.package_sha256 = i.sha256) desc`)
      .orderBy("b.created_at", "desc");
  }

  /** The exact applied catalog build of a standalone client. Styles need no extension heartbeat. */
  private standalone(db: KernelSchemaDb) {
    return db
      .selectFrom("catalog_items as item")
      .innerJoin("catalog_item_versions as version", (join) =>
        join
          .onRef("version.item_id", "=", "item.id")
          .on(
            "version.version",
            "=",
            sql<string>`coalesce(item.platform_synced_version, item.latest_version)`,
          ),
      )
      .where("item.deleted_at", "is", null)
      .where("item.disabled", "=", false)
      .where("version.applied_at", "is not", null)
      .where("version.extension_sha256", "is", null)
      .where("version.content_digest", "is not", null)
      .where("version.object_prefix", "is not", null)
      .where(sql<boolean>`version.manifest ? 'client'`)
      .select([
        "item.name as plugin",
        "version.content_digest as build",
        "version.manifest",
        "version.object_prefix",
      ]);
  }

  private async fetchStandalone(
    accountId: string,
    plugin: string,
    build: string,
  ): Promise<FetchableBuild | null> {
    const db = this.db.db;
    const query = this.standalone(db)
      .where("item.name", "=", plugin)
      .where("version.content_digest", "=", build)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("memberships as m")
            .select(sql`1`.as("one"))
            .where("m.account_id", "=", accountId)
            .where(({ or, eb, ref }) =>
              or([
                eb("item.owner_org_id", "is", null),
                eb("item.owner_org_id", "=", ref("m.org_id")),
              ]),
            )
            .where((eb) => orgUsable(db, eb.ref("m.org_id"), eb.ref("item.id"))),
        ),
      );
    // org-filter: deployment-wide style delivery uses the authenticated account's memberships.
    const lookup = asPlatform(
      "Check standalone client assets across the account's organizations",
      () => query.executeTakeFirst(),
    );
    const [row, kill] = await Promise.all([lookup, readClientExtensions(db, this.log)]);
    const section = standaloneClientOf(row?.manifest);
    if (
      row?.object_prefix == null ||
      section === undefined ||
      section.apiVersion !== CLIENT_API_VERSION ||
      stopped(kill, plugin)
    )
      return null;
    return {
      plugin,
      build,
      entry: null,
      components: new Set(),
      keys: new Set([...(section.styles ?? []), ...(section.assets ?? [])]),
      objectPrefix: row.object_prefix + CLIENT_DIR,
    };
  }

  /**
   * The build `build` of `plugin` when the account may fetch its files, else null. An extension
   * build uses the serving query and a standalone build falls back to catalog access. An extension must be served (class header), not stopped by the kill switch, and the account a
   * member (any role) of a live org where the extension is enabled, or a super admin when the
   * build's manifest has a `platform.page` component (the admin console loads only those). A
   * build of a client API version the kernel does not support is never fetchable, as it is never
   * listed in a shell read.
   */
  async fetchable(
    accountId: string,
    superAdmin: boolean,
    plugin: string,
    build: string,
  ): Promise<FetchableBuild | null> {
    const db = this.db.db;
    const query = this.served(db)
      .where("i.name", "=", plugin)
      .where("b.package_sha256", "=", build)
      .select((eb) => [
        eb
          .selectFrom("deployment_settings")
          .select("value")
          .where("key", "=", CLIENT_EXTENSIONS_SETTING)
          .as("kill"),
        eb
          .exists(
            eb
              .selectFrom("memberships as m")
              .innerJoin("orgs as o", "o.id", "m.org_id")
              .select(sql`1`.as("one"))
              .where("m.account_id", "=", accountId)
              .where("o.deleted_at", "is", null)
              .where((w) =>
                w.exists(enabledExtensionsQuery(db, w.ref("m.org_id"), w.ref("i.name"))),
              ),
          )
          .as("member"),
      ]);
    // org-filter: deployment-wide bundle access uses the authenticated account's memberships.
    const row = await asPlatform("Check bundle access across the account's organizations", () =>
      query.executeTakeFirst(),
    );
    if (row === undefined) return this.fetchStandalone(accountId, plugin, build);
    const kill = parseClientExtensions(row.kill ?? undefined, this.log);
    if (stopped(kill, plugin) || !supported(row)) return null;
    const components = componentsOf(row.section);
    const allowed =
      row.member === true || (superAdmin && components.some((c) => c.slot.id === "platform.page"));
    if (!allowed) return null;
    return {
      plugin: row.plugin,
      build: row.build,
      keys: new Set([...(row.entry !== null ? [row.entry] : []), ...row.styles, ...row.assets]),
      entry: row.entry,
      components: new Set(components.map((c) => c.id)),
      objectPrefix: row.object_prefix,
    };
  }

  /**
   * Whether the client build `build` of `plugin` was killed (the browser kill switch, plan task
   * 1.5b): its revision lost browser full access ({@link killedBuildCondition}), or the plugin has
   * no package `build` (a build no host could run).
   * The kernel bridge asks it only for a page whose build is not the serving instance's (an
   * upgrade in progress), so the common call reads no table.
   */
  async buildKilled(plugin: string, build: string): Promise<boolean> {
    const row = await this.db.db
      .selectFrom("extension_packages as p")
      .select(killedBuildCondition("p").as("killed"))
      .where("p.name", "=", plugin)
      .where("p.sha256", "=", build)
      .executeTakeFirst();
    return row === undefined || row.killed === true;
  }

  /**
   * The killed client builds of the installed extensions `plugins` selects (the browser kill
   * switch, plan task 1.5b): the shell reads' `killed`.
   */
  private async killedBuilds(
    plugins: (
      q: ReturnType<ClientAccess["killedQuery"]>,
    ) => ReturnType<ClientAccess["killedQuery"]>,
  ): Promise<string[]> {
    const rows = await plugins(this.killedQuery()).execute();
    return rows.map((r) => r.build).sort();
  }

  private killedQuery() {
    return this.db.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_client_builds as b", "b.plugin", "i.name")
      .innerJoin("extension_packages as p", "p.sha256", "b.package_sha256")
      .where(killedBuildCondition("p"))
      .select("b.package_sha256 as build");
  }

  /**
   * The org's shell read: every extension enabled in the org (`enabled.ts`) with a served client
   * build ({@link listed}: one per extension), in name order, minus the stopped ones; `components`
   * are those whose slot the role may use (`canUseSlot`: its `minRole`, never `platform.page`). An
   * extension with no component left is still listed (its stylesheets and entry still load).
   * `signInId` gives each item the viewer's sign-in id for that plugin (`ClientSignIn`).
   */
  async orgSet(
    orgId: string,
    role: OrgRole,
    signInId: (plugin: string) => string,
  ): Promise<ClientExtensionsResponse> {
    const db = this.db.db;
    const [kill, rows, killed, standalone] = await Promise.all([
      readClientExtensions(db, this.log),
      this.listed(db).where("i.name", "in", enabledExtensionsQuery(db, orgId)).execute(),
      this.killedBuilds((q) => q.where("i.name", "in", enabledExtensionsQuery(db, orgId))),
      this.standalone(db)
        .where(({ or, eb }) =>
          or([eb("item.owner_org_id", "is", null), eb("item.owner_org_id", "=", orgId)]),
        )
        .where((eb) => orgUsable(db, orgId, eb.ref("item.id")))
        .execute(),
    ]);
    if (!kill.enabled) {
      return { enabled: false, apiVersion: CLIENT_API_VERSION, items: [], killed };
    }
    const items = rows
      .filter((r) => !stopped(kill, r.plugin) && supported(r))
      .map(
        (r): ClientExtensionItem => ({
          plugin: r.plugin,
          build: r.build,
          entry: r.entry === null ? null : fileRef(r, r.entry),
          styles: r.styles.map((k) => fileRef(r, k)),
          components: componentsOf(r.section)
            .filter((c) => canUseSlot(c.slot, role))
            .map((c) => ({ id: c.id, slot: c.slot.id })),
          signInId: signInId(r.plugin),
        }),
      );
    if (can(role, "catalog.read")) await this.attachIcons(items, orgIconScope({ orgId, role }));
    const byPlugin = new Map(items.map((item) => [item.plugin, item]));
    for (const row of standalone) {
      const section = standaloneClientOf(row.manifest);
      if (
        row.build === null ||
        section === undefined ||
        section.apiVersion !== CLIENT_API_VERSION ||
        stopped(kill, row.plugin)
      )
        continue;
      const build = { plugin: row.plugin, build: row.build, integrity: section.integrity };
      // A standalone theme replaces the same-named executable build when the theme changes form.
      byPlugin.set(row.plugin, {
        plugin: row.plugin,
        build: row.build,
        entry: null,
        styles: (section.styles ?? []).map((key) => fileRef(build, key)),
        components: [],
        signInId: signInId(row.plugin),
      });
    }
    return {
      enabled: true,
      apiVersion: CLIENT_API_VERSION,
      items: [...byPlugin.values()].sort((a, b) => a.plugin.localeCompare(b.plugin)),
      killed,
    };
  }

  /**
   * The admin console's set (spec §9.6): the extensions with a served build (whatever their org
   * enablement) with at least one `platform.page` component and an entry, only those components
   * and no stylesheets (the admin console runs no org client code); with `plugin`, at most that one.
   */
  async platformSet(
    signInId: (plugin: string) => string,
    plugin?: string,
  ): Promise<ClientExtensionsResponse> {
    const db = this.db.db;
    let q = this.listed(db);
    if (plugin !== undefined) q = q.where("i.name", "=", plugin);
    const [kill, rows, killed] = await Promise.all([
      readClientExtensions(db, this.log),
      q.execute(),
      this.killedBuilds((k) => (plugin === undefined ? k : k.where("i.name", "=", plugin))),
    ]);
    if (!kill.enabled) {
      return { enabled: false, apiVersion: CLIENT_API_VERSION, items: [], killed };
    }
    const items = rows.flatMap((r): ClientExtensionItem[] => {
      if (stopped(kill, r.plugin) || !supported(r) || r.entry === null) return [];
      const components = componentsOf(r.section)
        .filter((c) => c.slot.id === "platform.page")
        .map((c) => ({ id: c.id, slot: c.slot.id }));
      if (components.length === 0) return [];
      return [
        {
          plugin: r.plugin,
          build: r.build,
          entry: fileRef(r, r.entry),
          styles: [],
          components,
          signInId: signInId(r.plugin),
        },
      ];
    });
    await this.attachIcons(items, { kind: "admin" });
    return { enabled: true, apiVersion: CLIENT_API_VERSION, items, killed };
  }
}
