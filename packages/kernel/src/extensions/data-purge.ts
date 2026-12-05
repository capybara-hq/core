import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { ExtensionAdminOps } from "./admin-ops.js";
import { ExtensionDbLogins } from "./db-logins.js";
import type { AdminExtensionView } from "./permission-view.js";
import { ExtensionRegistry } from "./registry.js";

/**
 * What stands in the way of "uninstall and delete data" (`extension.purge_blocked` details): the
 * extension is declared in the startup config, required by the deployment, or still offered by a
 * live catalog item of any owner (`catalog`, one entry per item). The action never deletes a
 * catalog item itself (ruling R30): the super admin deletes each plugin through its own delete
 * flow, with that flow's own confirmation, and the action is available once none is left.
 */
export type ExtensionDeleteDataBlocker =
  | { reason: "declared" }
  | { reason: "required" }
  | {
      reason: "catalog";
      itemId: string;
      /** The plugin's name and display name (null without one). */
      name: string;
      displayName: { zh: string; en: string } | null;
      /** Who owns the item: the platform, or an org (its name, null once deleted). */
      owner: { kind: "platform" } | { kind: "org"; orgId: string; name: string | null };
      /** A built-in plugin: it cannot be deleted, so neither can this extension's data. */
      builtin: boolean;
    };

/** What the confirmation shows before anything is sent (`GET …/delete-data`). */
export interface DeleteDataPreflight {
  /** Empty: the action can run. */
  blockers: ExtensionDeleteDataBlocker[];
  /** Still installed: the action also turns it off (when on) and uninstalls it. */
  installed: boolean;
  /** Turned on on the platform: the action disables it first (replicas drain, dependents unload). */
  enabled: boolean;
}

/**
 * An uninstalled extension whose data the deployment still keeps (split database mode): its
 * login row outlives the install until the super admin deletes the data. The admin pages show it
 * with the login state, the retry and "delete data".
 */
export interface DataKeptExtension {
  name: string;
  dbLogin: NonNullable<AdminExtensionView["dbLogin"]>;
}

type OfferingRow = {
  id: string;
  name: string;
  display_name: { zh: string; en: string } | null;
  builtin: boolean;
  owner_org_id: string | null;
  owner_name: string | null;
};

/**
 * The live catalog items of any owner that offer the extension: linked to it (its install's item,
 * its `extension_catalog_sources`) or carrying its package in a version. The same set
 * `purgeBlockers` counts, so a purge the preflight allows is never refused for the catalog.
 */
async function offeringItems(
  db: KernelSchemaDb,
  name: string,
): Promise<Extract<ExtensionDeleteDataBlocker, { reason: "catalog" }>[]> {
  // org-filter: deployment-wide: the catalog items of any owner that ship this extension
  const r = await asPlatform("Find the catalog items that still offer an extension", () =>
    sql<OfferingRow>`
      select i.id, i.name, i.display_name, i.builtin, i.owner_org_id, o.name as owner_name
      from capybara.catalog_items i
      left join capybara.orgs o on o.id = i.owner_org_id
      where i.deleted_at is null and (
        i.id in (
          select s.item_id from capybara.extension_catalog_sources s where s.plugin = ${name}
          union
          select x.catalog_item_id from capybara.extension_installs x
          where x.name = ${name} and x.catalog_item_id is not null
        )
        or exists (
          select from capybara.catalog_item_versions v
          join capybara.extension_packages p on p.sha256 = v.extension_sha256
          where v.item_id = i.id and p.name = ${name}
        )
      )
      order by i.id
    `.execute(db),
  );
  return r.rows.map((i) => ({
    reason: "catalog" as const,
    itemId: i.id,
    name: i.name,
    displayName: i.display_name,
    owner:
      i.owner_org_id === null
        ? { kind: "platform" as const }
        : { kind: "org" as const, orgId: i.owner_org_id, name: i.owner_name },
    builtin: i.builtin,
  }));
}

/**
 * The super admin's confirmed "uninstall and delete data" (provisioning spec, "Purge needs a
 * separate durable confirmation"), composed from the existing services so nothing is decided
 * twice. Everything that refuses ({@link ExtensionDeleteDataBlocker}) is checked before the first
 * write; catalog items are never deleted here (ruling R30). Then:
 *
 * 1. turn the extension off on the platform (`ExtensionAdminOps.disable`), when it is on; this
 *    commits on its own and leaves the extension installed and off, with its own page;
 * 2. in one transaction: uninstall it (`ExtensionAdminOps.uninstall`) and write the confirmation
 *    (`ExtensionDbLogins.requestPurge`: its audit event, the `extension_data_purges` row bound to
 *    the new generation, `desired = purged`, the owed reconcile). The uninstall never commits
 *    without the confirmation, so the extension never vanishes from the pages half done.
 *
 * A failure after step 1 says so (`extension.purge_incomplete`) and running the action again
 * resumes. Each service re-checks the super admin under its lock and audits its own step.
 */
@Injectable()
export class ExtensionDataPurge {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(ExtensionDbLogins) private readonly dbLogins: ExtensionDbLogins,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * What the confirmation needs to know, read only: the blockers, whether it is installed and on.
   * 409 `extension.db_login_unavailable` in single database mode; 404 `extension.not_found` for a
   * name with no install, no login row and no declaration.
   */
  async preflight(name: string): Promise<DeleteDataPreflight> {
    if (!this.dbLogins.split) {
      throw new ApiError(
        "extension.db_login_unavailable",
        "Extension data is deleted this way only in split database mode (db.mode: split)",
      );
    }
    if (!EXTENSION_NAME_RE.test(name)) throw notFound(name);
    const install = await this.db
      .selectFrom("extension_installs")
      .select(["desired_state", "required"])
      .where("name", "=", name)
      .executeTakeFirst();
    const login = await this.db
      .selectFrom("extension_db_logins")
      .select("name")
      .where("name", "=", name)
      .executeTakeFirst();
    const declared = this.registry.declared().get(name) === "config";
    if (!install && !login && !declared) throw notFound(name);
    return {
      blockers: [
        ...(declared ? [{ reason: "declared" as const }] : []),
        ...(install?.required === true ? [{ reason: "required" as const }] : []),
        ...(await offeringItems(this.db, name)),
      ],
      installed: install !== undefined,
      enabled: install?.desired_state === "enabled",
    };
  }

  /**
   * Runs "uninstall and delete data" for `actor` (a super admin, in a human session: the route is
   * session-only), who typed `confirmName`. Returns the generation the confirmation is bound to.
   * Before any write: a name that differs -> 400 `validation_failed`; the {@link preflight}
   * errors; any blocker -> 409 `extension.purge_blocked` (details: the blockers). After the
   * disable: a failure -> 409 `extension.purge_incomplete` (details `[{ done: ["disabled"],
   * cause }]`); running it again resumes.
   */
  async uninstallAndDeleteData(
    name: string,
    actor: string,
    confirmName: string,
  ): Promise<{ generation: number }> {
    if (confirmName !== name) {
      throw new ApiError(
        "validation_failed",
        `Type the extension's name (${name}) to confirm deleting its data`,
      );
    }
    const pre = await this.preflight(name);
    if (pre.blockers.length > 0) throw blocked(name, pre.blockers);
    if (!pre.enabled) return this.finish(name, actor, pre.installed);
    await this.ops.disable(name, actor);
    try {
      return await this.finish(name, actor, pre.installed);
    } catch (err) {
      // a plugin appeared after the preflight: still the refusal, saying the disable stands
      if (err instanceof ApiError && err.code === "extension.purge_blocked") {
        throw new ApiError(
          "extension.purge_blocked",
          `${err.message}. Extension ${name} was turned off; delete that plugin first, then run "uninstall and delete data" again`,
          err.details,
        );
      }
      const cause = err instanceof ApiError ? err.code : "internal";
      throw new ApiError(
        "extension.purge_incomplete",
        `Extension ${name} was turned off, but its uninstall and data deletion did not finish (${
          err instanceof Error ? err.message : String(err)
        }); run "uninstall and delete data" again to resume`,
        [{ done: ["disabled"], cause }],
      );
    }
  }

  /**
   * The uninstall and the confirmation commit together. The catalog is read again inside the
   * transaction: a plugin imported after the preflight refuses with `extension.purge_blocked`
   * (its `catalog` entries) and nothing of this step commits.
   */
  @Transactional()
  private async finish(
    name: string,
    actor: string,
    installed: boolean,
  ): Promise<{ generation: number }> {
    const appeared = await offeringItems(this.db, name);
    if (appeared.length > 0) throw blocked(name, appeared);
    if (installed) await this.ops.uninstall(name, actor);
    return this.dbLogins.requestPurge(name, actor);
  }

  /**
   * The uninstalled extensions whose data is kept: login rows without an install record or a
   * startup-config declaration (split mode; empty in single mode), by name. With `name`, only
   * that one.
   */
  async dataKept(name?: string): Promise<DataKeptExtension[]> {
    if (!this.dbLogins.split) return [];
    const declared = this.registry.declared();
    let q = this.db
      .selectFrom("extension_db_logins as l")
      .select([
        "l.name",
        "l.desired",
        "l.state",
        "l.error_code",
        "l.generation",
        "l.provisioned_at",
      ])
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("extension_installs as x")
              .select("x.name")
              .whereRef("x.name", "=", "l.name"),
          ),
        ),
      );
    if (name !== undefined) q = q.where("l.name", "=", name);
    const rows = await q.orderBy("l.name").execute();
    return rows
      .filter((r) => declared.get(r.name) !== "config")
      .map((r) => ({
        name: r.name,
        dbLogin: {
          desired: r.desired,
          state: r.state,
          errorCode: r.error_code,
          generation: r.generation,
          provisionedAt: r.provisioned_at?.toISOString() ?? null,
        },
      }));
  }
}

/** The refusal of "uninstall and delete data", its details the blockers. */
const blocked = (name: string, blockers: readonly ExtensionDeleteDataBlocker[]) =>
  new ApiError(
    "extension.purge_blocked",
    `Extension ${name} cannot have its data deleted: ${blockers
      .map((b) => (b.reason === "catalog" ? `catalog plugin ${b.name}` : b.reason))
      .join(", ")}`,
    [...blockers],
  );

const notFound = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not known to this deployment`);
