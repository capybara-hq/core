import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { CatalogService } from "../catalog/catalog.service.js";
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
 * Why "uninstall and delete data" refuses before changing anything (`extension.purge_blocked`
 * details `[{ reason, itemId? }]`): declared in the startup config, a required bootstrap plugin,
 * or shipped by a built-in plugin (bootstrap imports it again at every start).
 */
export type ExtensionDeleteDataBlocker = "declared" | "required" | "builtin";

/**
 * An uninstalled extension whose data the deployment still keeps (split database mode): its
 * login row outlives the install until the super admin deletes the data. The admin pages show it
 * with the login state, the retry and "delete data".
 */
export interface DataKeptExtension {
  name: string;
  dbLogin: NonNullable<AdminExtensionView["dbLogin"]>;
  /** Live catalog items that still ship it: deleting the data deletes them too. */
  pluginItemIds: string[];
}

/** The live catalog items that offer the extension (the purge refuses while any is left). */
async function offeringItems(
  db: KernelSchemaDb,
  name: string,
): Promise<{ id: string; builtin: boolean }[]> {
  // org-filter: deployment-wide: the catalog items of any owner that ship this extension
  const r = await asPlatform("Find the catalog items an extension data purge removes", () =>
    sql<{ id: string; builtin: boolean }>`
      select i.id, i.builtin from capybara.catalog_items i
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
  return r.rows;
}

/**
 * The super admin's confirmed "uninstall and delete data" (provisioning spec, "Purge needs a
 * separate durable confirmation"), composed from the existing services so nothing is decided
 * twice. Everything that would refuse for good is checked before the first write. Then each step
 * commits on its own and leaves a state the admin pages show and the same action resumes:
 *
 * 1. turn the extension off on the platform (`ExtensionAdminOps.disable`), when it is on;
 * 2. delete each live catalog item that ships it (`CatalogService.remove`, which refuses while
 *    the extension is on); the extension stays installed and keeps its own page;
 * 3. in one transaction: uninstall it (`ExtensionAdminOps.uninstall`) and write the confirmation
 *    (`ExtensionDbLogins.requestPurge`: its audit event, the `extension_data_purges` row bound to
 *    the new generation, `desired = purged`, the owed reconcile). The uninstall never commits
 *    without the confirmation, so the extension never vanishes from the pages half done.
 *
 * Each service re-checks the super admin under its lock and audits its own step.
 */
@Injectable()
export class ExtensionDataPurge {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(ExtensionDbLogins) private readonly dbLogins: ExtensionDbLogins,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Runs "uninstall and delete data" for `actor` (a super admin, in a human session: the route is
   * session-only). Returns the generation the confirmation is bound to. Errors before any write:
   * 409 `extension.db_login_unavailable` (single database mode), 404 `extension.not_found` (no
   * install and no login row), 409 `extension.purge_blocked` (details `[{ reason, itemId? }]`).
   */
  async uninstallAndDeleteData(name: string, actor: string): Promise<{ generation: number }> {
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
    const items = await offeringItems(this.db, name);
    const blockers: { reason: ExtensionDeleteDataBlocker; itemId?: string }[] = [
      ...(declared ? [{ reason: "declared" as const }] : []),
      ...(install?.required === true ? [{ reason: "required" as const }] : []),
      ...items.filter((i) => i.builtin).map((i) => ({ reason: "builtin" as const, itemId: i.id })),
    ];
    if (blockers.length > 0) {
      throw new ApiError(
        "extension.purge_blocked",
        `Extension ${name} cannot have its data deleted: ${blockers.map((b) => b.reason).join(", ")}`,
        blockers,
      );
    }
    if (install?.desired_state === "enabled") await this.ops.disable(name, actor);
    for (const item of items) await this.catalog.remove(actor, item.id);
    return this.finish(name, actor, install !== undefined);
  }

  /** Step 3: the uninstall and the confirmation commit together. */
  @Transactional()
  private async finish(
    name: string,
    actor: string,
    installed: boolean,
  ): Promise<{ generation: number }> {
    if (installed) await this.ops.uninstall(name, actor);
    return this.dbLogins.requestPurge(name, actor);
  }

  /**
   * The uninstalled extensions whose data is kept: login rows without an install record or a
   * startup-config declaration (split mode; empty in single mode), by name.
   */
  async dataKept(): Promise<DataKeptExtension[]> {
    if (!this.dbLogins.split) return [];
    const declared = this.registry.declared();
    const rows = await this.db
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
      )
      .orderBy("l.name")
      .execute();
    const out: DataKeptExtension[] = [];
    for (const r of rows) {
      if (declared.get(r.name) === "config") continue;
      out.push({
        name: r.name,
        dbLogin: {
          desired: r.desired,
          state: r.state,
          errorCode: r.error_code,
          generation: r.generation,
          provisionedAt: r.provisioned_at?.toISOString() ?? null,
        },
        pluginItemIds: (await offeringItems(this.db, r.name)).map((i) => i.id),
      });
    }
    return out;
  }
}

const notFound = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not known to this deployment`);
