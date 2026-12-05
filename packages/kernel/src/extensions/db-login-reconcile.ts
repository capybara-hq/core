import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import pg from "pg";
import {
  generateExtensionDbPassword,
  type Keyring,
  sealExtensionDbPassword,
} from "../ctx/secrets.js";
import {
  databaseOf,
  type ExtensionDbLoginRow,
  extensionConnectionUrl,
  pluginSchemaName,
  publishExtensionDbLoginChanged,
  unsealExtensionDbPasswords,
} from "../db/extension-db.js";
import { authenticatesExtensionCredential } from "../db/extension-db-pool.js";
import { extensionLoginName } from "../db/extension-login-name.js";
import {
  disableExtensionLogin,
  ExtensionLoginError,
  type ExtensionLoginLimits,
  provisionExtensionLogin,
  purgeExtensionLogin,
} from "../db/extension-login-provisioner.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { pgConnectOptions } from "../db/pool.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ExtensionDbReconcileQueueModule, oweExtensionDbReconcile } from "./db-login-jobs.js";
import { EXTENSION_DATA_PURGE_AUDIT, purgeBlockers } from "./db-logins.js";
import { PLUGINS_CHANGED_TOPIC } from "./lifecycle-topics.js";
import { ExtensionRegistry } from "./registry.js";
import { ExtensionStateModule } from "./state.module.js";

/** How long a purge waits for its owed handoff rows to settle before it looks again. */
export const PURGE_SETTLE_DELAY_MS = 60_000;

/** What one reconcile did (for the job's log, tests and init). Never a password. */
export type ExtensionDbReconcileOutcome =
  | { outcome: "skipped" | "absent" | "ready" | "disabled" | "settling" | "purged" }
  | { outcome: "failed"; code: string };

/**
 * One extension of init's pass ({@link ExtensionDbLoginReconciler.reconcileAllActive}): the
 * reconcile's outcome, or `error` when every attempt threw (the row stays as it was and the
 * worker's job, when one is owed, tries again).
 */
export type InitReconcileResult = {
  name: string;
  attempts: number;
  /** A required bootstrap install (`extension_installs.required`): the kernel must not serve without it. */
  required: boolean;
} & (ExtensionDbReconcileOutcome | { outcome: "error"; message: string });

type LoginRow = ExtensionDbLoginRow & {
  desired: "active" | "disabled" | "purged";
  generation: number;
};

interface Publisher {
  publish(topic: string, payload: unknown): Promise<void>;
}

/** Refuses to record anything once the reconcile's lock was lost (another worker may hold it). */
function held(lost: AbortSignal): void {
  if (lost.aborted) throw new Error("The extension login lock was lost; the reconcile retries");
}

/** The login of a PostgreSQL URL (the relay login is `db.url`'s). */
function urlLogin(url: string): string {
  const user = new pg.Client({ connectionString: url }).user;
  if (!user) throw new Error("db.url names no login");
  return user;
}

/**
 * Brings one extension's login, schema and handoff to its row's **current** `desired` (provisioning
 * spec, "Desired state and reconcile"), whatever event owed the job: out-of-order and stale jobs
 * converge and are harmless. Runs outside transactions under the `LockService` lock
 * `extension-db-login:<name>`; the provisioner operations take the schema migration lock
 * themselves. The provisioner connection comes from `db.provisionerUrl`; the login name is always
 * derived from the database and the extension name, never read from the row. Every runtime write
 * is its own transaction: the initial password is sealed before the provisioner runs (intent
 * first), the handoff OID and owner are recorded after it committed and before the row turns
 * `ready`.
 *
 * Typed provisioner errors are recorded as `failed: <code>`; retryable ones (`schema_lock_busy`,
 * `sessions_remaining`) and plain errors (connection loss, a lock timeout) are thrown, so the job
 * retries them. Used by the worker's job and, synchronously, by init (plan task 5).
 */
@Injectable()
export class ExtensionDbLoginReconciler {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(KERNEL_BUS) private readonly bus: Publisher,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Reconciles `name` to its row's current desired state, under the `LockService` lock
   * `extension-db-login:<name>`; a record transaction never runs after the lock was lost (the run
   * throws instead and the job retries). Throws when the job should retry, except on its
   * `lastAttempt`: then a retryable outcome is recorded as `failed: <code>` (`reconcile_exhausted`
   * for an untyped error) and the generation counts as reconciled, so the cause shows and the relay
   * and the 28P01 path may owe again. Single mode: `skipped`.
   */
  reconcile(
    name: string,
    opts: { lastAttempt?: boolean } = {},
  ): Promise<ExtensionDbReconcileOutcome> {
    return this.lockService.run(
      `extension-db-login:${name}`,
      { ttlMs: 30_000, waitMs: 60_000, retryMs: 100 },
      ({ lost }) => this.reconcileLocked(name, lost, opts.lastAttempt === true),
    );
  }

  /**
   * Init's synchronous pass (provisioning spec, "Bootstrap at init"): reconciles every login
   * desired `active`, one extension at a time (concurrent `GRANT CONNECT`s on the database hit
   * "tuple concurrently updated"), so the first replicas serve with every login ready and grants
   * another hand revoked are restored (db-roles.sql reruns keep the relay's). A retryable failure
   * (a thrown error) is retried up to `attempts` times in all, `backoffMs` doubling between tries;
   * a typed failure is recorded on the row by the reconcile and reported. One extension's failure
   * never stops the others. Each result says whether the extension is a required bootstrap
   * install, which init needs ready (provisioning ruling R31). Never a password in the results.
   */
  async reconcileAllActive(
    opts: {
      attempts?: number;
      backoffMs?: number;
      onResult?: (result: InitReconcileResult) => void;
    } = {},
  ): Promise<InitReconcileResult[]> {
    const attempts = Math.max(1, opts.attempts ?? 3);
    const rows = await this.db
      .selectFrom("extension_db_logins as l")
      .leftJoin("extension_installs as i", "i.name", "l.name")
      .select(["l.name", sql<boolean>`coalesce(i.required, false)`.as("required")])
      .where("l.desired", "=", "active")
      .orderBy("l.name")
      .execute();
    const results: InitReconcileResult[] = [];
    for (const { name, required } of rows) {
      let result: InitReconcileResult | undefined;
      for (let attempt = 1; result === undefined; attempt++) {
        try {
          const outcome = await this.reconcile(name);
          result = { name, attempts: attempt, required, ...outcome };
        } catch (error) {
          if (attempt >= attempts) {
            result = {
              name,
              attempts: attempt,
              required,
              outcome: "error",
              message: error instanceof Error ? error.message : String(error),
            };
          } else {
            const wait = (opts.backoffMs ?? 2_000) * 2 ** (attempt - 1);
            await new Promise((resolve) => setTimeout(resolve, wait));
          }
        }
      }
      results.push(result);
      opts.onResult?.(result);
    }
    return results;
  }

  private async reconcileLocked(
    name: string,
    lost: AbortSignal,
    lastAttempt: boolean,
  ): Promise<ExtensionDbReconcileOutcome> {
    if (this.config.get().db.mode !== "split") return { outcome: "skipped" };
    let row = await this.read(name);
    if (!row) return { outcome: "absent" };
    if (row.desired === "active" && !row.password_sealed && !row.pending_password_sealed) {
      // the first password, sealed as pending revision 1 before anything is provisioned
      held(lost);
      await this.sealInitial(name);
      row = await this.read(name);
      if (!row) return { outcome: "absent" };
    }
    const seen = row.generation;
    try {
      if (row.desired === "active") return await this.activate(name, row, lost);
      if (row.desired === "disabled") return await this.disable(name, seen, lost);
      return await this.purge(name, seen, lost);
    } catch (error) {
      const typed = error instanceof ExtensionLoginError;
      if (typed && !error.retryable) {
        held(lost);
      } else if (!lastAttempt || lost.aborted) {
        throw error;
      }
      const code = typed ? error.code : "reconcile_exhausted";
      await this.recordFailed(name, seen, code);
      this.log.warn("extension database login reconcile failed", {
        plugin: name,
        code,
        message: error instanceof Error ? error.message : String(error),
      });
      return { outcome: "failed", code };
    }
  }

  private async activate(
    name: string,
    row: LoginRow,
    lost: AbortSignal,
  ): Promise<ExtensionDbReconcileOutcome> {
    const url = this.config.get().db.url;
    const database = databaseOf(url);
    const passwords = unsealExtensionDbPasswords(this.keyring, database, name, row);
    for (const p of [passwords.current, passwords.pending])
      if (p) this.log.addSecrets([p.password]);
    let promote: number | undefined;
    let password: string;
    if (passwords.pending) {
      // Rotation step 4: the pending password wins. After a crash between ALTER ROLE and the
      // promotion it already works: promote it first; otherwise apply its verifier below. A role
      // that does not exist yet cannot (and the probe would only log a failed login).
      if (
        (await this.roleExists(name)) &&
        (await this.authenticates(name, passwords.pending.password))
      ) {
        held(lost);
        await this.promote(name, passwords.pending.revision);
      } else {
        promote = passwords.pending.revision;
      }
      password = passwords.pending.password;
    } else if (passwords.current) {
      password = passwords.current.password;
    } else {
      throw new Error(`Extension ${name} has no database password to provision`);
    }
    const result = await this.withProvisioner((client) =>
      provisionExtensionLogin(client, {
        name,
        password,
        limits: this.limits(),
        relayLogin: urlLogin(url),
      }),
    );
    held(lost);
    await this.recordReady(name, row.generation, {
      schema: result.schema,
      handoff: result.handoff,
      created: result.created,
      ...(promote !== undefined && { promote }),
    });
    return { outcome: "ready" };
  }

  private async disable(
    name: string,
    seen: number,
    lost: AbortSignal,
  ): Promise<ExtensionDbReconcileOutcome> {
    const result = await this.withProvisioner((client) => disableExtensionLogin(client, { name }));
    held(lost);
    await this.recordDisabled(name, seen, result.changed);
    return { outcome: "disabled" };
  }

  private async purge(
    name: string,
    seen: number,
    lost: AbortSignal,
  ): Promise<ExtensionDbReconcileOutcome> {
    if (!(await this.purgeConfirmed(name, seen))) {
      held(lost);
      await this.recordFailed(name, seen, "purge_unconfirmed");
      this.log.warn("extension data purge refused: no confirmation for this generation", {
        plugin: name,
        generation: seen,
      });
      return { outcome: "failed", code: "purge_unconfirmed" };
    }
    const result = await this.withProvisioner((client) => purgeExtensionLogin(client, { name }));
    held(lost);
    if (result.outcome === "settling") {
      await this.recordSettling(name, seen);
      return { outcome: "settling" };
    }
    await this.recordPurged(name, seen);
    return { outcome: "purged" };
  }

  /**
   * The durable confirmation (provisioning spec, "Purge needs a separate durable confirmation"):
   * the extension is gone from the installs, the catalog and the startup config, and an
   * `extension_data_purges` row bound to this generation names an audit event that exists, is the
   * confirmation action for this extension, records the generation the purge was confirmed at
   * (`confirmed_generation`, which settling and retries leave alone; it must be the generation that
   * set `desired = purged`) and was written by a super admin who is the row's `requested_by`; and
   * no later confirmation event of this extension exists, so an old genuine event cannot be reused. A forged `desired = purged` alone never
   * purges.
   */
  private async purgeConfirmed(name: string, generation: number): Promise<boolean> {
    if ((await purgeBlockers(this.db, this.registry.declared(), name)).length > 0) return false;
    // org-filter: deployment-wide: the confirmation's audit event has no org.
    const confirmation = await asPlatform("Verify an extension data purge confirmation", () =>
      this.db
        .selectFrom("extension_data_purges as p")
        .innerJoin("audit_events as a", "a.id", "p.audit_id")
        .innerJoin("accounts as acc", "acc.id", "a.actor_account_id")
        .innerJoin("extension_db_logins as l", "l.name", "p.name")
        .select([
          "p.generation",
          "p.confirmed_generation",
          "l.desired_generation",
          "p.requested_by",
          "a.actor_account_id",
          "a.action",
          "a.target",
          "a.org_id",
          "acc.is_super_admin",
        ])
        .select(sql<string | null>`a.detail->>'name'`.as("detail_name"))
        .select(sql<string | null>`a.detail->>'generation'`.as("detail_generation"))
        .select(
          sql<boolean>`exists (select from capybara.audit_events later
            where later.action = ${EXTENSION_DATA_PURGE_AUDIT} and later.target = ${name}
              and later.id > a.id)`.as("superseded"),
        )
        .where("p.name", "=", name)
        .executeTakeFirst(),
    );
    return (
      confirmation !== undefined &&
      confirmation.generation === generation &&
      confirmation.confirmed_generation !== null &&
      confirmation.confirmed_generation === confirmation.desired_generation &&
      confirmation.detail_generation === String(confirmation.confirmed_generation) &&
      confirmation.actor_account_id !== null &&
      confirmation.actor_account_id === confirmation.requested_by &&
      !confirmation.superseded &&
      confirmation.action === EXTENSION_DATA_PURGE_AUDIT &&
      confirmation.target === name &&
      confirmation.detail_name === name &&
      confirmation.org_id === null &&
      confirmation.is_super_admin
    );
  }

  /** Whether the extension's derived login exists (`pg_roles` is readable by every login). */
  private async roleExists(name: string): Promise<boolean> {
    const login = extensionLoginName(databaseOf(this.config.get().db.url), name);
    const { rows } = await sql<{ present: boolean }>`
      select exists (select from pg_catalog.pg_roles where rolname = ${login}) as present
    `.execute(this.db);
    return rows[0]?.present === true;
  }

  /** Whether the login accepts `password` (any failure, a disabled login included, is `false`). */
  private async authenticates(name: string, password: string): Promise<boolean> {
    const url = this.config.get().db.url;
    const login = extensionLoginName(databaseOf(url), name);
    try {
      return await authenticatesExtensionCredential(
        { login, url: extensionConnectionUrl(url, login, password), separate: true },
        { connectTimeoutMs: this.config.get().db.connectTimeoutMs },
      );
    } catch {
      return false;
    }
  }

  private limits(): ExtensionLoginLimits {
    const db = this.config.get().db;
    return {
      extensionConnectionLimit: db.extensionConnectionLimit,
      extensionStatementTimeoutMs: db.extensionStatementTimeoutMs,
      extensionIdleTransactionTimeoutMs: db.extensionIdleTransactionTimeoutMs,
      extensionTempFileLimitKb: db.extensionTempFileLimitKb,
    };
  }

  /** One provisioner session for the run, outside any transaction, always closed. */
  private async withProvisioner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
    const db = this.config.get().db;
    if (!db.provisionerUrl) {
      throw new Error("db.provisionerUrl is required to reconcile extension logins in split mode");
    }
    const client = new pg.Client({
      connectionString: db.provisionerUrl,
      ...pgConnectOptions({ connectTimeoutMs: db.connectTimeoutMs }),
    });
    client.on("error", (err) => this.log.warn("provisioner connection error", { err }));
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  private read(name: string): Promise<LoginRow | undefined> {
    return this.db
      .selectFrom("extension_db_logins")
      .select([
        "desired",
        "generation",
        "state",
        "password_revision",
        "password_master_key_id",
        "password_sealed",
        "pending_revision",
        "pending_master_key_id",
        "pending_password_sealed",
      ])
      .where("name", "=", name)
      .executeTakeFirst();
  }

  /** Seals the first password as pending revision 1 (only while the row still has none). */
  @Transactional()
  private async sealInitial(name: string): Promise<void> {
    const row = await this.db
      .selectFrom("extension_db_logins")
      .select(["password_revision", "password_sealed", "pending_password_sealed"])
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.password_sealed !== null || row.pending_password_sealed !== null) return;
    const revision = row.password_revision + 1;
    const sealed = sealExtensionDbPassword(
      this.keyring,
      { database: databaseOf(this.config.get().db.url), name, revision },
      generateExtensionDbPassword(),
    );
    await this.db
      .updateTable("extension_db_logins")
      .set({
        pending_revision: revision,
        pending_master_key_id: sealed.masterKeyId,
        pending_password_sealed: sealed.sealed,
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .execute();
  }

  /**
   * Rotation step 3 on its own: the pending password (revision `revision`) becomes current and
   * the hint goes out after the commit.
   */
  @Transactional()
  private async promote(name: string, revision: number): Promise<void> {
    if (await this.promoteIn(name, revision)) this.announce(name, revision);
  }

  private async promoteIn(name: string, revision: number): Promise<boolean> {
    const promoted = await this.db
      .updateTable("extension_db_logins")
      .set((eb) => ({
        password_revision: eb.ref("pending_revision").$castTo<number>(),
        password_master_key_id: eb.ref("pending_master_key_id"),
        password_sealed: eb.ref("pending_password_sealed"),
        pending_revision: null,
        pending_master_key_id: null,
        pending_password_sealed: null,
        updated_at: sql<Date>`now()` as unknown as Date,
      }))
      .where("name", "=", name)
      .where("pending_revision", "=", revision)
      .returning("password_revision")
      .executeTakeFirst();
    if (!promoted) return false;
    // the first password is the login's provisioning (audited there), not a rotation
    if (revision > 1)
      await audit(this.db, {
        action: "extension.db_login.rotated",
        target: name,
        detail: { name, login: this.loginOf(name), revision },
      });
    return true;
  }

  /** The promotion hint: every replica's pools move to the new password (lost: the 28P01 path). */
  private announce(name: string, revision: number): void {
    afterCommit(() => publishExtensionDbLoginChanged(this.bus, { name, revision }));
  }

  /**
   * After the provisioner committed: records the handoff table's OID and owner, promotes the
   * pending password the provisioner applied, and turns the row `ready` when no writer changed
   * it meanwhile (a newer job then follows). A login that became ready publishes
   * `kernel.plugins.changed` after the commit, so replicas load the extension (start gate).
   */
  @Transactional()
  private async recordReady(
    name: string,
    seen: number,
    r: {
      schema: string;
      handoff: { oid: number; owner: string };
      created: boolean;
      promote?: number;
    },
  ): Promise<void> {
    await this.db
      .insertInto("extension_handoff_tables")
      .values({
        schema_name: r.schema,
        handoff_oid: r.handoff.oid,
        handoff_owner: r.handoff.owner,
      })
      .onConflict((oc) =>
        oc.column("schema_name").doUpdateSet({
          handoff_oid: r.handoff.oid,
          handoff_owner: r.handoff.owner,
        }),
      )
      .execute();
    if (r.promote !== undefined && (await this.promoteIn(name, r.promote))) {
      this.announce(name, r.promote);
    }
    const before = await this.finish(name, seen);
    const turned = await this.db
      .updateTable("extension_db_logins")
      .set({
        state: "ready",
        error_code: null,
        provisioned_at: sql<Date>`now()` as unknown as Date,
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .where("generation", "=", seen)
      .where("desired", "=", "active")
      .returning("password_revision")
      .executeTakeFirst();
    if (r.created && turned) {
      await audit(this.db, {
        action: "extension.db_login.provisioned",
        target: name,
        detail: { name, login: this.loginOf(name), revision: turned.password_revision },
      });
    }
    if (turned && before !== "ready") {
      afterCommit(() => this.bus.publish(PLUGINS_CHANGED_TOPIC, { plugin: name }));
    }
  }

  @Transactional()
  private async recordDisabled(name: string, seen: number, changed: boolean): Promise<void> {
    await this.finish(name, seen);
    const turned = await this.db
      .updateTable("extension_db_logins")
      .set({ state: "disabled", error_code: null, updated_at: sql<Date>`now()` as unknown as Date })
      .where("name", "=", name)
      .where("generation", "=", seen)
      .where("desired", "=", "disabled")
      .returning("name")
      .executeTakeFirst();
    if (turned && changed) {
      await audit(this.db, {
        action: "extension.db_login.disabled",
        target: name,
        detail: { name, login: this.loginOf(name) },
      });
    }
  }

  /**
   * Owed handoff rows remain: `purge_settling`, a new generation whose job runs after
   * {@link PURGE_SETTLE_DELAY_MS} (a new, never reused id), and the confirmation moves to it in
   * the same transaction.
   */
  @Transactional()
  private async recordSettling(name: string, seen: number): Promise<void> {
    await this.finish(name, seen);
    const next = await this.db
      .updateTable("extension_db_logins")
      .set({
        generation: sql<number>`generation + 1`,
        reconciled_generation: seen,
        error_code: "purge_settling",
        updated_at: sql<Date>`now()` as unknown as Date,
      })
      .where("name", "=", name)
      .where("generation", "=", seen)
      .where("desired", "=", "purged")
      .returning("generation")
      .executeTakeFirst();
    if (!next) return;
    await this.db
      .updateTable("extension_data_purges")
      .set({ generation: next.generation })
      .where("name", "=", name)
      .where("generation", "=", seen)
      .execute();
    await oweExtensionDbReconcile(
      this.outbox,
      name,
      next.generation,
      new Date(Date.now() + PURGE_SETTLE_DELAY_MS),
    );
  }

  /** The role and schema are gone: the row (and with it the confirmation) and the handoff record go. */
  @Transactional()
  private async recordPurged(name: string, seen: number): Promise<void> {
    const removed = await this.db
      .deleteFrom("extension_db_logins")
      .where("name", "=", name)
      .where("generation", "=", seen)
      .where("desired", "=", "purged")
      .returning("name")
      .executeTakeFirst();
    if (!removed) {
      await this.finish(name, seen);
      return;
    }
    await this.db
      .deleteFrom("extension_handoff_tables")
      .where("schema_name", "=", pluginSchemaName(name))
      .execute();
    await audit(this.db, {
      action: "extension.db_login.purged",
      target: name,
      detail: { name, login: this.loginOf(name) },
    });
  }

  @Transactional()
  private async recordFailed(name: string, seen: number, code: string): Promise<void> {
    await this.finish(name, seen);
    await this.db
      .updateTable("extension_db_logins")
      .set({ state: "failed", error_code: code, updated_at: sql<Date>`now()` as unknown as Date })
      .where("name", "=", name)
      .where("generation", "=", seen)
      .execute();
  }

  /**
   * Marks `seen` reconciled (`reconciled_generation` only grows) and returns the state before.
   * Locks the row for the rest of the record transaction.
   */
  private async finish(name: string, seen: number): Promise<string | undefined> {
    const row = await this.db
      .selectFrom("extension_db_logins")
      .select("state")
      .where("name", "=", name)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return undefined;
    await this.db
      .updateTable("extension_db_logins")
      .set({ reconciled_generation: sql<number>`greatest(reconciled_generation, ${seen})` })
      .where("name", "=", name)
      .execute();
    return row.state;
  }

  private loginOf(name: string): string {
    return extensionLoginName(databaseOf(this.config.get().db.url), name);
  }
}

/**
 * The reconciler, for the worker's job and init: needs `LockService` (Redis), so it is not in
 * the extension state module, which Redis-free CLI contexts build too.
 */
@Module({
  // the queue: its owed jobs are added here (the worker), never by a Redis-free CLI context
  imports: [ExtensionStateModule, ExtensionDbReconcileQueueModule],
  providers: [ExtensionDbLoginReconciler],
  exports: [ExtensionDbLoginReconciler],
})
export class ExtensionDbLoginReconcileModule {}
