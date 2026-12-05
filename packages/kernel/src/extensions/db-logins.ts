import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import {
  generateExtensionDbPassword,
  type Keyring,
  sealExtensionDbPassword,
} from "../ctx/secrets.js";
import { databaseOf } from "../db/extension-db.js";
import { extensionLoginName } from "../db/extension-login-name.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KEYRING } from "../infra/tokens.js";
import { oweExtensionDbReconcile } from "./db-login-jobs.js";
import { ExtensionRegistry } from "./registry.js";
import type { ExtensionSource } from "./sources.js";

/** The audit action of the super admin's confirmed "uninstall and delete data". */
export const EXTENSION_DATA_PURGE_AUDIT = "extension.data_purge_confirmed";

/** What a desired-state writer may ask for; `purged` has its own confirmed path. */
export type ExtensionDbLoginDesire = "active" | "disabled";

/** Why "uninstall and delete data" cannot be confirmed yet (`extension.purge_blocked` details). */
export type ExtensionPurgeBlocker = "installed" | "catalog" | "declared";

/**
 * Why the extension's data cannot be purged: still installed, still offered by a live catalog
 * item, or declared in the startup config. Empty when nothing stands in the way. The request and
 * the reconcile both check it; the reconcile treats any blocker as `purge_unconfirmed`.
 */
export async function purgeBlockers(
  db: KernelSchemaDb,
  declared: ReadonlyMap<string, ExtensionSource>,
  name: string,
): Promise<ExtensionPurgeBlocker[]> {
  const blockers: ExtensionPurgeBlocker[] = [];
  if (declared.get(name) === "config") blockers.push("declared");
  const installed = await db
    .selectFrom("extension_installs")
    .select("name")
    .where("name", "=", name)
    .executeTakeFirst();
  if (installed) blockers.push("installed");
  const catalog = await asPlatform("Find live catalog items offering an extension", () =>
    sql<{ found: boolean }>`
      select exists (
        select from capybara.extension_catalog_sources s where s.plugin = ${name}
      ) or exists (
        select from capybara.catalog_items i
        join capybara.catalog_item_versions v on v.item_id = i.id
        join capybara.extension_packages p on p.sha256 = v.extension_sha256
        where i.deleted_at is null and p.name = ${name}
      ) as found
    `.execute(db),
  );
  if (catalog.rows[0]?.found) blockers.push("catalog");
  return blockers;
}

/**
 * The desired state of each extension's login in split mode (`extension_db_logins`, provisioning
 * spec "Desired state and reconcile"). Every writer changes `desired` (or retries) in the caller's
 * transaction, bumps `generation` and owes the reconcile `extension-db-reconcile-<name>-<generation>`
 * through the outbox in that same transaction, so a job never exists without the row (intent
 * first). The reconcile itself runs only under `WorkerModule` ({@link ExtensionDbLoginReconciler}).
 * In single mode every writer is a no-op: no rows, no jobs.
 */
@Injectable()
export class ExtensionDbLogins {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KEYRING) private readonly keyring: Keyring,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Split database mode: the only mode with login rows. */
  get split(): boolean {
    return this.config.get().db.mode === "split";
  }

  private login(name: string): string {
    return extensionLoginName(databaseOf(this.config.get().db.url), name);
  }

  /**
   * Sets `desired` in the caller's transaction: `active` when the extension gains a grant (an
   * approval, a bootstrap approve) or the deployment enables it again; `disabled` on an uninstall
   * that keeps data and on a deployment-wide disable. A change bumps `generation` and owes the
   * reconcile, and the row reads `pending` until the reconcile finishes (the start gate never
   * passes a login whose desired state moved on). Leaving `purged` deletes the purge confirmation
   * in the same transaction, so a stale confirmation never applies to a later purge. Re-enabling a
   * disabled login rotates its password (spec "Rotation"): a new pending revision is sealed in the
   * same transaction, and the reconcile applies and promotes it; so does cancelling a purge
   * (`purged` → `active`), which had already disabled the login. The same desired state again
   * changes nothing.
   */
  @Transactional({ propagation: "mandatory" })
  async desire(name: string, desired: ExtensionDbLoginDesire): Promise<void> {
    if (!this.split || !EXTENSION_NAME_RE.test(name)) return;
    const row = await this.lockRow(name);
    let generation: number;
    if (!row) {
      const inserted = await this.db
        .insertInto("extension_db_logins")
        .values({ name, desired })
        .onConflict((oc) => oc.column("name").doNothing())
        .returning("generation")
        .executeTakeFirst();
      if (!inserted) return this.desire(name, desired);
      generation = inserted.generation;
    } else {
      if (row.desired === desired) return;
      // the login of a disabled or cancelled purge is NOLOGIN: re-enabling it rotates
      const rotate =
        (row.desired === "disabled" || row.desired === "purged") &&
        desired === "active" &&
        row.password_sealed !== null &&
        row.pending_revision === null;
      generation = await this.bump(name, {
        desired,
        state: "pending",
        ...(rotate && this.sealPending(name, row.password_revision + 1)),
      });
      if (row.desired === "purged") {
        await this.db.deleteFrom("extension_data_purges").where("name", "=", name).execute();
      }
    }
    await oweExtensionDbReconcile(this.outbox, name, generation);
  }

  /**
   * An extension gained a grant (an approval, a bootstrap approve): its login is desired active
   * only while its install is enabled, read under the install's row lock (a disable or an
   * uninstall that committed meanwhile keeps it off; an enable asks for the login itself). A name
   * without an install record gets a login only when the caller says it is a config-declared
   * extension (`declared`): an uninstalled extension or a bootstrap pin that is not installed
   * gets none.
   */
  @Transactional({ propagation: "mandatory" })
  async desireOnGrant(name: string, opts: { declared?: boolean } = {}): Promise<void> {
    if (!this.split) return;
    const install = await this.db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
    if (install === undefined ? opts.declared !== true : install.desired_state !== "enabled") {
      return;
    }
    await this.desire(name, "active");
  }

  /**
   * The super admin's manual retry: bumps `generation` only (the confirmation of a pending purge
   * moves with it) and owes a reconcile with the new, never reused job id. Audited
   * `extension.db_login.retry_requested`. `actor` null: the kernel or the CLI (not checked).
   * `auditDetail` is merged into the audit detail (a retry made through the Platform tool).
   */
  @Transactional()
  async retry(
    name: string,
    actor: string | null,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<{ generation: number }> {
    if (actor !== null) await this.adminLock.lockAndAuthorize(actor);
    this.assertSplit();
    const row = await this.lockRow(name);
    if (!row) {
      throw new ApiError(
        "extension.db_login_not_found",
        `Extension ${name} has no database login to retry`,
      );
    }
    const generation = await this.bump(name, {});
    await this.db
      .updateTable("extension_data_purges")
      .set({ generation })
      .where("name", "=", name)
      .execute();
    await audit(this.db, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      action: "extension.db_login.retry_requested",
      target: name,
      detail: { ...auditDetail, name, login: this.login(name), generation },
    });
    await oweExtensionDbReconcile(this.outbox, name, generation);
    return { generation };
  }

  /**
   * The super admin's confirmed "uninstall and delete data": the extension must already be gone
   * from the installs, the catalog and the startup config (`extension.purge_blocked`, details
   * `[{ reason }]`). Writes its own audit event, `extension.data_purge_confirmed`, the
   * `extension_data_purges` row bound to the new generation and naming that event, sets
   * `desired = purged` and owes the reconcile, all in one transaction. The reconcile drops data
   * only with this confirmation.
   */
  @Transactional()
  async requestPurge(
    name: string,
    actor: string,
    actorTokenId?: string,
  ): Promise<{ generation: number }> {
    await this.adminLock.lockAndAuthorize(actor);
    this.assertSplit();
    if (!EXTENSION_NAME_RE.test(name)) {
      throw new ApiError("extension.db_login_not_found", `Invalid extension name: ${name}`);
    }
    const blockers = await purgeBlockers(this.db, this.registry.declared(), name);
    if (blockers.length > 0) {
      throw new ApiError(
        "extension.purge_blocked",
        `Extension ${name} cannot have its data deleted yet: ${blockers.join(", ")}`,
        blockers.map((reason) => ({ reason })),
      );
    }
    const row = await this.lockRow(name);
    let generation: number;
    if (!row) {
      const inserted = await this.db
        .insertInto("extension_db_logins")
        .values({ name, desired: "purged" })
        .returning("generation")
        .executeTakeFirstOrThrow();
      generation = inserted.generation;
    } else {
      generation = await this.bump(name, { desired: "purged", state: "pending" });
    }
    // org-filter: deployment-wide: the confirmation's audit event has no org.
    const event = await asPlatform("Record the confirmation of an extension data purge", () =>
      this.db
        .insertInto("audit_events")
        .values({
          actor_account_id: actor,
          actor_token_id: actorTokenId ?? null,
          org_id: null,
          action: EXTENSION_DATA_PURGE_AUDIT,
          target: name,
          detail: JSON.stringify({ name, login: this.login(name), generation }),
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
    );
    await this.db
      .insertInto("extension_data_purges")
      .values({
        name,
        generation,
        confirmed_generation: generation,
        requested_by: actor,
        audit_id: event.id,
      })
      .onConflict((oc) =>
        oc.column("name").doUpdateSet({
          generation,
          confirmed_generation: generation,
          requested_by: actor,
          audit_id: event.id,
          confirmed_at: sql<Date>`now()` as unknown as Date,
        }),
      )
      .execute();
    await oweExtensionDbReconcile(this.outbox, name, generation);
    return { generation };
  }

  /**
   * Rotation step 1 (`capybara extensions db-login rotate`): seals a new password as
   * `pending_revision = password_revision + 1`, bumps `generation` and owes the reconcile, which
   * applies the pending verifier and promotes it. Refused while a pending password exists, before
   * the login has a password, or when the login is not desired active. Audited
   * `extension.db_login.rotation_requested` with name, login and revision only.
   */
  @Transactional()
  async rotate(name: string): Promise<{ revision: number; generation: number }> {
    this.assertSplit();
    const row = await this.db
      .selectFrom("extension_db_logins")
      .select(["desired", "password_revision", "password_sealed", "pending_revision"])
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
    if (row?.desired !== "active" || row.password_sealed === null) {
      throw new Error(
        `Extension ${name} has no active database login with a password to rotate; retry its reconcile first`,
      );
    }
    if (row.pending_revision !== null) {
      throw new Error(
        `Extension ${name} already has a pending password (revision ${row.pending_revision}); wait for the reconcile to promote it`,
      );
    }
    const revision = row.password_revision + 1;
    const generation = await this.bump(name, this.sealPending(name, revision));
    await audit(this.db, {
      action: "extension.db_login.rotation_requested",
      target: name,
      detail: { name, login: this.login(name), revision },
    });
    await oweExtensionDbReconcile(this.outbox, name, generation);
    return { revision, generation };
  }

  /**
   * The relay found the handoff table missing or not the recorded one: owes one reconcile that
   * restores it. Only for a `ready` login with no reconcile outstanding (`generation =
   * reconciled_generation`), so repeated relay passes owe it once per generation and a failed
   * repair (a foreign table in the way) waits for the super admin's retry. Returns whether it owed.
   */
  @Transactional()
  async oweHandoffRepair(name: string): Promise<boolean> {
    if (!this.split) return false;
    const row = await this.db
      .updateTable("extension_db_logins")
      .set({
        generation: sql<number>`generation + 1`,
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .where("desired", "=", "active")
      .where("state", "=", "ready")
      .whereRef("generation", "=", "reconciled_generation")
      .returning("generation")
      .executeTakeFirst();
    if (!row) return false;
    await oweExtensionDbReconcile(this.outbox, name, row.generation);
    return true;
  }

  /**
   * The `28P01` path found neither the current nor the pending password accepted (the extension
   * may have changed its own): owes one reconcile, deduplicated by generation (only when none is
   * outstanding), that re-asserts the verifier from the sealed password. Audited
   * `extension.db_login.verifier_reasserted` with name, login and revision. Returns whether it owed.
   * Only for a `ready` login, so a failed reconcile is never re-owed in a loop. Its own transaction:
   * called from a connection attempt, it never joins (or rolls back with) a caller's transaction.
   */
  @Transactional({ propagation: "requires_new" })
  async oweVerifierReassert(name: string): Promise<boolean> {
    if (!this.split) return false;
    const row = await this.db
      .updateTable("extension_db_logins")
      .set({
        generation: sql<number>`generation + 1`,
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .where("desired", "=", "active")
      .where("state", "=", "ready")
      .whereRef("generation", "=", "reconciled_generation")
      .returning(["generation", "password_revision"])
      .executeTakeFirst();
    if (!row) return false;
    await audit(this.db, {
      action: "extension.db_login.verifier_reasserted",
      target: name,
      detail: { name, login: this.login(name), revision: row.password_revision },
    });
    await oweExtensionDbReconcile(this.outbox, name, row.generation);
    return true;
  }

  private assertSplit(): void {
    if (!this.split) {
      throw new ApiError(
        "extension.db_login_unavailable",
        "Extension database logins exist only in split database mode (db.mode: split)",
      );
    }
  }

  /** A new password sealed as pending `revision` (the columns of a bump). */
  private sealPending(name: string, revision: number) {
    const sealed = sealExtensionDbPassword(
      this.keyring,
      { database: databaseOf(this.config.get().db.url), name, revision },
      generateExtensionDbPassword(),
    );
    return {
      pending_revision: revision,
      pending_master_key_id: sealed.masterKeyId,
      pending_password_sealed: sealed.sealed,
    };
  }

  private lockRow(name: string) {
    return this.db
      .selectFrom("extension_db_logins")
      .select(["desired", "generation", "password_revision", "password_sealed", "pending_revision"])
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
  }

  /** Bumps `generation` with `set`, returning the new generation. */
  private async bump(
    name: string,
    set: {
      desired?: "active" | "disabled" | "purged";
      state?: "pending";
      pending_revision?: number;
      pending_master_key_id?: string;
      pending_password_sealed?: Buffer;
    },
  ): Promise<number> {
    const row = await this.db
      .updateTable("extension_db_logins")
      .set({
        ...set,
        generation: sql<number>`generation + 1`,
        ...(set.desired !== undefined && {
          desired_generation: sql<number>`generation + 1`,
        }),
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .returning("generation")
      .executeTakeFirstOrThrow();
    return row.generation;
  }
}
