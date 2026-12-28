import { randomUUID } from "node:crypto";
import { PRIVATE_ENDPOINT_KEY_PREFIX } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import semver from "semver";
import type { StorageCleanupPolicyTable } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { PluginInstallLock } from "./locks.js";
import { STORAGE_PLUGIN } from "./personal-storage.js";

type ReadMode = "locked" | "snapshot";
type Policy = Selectable<StorageCleanupPolicyTable>;
export type CleanupBinding = Omit<
  Policy,
  | "singleton"
  | "epoch"
  | "credential_generation"
  | "unknown_through"
  | "withdrawn_epoch"
  | "state"
  | "cause"
>;
export type CleanupFence = Pick<
  Policy,
  | "deployment"
  | "profile_generation"
  | "version"
  | "sha512"
  | "grant_generation"
  | "alias"
  | "epoch"
  | "state"
>;
type Admission = CleanupBinding &
  Pick<Policy, "epoch" | "credential_generation"> & { incarnation: string };
type Attempt = Admission & { operation: string };
type Revalidate = (method?: "POST" | "DELETE") => Promise<void>;
export class CleanupFenceError extends Error {
  constructor() {
    super("Personal storage cleanup authority is unavailable");
  }
}
function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new CleanupFenceError();
}
function sameFence(p: Policy, f: CleanupFence) {
  return (
    p.deployment === f.deployment &&
    p.grant_generation === f.grant_generation &&
    p.version === f.version &&
    p.sha512 === f.sha512 &&
    p.profile_generation === f.profile_generation &&
    p.epoch === f.epoch &&
    p.state === f.state &&
    p.alias === f.alias
  );
}
function sameConfiguration(p: Policy, b: CleanupBinding) {
  return (
    p.alias === b.alias &&
    p.policy_digest === b.policy_digest &&
    p.key_id === b.key_id &&
    p.credential_tag === b.credential_tag
  );
}
function matches(p: Policy, b: CleanupBinding) {
  return (
    p.deployment === b.deployment &&
    p.profile_generation === b.profile_generation &&
    p.batch === b.batch &&
    p.version === b.version &&
    p.sha512 === b.sha512 &&
    p.sha256 === b.sha256 &&
    p.tree_digest === b.tree_digest &&
    p.grant_generation === b.grant_generation &&
    sameConfiguration(p, b)
  );
}

/** Internal operation owner. A failed or ambiguous commit consumes its local claim too. */
export class CleanupReservation {
  private claimed = false;
  private closed = false;
  constructor(
    private readonly verify: (claim: boolean) => Promise<void>,
    private readonly release: () => Promise<void>,
    readonly alias: string | null = null,
    private readonly verifyCreate?: () => Promise<void>,
    readonly revalidate?: Revalidate,
  ) {}
  async create() {
    requireProof(!this.closed && !this.claimed && this.verifyCreate);
    await this.verifyCreate();
    requireProof(!this.closed && !this.claimed);
  }
  async check() {
    requireProof(!this.closed);
    await this.verify(false);
    requireProof(!this.closed);
  }
  async claim() {
    requireProof(!this.closed && !this.claimed);
    this.claimed = true;
    await this.verify(true);
    requireProof(!this.closed);
  }
  async finish() {
    if (this.closed) return;
    this.closed = true;
    await this.release();
  }
}

/** Persistent intent and withdrawal ordering only. No transport or credential access. */
@Injectable()
export class StorageCleanupPolicy {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PluginInstallLock) private readonly installs: PluginInstallLock,
  ) {}

  /** Internal snapshot. Only the explicit fence fields may be exposed to an operator. */
  async current() {
    return this.kdb.db
      .selectFrom("extension_storage_cleanup_policy")
      .selectAll()
      .where("singleton", "=", true)
      .executeTakeFirst();
  }

  // Call after all upstream writes and locks. The deferred trigger uses this same routine.
  private async settle() {
    await sql`select capybara.settle_storage_cleanup()`.execute(this.kdb.db);
    return this.current();
  }

  // Compare the caller's epoch before this transaction's own grant and profile
  // changes are folded into a new fence. Hold both locks through settlement.
  private async lockBeforeSettlement() {
    const db = this.kdb.db;
    requireProof(
      (await sql`select 1 from capybara.extension_grant_epoch where id=1 for update`.execute(db))
        .rows.length,
    );
    return db
      .selectFrom("extension_storage_cleanup_policy")
      .selectAll()
      .where("singleton", "=", true)
      .forUpdate()
      .executeTakeFirst();
  }

  private async reviewedGrant(b: CleanupBinding, mode: ReadMode = "locked") {
    const db = this.kdb.db;
    const grant = await db
      .selectFrom("extension_revision_grants")
      .selectAll()
      .where("plugin", "=", STORAGE_PLUGIN)
      .where("version", "=", b.version)
      .where("sha512", "=", b.sha512)
      .orderBy("generation", "desc")
      .limit(1)
      .$if(mode === "locked", (q) => q.forShare())
      .executeTakeFirst();
    requireProof(
      grant &&
        grant.generation === b.grant_generation &&
        grant.personal_storage === b.tree_digest &&
        grant.approval_scope === "all" &&
        ["operator_cli", "operator_config", "review"].includes(grant.source) &&
        Object.keys(grant.realms).length === 0 &&
        grant.disabled_keys.length === 0 &&
        !grant.revoked_by_keys &&
        (grant.state === "approved" || grant.state === "revoked"),
    );
    if (b.alias !== null) {
      const key = PRIVATE_ENDPOINT_KEY_PREFIX + b.alias;
      requireProof(grant.keys.includes(key) && !grant.retired_keys.includes(key));
    }
    const profile = await db
      .selectFrom("extension_profile")
      .selectAll()
      .where("singleton", "=", true)
      .$if(mode === "locked", (q) => q.forShare())
      .executeTakeFirst();
    requireProof(
      profile?.profile.startsWith("personal_storage:") &&
        profile.batch === b.batch &&
        profile.generation === b.profile_generation,
    );
    return grant;
  }

  private async requireArchive(b: CleanupBinding) {
    requireProof(
      await this.kdb.db
        .selectFrom("extension_packages")
        .select("sha256")
        .where("name", "=", STORAGE_PLUGIN)
        .where("sha256", "=", b.sha256)
        .where("version", "=", b.version)
        .where("sha512", "=", b.sha512)
        .where("blob_store", "=", "pg")
        .executeTakeFirst(),
    );
  }

  /** Only a fresh CLI grant can unblock an unfinished first install or a pinned upgrade.
   * Settle its invalidation without binding the new grant to cleanup. */
  @Transactional({ propagation: "mandatory" })
  async deferForInstall(b: CleanupBinding, expectedEpoch: string) {
    const install = await this.kdb.db
      .selectFrom("extension_installs")
      .selectAll()
      .where("name", "=", STORAGE_PLUGIN)
      .forShare()
      .executeTakeFirst();
    const upgrade = install && install.version !== b.version;
    if (install && !upgrade && install.migrated_sha === b.sha256) return false;
    // Bootstrap has switched the installed archive, but the host has not migrated it.
    // Only the preceding disabled policy can identify a legitimate old receipt.
    const reopening = install && !upgrade && install.migrated_sha !== null;
    let predecessor: Policy | undefined;
    if (upgrade) {
      requireProof(
        install.source === "bootstrap" &&
          install.required &&
          install.desired_state === "enabled" &&
          install.candidate_version === null &&
          install.approved_version === install.version &&
          install.approved_generation !== null &&
          install.migrated_sha === install.sha256 &&
          semver.valid(install.version) &&
          semver.valid(b.version) &&
          semver.lt(install.version, b.version),
      );
      requireProof((await this.reviewedGrant(b)).state === "approved");
    } else if (reopening) {
      requireProof(
        install.source === "bootstrap" &&
          install.required &&
          install.desired_state === "enabled" &&
          install.candidate_version === null &&
          install.candidate_sha512 === null &&
          install.sha256 === b.sha256 &&
          install.approved_version === b.version &&
          install.approved_sha512 === b.sha512 &&
          install.approved_generation === b.grant_generation,
      );
      await this.requireArchive(b);
      // Match the historical grant locked by the review batch without requiring it to serve.
      predecessor = await this.current();
      requireProof(
        predecessor &&
          predecessor.state === "disabled" &&
          predecessor.sha256 === install.migrated_sha &&
          semver.valid(predecessor.version) &&
          semver.valid(b.version) &&
          semver.lt(predecessor.version, b.version),
      );
      requireProof(
        await this.kdb.db
          .selectFrom("extension_revision_grants")
          .select("generation")
          .where("plugin", "=", STORAGE_PLUGIN)
          .where("version", "=", predecessor.version)
          .where("sha512", "=", predecessor.sha512)
          .where("generation", "=", predecessor.grant_generation)
          .where("personal_storage", "=", predecessor.tree_digest)
          .executeTakeFirst(),
      );
      const grant = await this.reviewedGrant(b);
      requireProof(grant.state === "approved" && grant.source === "operator_cli");
      requireProof(
        await this.kdb.db
          .selectFrom("extension_revision_grants")
          .select("generation")
          .where("plugin", "=", STORAGE_PLUGIN)
          .where("version", "=", b.version)
          .where("sha512", "=", b.sha512)
          .where("generation", "=", b.grant_generation - 1)
          .where("personal_storage", "=", b.tree_digest)
          .where("state", "=", "revoked")
          .where("revoked_by_keys", "=", false)
          .executeTakeFirst(),
      );
    } else {
      requireProof(!(await this.authority(b)).revoked);
    }
    const old = await this.lockBeforeSettlement();
    requireProof(old && old.epoch === expectedEpoch && old.deployment === b.deployment);
    if (upgrade) {
      requireProof(
        old.version === install.version &&
          old.sha256 === install.sha256 &&
          old.sha512 === install.approved_sha512,
      );
    } else if (reopening) {
      requireProof(predecessor && sameFence(old, predecessor) && matches(old, predecessor));
    } else {
      requireProof(
        old.state === "disabled" &&
          old.version === b.version &&
          old.sha512 === b.sha512 &&
          old.sha256 === b.sha256 &&
          old.tree_digest === b.tree_digest &&
          old.grant_generation < b.grant_generation,
      );
    }
    const rotating = !sameConfiguration(old, b);
    if (rotating) {
      requireProof(upgrade && old.grant_generation === install.approved_generation);
      await this.requireDrainedWithdrawal(old);
    }
    const next = await this.settle();
    requireProof(next?.state === "disabled" && BigInt(next.epoch) > BigInt(old.epoch));
    if (rotating) {
      // The profile and live grant pin the migration target. Preserve the predecessor
      // revision and generation for checking the old receipt on a repeated reopen.
      await this.kdb.db
        .updateTable("extension_storage_cleanup_policy")
        .set({
          credential_tag: b.credential_tag,
          key_id: b.key_id,
          alias: b.alias,
          policy_digest: b.policy_digest,
          epoch: sql`epoch+1`,
          credential_generation: sql`credential_generation+1`,
        })
        .where("singleton", "=", true)
        .where("state", "=", "disabled")
        .where("epoch", "=", next.epoch)
        .returning("epoch")
        .executeTakeFirstOrThrow();
    }
    return true;
  }

  // Both review paths hold the profile and policy locks after pruning leases.
  // Config writes may have advanced the epoch since withdrawal. Check the
  // original epoch for swept attempts and require every owner to release its row.
  private async requireDrainedWithdrawal(p: Policy) {
    const db = this.kdb.db;
    requireProof(
      p.state === "disabled" &&
        p.withdrawn_epoch !== null &&
        BigInt(p.unknown_through) < BigInt(p.withdrawn_epoch) &&
        !(await db
          .selectFrom("extension_profile_leases")
          .select("incarnation")
          .executeTakeFirst()) &&
        !(await db
          .selectFrom("extension_storage_cleanup_attempts")
          .select("operation")
          .executeTakeFirst()),
    );
  }

  /** The review transaction has locked all affected installs, grants and the profile. */
  @Transactional({ propagation: "mandatory" })
  async approve(binding: CleanupBinding, expectedEpoch?: string) {
    const { pending, installing, awaitingMigration, revoked } = await this.authority(binding);
    requireProof(!revoked);
    const db = this.kdb.db;
    if (expectedEpoch !== undefined) {
      const observed = await this.lockBeforeSettlement();
      requireProof(
        observed && observed.epoch === expectedEpoch && observed.deployment === binding.deployment,
      );
      if (!sameConfiguration(observed, binding)) {
        // A migration may only be completed under the configuration that admitted it.
        requireProof(
          observed.version === binding.version &&
            observed.sha256 === binding.sha256 &&
            observed.sha512 === binding.sha512,
        );
        await this.requireDrainedWithdrawal(observed);
      }
    }
    const previous = await this.settle();
    let state: "pending" | "installing" | "enabled";
    if (pending) {
      state = "pending";
    } else if (installing || awaitingMigration) {
      state = "installing";
    } else {
      state = "enabled";
    }
    if (previous && expectedEpoch === undefined) {
      // A config preseed cannot restore or silently replace even an identical disabled grant.
      requireProof(matches(previous, binding) && previous.state === state);
      return previous;
    }
    // A first approval after enable may still precede the host's migration receipt.
    // An incomplete install never authorizes a replacement or explicit restoration.
    requireProof(!installing && (!previous || !awaitingMigration));
    if (!previous) {
      requireProof(expectedEpoch === undefined);
      return db
        .insertInto("extension_storage_cleanup_policy")
        .values({ ...binding, state, cause: "approval" })
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    requireProof(
      expectedEpoch !== undefined && previous.deployment === binding.deployment && !pending,
    );
    return db
      .updateTable("extension_storage_cleanup_policy")
      .set({
        ...binding,
        state,
        cause: "approval",
        withdrawn_epoch: null,
        epoch: sql`epoch+1`,
        credential_generation: sql`credential_generation+1`,
      })
      .where("epoch", "=", previous.epoch)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** A live alias write has queued a fact. Compare the old tuple before the
   * shared finalizer consumes it. No earlier-stage writes are allowed afterwards. */
  @Transactional({ propagation: "mandatory" })
  async finishAliasWithdrawal(f: CleanupFence) {
    const before = await this.lockBeforeSettlement();
    requireProof(before && sameFence(before, f));
    const next = await this.settle();
    requireProof(next && next.state === "disabled" && BigInt(next.epoch) === BigInt(f.epoch) + 1n);
    return { epoch: next.epoch, drain: await this.drain(f.epoch) };
  }

  /** Exact historical CAS. Deliberately independent of a live grant lookup. */
  @Transactional({ propagation: "mandatory" })
  async withdraw(f: CleanupFence) {
    const p = await this.settle();
    requireProof(p && p.state !== "disabled" && sameFence(p, f));
    const next = await this.kdb.db
      .updateTable("extension_storage_cleanup_policy")
      .set({
        state: "disabled",
        cause: "withdrawal",
        withdrawn_epoch: p.epoch,
        epoch: sql`epoch+1`,
      })
      .where("epoch", "=", f.epoch)
      .returning("epoch")
      .executeTakeFirstOrThrow();
    return { epoch: next.epoch, drain: await this.drain(f.epoch) };
  }

  async drain(epoch: string) {
    // Use one snapshot for sweep evidence and every outstanding owner through
    // this withdrawal. Reapproval can leave older rows and admit newer uploads.
    const row = (
      await sql<{ status: "unknown" | "pending" | "drained" }>`
      select case when ${epoch}::bigint <= unknown_through or ${epoch}::bigint > epoch then 'unknown'
        when exists(select 1 from capybara.extension_storage_cleanup_attempts where epoch <= ${epoch}::bigint) then 'pending'
        else 'drained' end as status from capybara.extension_storage_cleanup_policy where singleton
    `.execute(this.kdb.db)
    ).rows[0];
    return row?.status ?? "unknown";
  }

  private async authority(b: CleanupBinding, incarnation?: string, mode: ReadMode = "locked") {
    const db = this.kdb.db;
    const install = await db
      .selectFrom("extension_installs")
      .selectAll()
      .where("name", "=", STORAGE_PLUGIN)
      .$if(mode === "locked", (q) => q.forShare())
      .executeTakeFirst();
    let installing = false;
    if (install) {
      const approved =
        install.approved_generation === b.grant_generation &&
        install.approved_sha512 === b.sha512 &&
        install.approved_version === b.version;
      installing = !install.required || install.desired_state !== "enabled" || !approved;
      requireProof(
        install.source === "bootstrap" &&
          install.sha256 === b.sha256 &&
          install.version === b.version &&
          install.candidate_version === null &&
          (install.migrated_sha === null || install.migrated_sha === b.sha256) &&
          (approved ||
            (install.approved_generation === null &&
              install.approved_version === null &&
              install.approved_sha512 === null)) &&
          (!incarnation || (!installing && install.migrated_sha === b.sha256)),
      );
      await this.requireArchive(b);
    } else requireProof(!incarnation);
    const grant = await this.reviewedGrant(b, mode);
    if (incarnation)
      requireProof(
        await db
          .selectFrom("extension_profile_leases")
          .select("incarnation")
          .where("incarnation", "=", incarnation)
          .where("generation", "=", b.profile_generation)
          .where("expires_at", ">", sql<Date>`clock_timestamp()`)
          .$if(mode === "locked", (q) => q.forShare())
          .executeTakeFirst(),
      );
    return {
      pending: !install,
      installing,
      awaitingMigration: install?.migrated_sha === null,
      revoked: grant.state === "revoked",
    };
  }

  // A queued capture can outlive both its caller and the replica. Only a
  // current owner may turn actual local divergence into a credential fence.
  @Transactional({ propagation: "mandatory" })
  async lockCapture(b: Admission, create: boolean) {
    const { revoked } = await this.authority(b, b.incarnation);
    const p = await this.lockBeforeSettlement();
    this.requireAdmission(b, p, revoked, create);
    requireProof(
      (await sql<{ live: boolean }>`select ${this.freshLease(b)} as live`.execute(this.kdb.db))
        .rows[0]?.live,
    );
  }

  private async admitted(b: Admission, create: boolean, mode: ReadMode = "locked") {
    await this.installs.shared(STORAGE_PLUGIN);
    const { revoked } = await this.authority(b, b.incarnation, mode);
    const p = await this.kdb.db
      .selectFrom("extension_storage_cleanup_policy")
      .selectAll()
      .where("singleton", "=", true)
      .$if(mode === "snapshot", (q) => q.where(sql<boolean>`not pg_is_in_recovery()`))
      .$if(mode === "locked", (q) => q.forUpdate())
      .executeTakeFirst();
    this.requireAdmission(b, p, revoked, create);
  }

  private requireAdmission(b: Admission, p: Policy | undefined, revoked: boolean, create: boolean) {
    requireProof(
      p &&
        matches(p, b) &&
        p.epoch === b.epoch &&
        p.credential_generation === b.credential_generation &&
        (revoked ? !create && p.state === "whole" && p.cause === "whole" : p.state === "enabled"),
    );
  }

  // Locked admissions already hold the lease FOR SHARE. A snapshot can only
  // supply bounded evidence. Both must recheck expiry with the current PG clock.
  private freshLease(b: Admission) {
    return sql<boolean>`exists(select 1 from capybara.extension_profile_leases
      where incarnation=${b.incarnation} and generation=${b.profile_generation}
        and expires_at>clock_timestamp())`;
  }

  private async confirmAttempt(b: Attempt) {
    requireProof(
      await this.kdb.db
        .selectFrom("extension_storage_cleanup_attempts")
        .select("operation")
        .where("operation", "=", b.operation)
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .where(this.freshLease(b))
        .executeTakeFirst(),
    );
  }

  /** A new transaction must commit intent before the caller can receive a handle. */
  @Transactional({ propagation: "requires_new" })
  async reserve(input: Admission, remainingMs: number, revalidate?: Revalidate) {
    requireProof(Number.isFinite(remainingMs) && remainingMs > 0 && !!input.incarnation);
    const b: Attempt = { ...input, operation: randomUUID() };
    await this.admitted(b, true);
    const db = this.kdb.db;
    // Bound work per admission. Preserve uncertainty if the original owner disappeared.
    const expired = await sql<{
      epoch: string;
    }>`delete from capybara.extension_storage_cleanup_attempts
     where operation in (select operation from capybara.extension_storage_cleanup_attempts
     where expires_at<=clock_timestamp() order by operation limit 32 for update) returning epoch`.execute(
      db,
    );
    if (expired.rows.length) {
      const high = expired.rows.reduce((n, r) => (BigInt(r.epoch) > n ? BigInt(r.epoch) : n), 0n);
      await db
        .updateTable("extension_storage_cleanup_policy")
        .set({ unknown_through: sql`greatest(unknown_through,${String(high)}::bigint)` })
        .execute();
    }
    const inserted =
      await sql`insert into capybara.extension_storage_cleanup_attempts(operation,incarnation,epoch,expires_at)
      select ${b.operation}::uuid,${b.incarnation}::uuid,${b.epoch}::bigint,
        clock_timestamp()+${Math.ceil(Math.min(60000, remainingMs)) + 5000}*interval '1 millisecond'
      where ${this.freshLease(b)} returning operation`.execute(db);
    requireProof(inserted.rows.length === 1);
    await this.confirmAttempt(b);
    return new CleanupReservation(
      (claim) => this.verify(b, claim),
      () => this.finish(b),
      b.alias,
      () => this.verify(b, false, true),
      revalidate,
    );
  }

  private async requireAttempt(b: Attempt, mode: ReadMode) {
    const exists = await this.kdb.db
      .selectFrom("extension_storage_cleanup_attempts")
      .select("spent")
      .where("operation", "=", b.operation)
      .where("epoch", "=", b.epoch)
      .where("incarnation", "=", b.incarnation)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .$if(mode === "locked", (q) => q.forUpdate())
      .executeTakeFirst();
    requireProof(exists);
    return exists;
  }

  private verify(b: Attempt, claim: boolean, create = false) {
    return claim || create ? this.verifyLocked(b, claim, create) : this.refresh(b);
  }

  // A DELETE capture can hold the grant and policy rows while the same owner
  // needs fresh evidence. Keep the installation writer barrier, but read all
  // committed authority from one new primary snapshot without row locks.
  // The guard starts its horizon before checkout. This never authorizes a send.
  @Transactional({
    propagation: "requires_new",
    isolationLevel: "repeatable read",
    accessMode: "read only",
  })
  private async refresh(b: Attempt) {
    await this.admitted(b, false, "snapshot");
    await this.requireAttempt(b, "snapshot");
    await this.confirmAttempt(b);
  }

  @Transactional({ propagation: "requires_new" })
  private async verifyLocked(b: Attempt, claim: boolean, create: boolean) {
    await this.admitted(b, create);
    const db = this.kdb.db;
    const exists = await this.requireAttempt(b, "locked");
    requireProof(!create || !exists.spent);
    if (claim) {
      requireProof(!exists.spent);
      const changed = await db
        .updateTable("extension_storage_cleanup_attempts")
        .set({ spent: true })
        .where("operation", "=", b.operation)
        .where("spent", "=", false)
        .where(this.freshLease(b))
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .returning("operation")
        .executeTakeFirst();
      requireProof(changed);
    }
    await this.confirmAttempt(b);
  }

  @Transactional({ propagation: "requires_new" })
  private async finish(b: Attempt) {
    await this.kdb.db
      .deleteFrom("extension_storage_cleanup_attempts")
      .where("operation", "=", b.operation)
      .where("epoch", "=", b.epoch)
      .where("incarnation", "=", b.incarnation)
      .execute();
  }
}
