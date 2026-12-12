import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { freshReplica, type InstallWarmPermit, warmInstallQuery } from "./approved-permissions.js";
import { PluginInstallLock } from "./locks.js";
import { ExtensionRevisionApprovals, type PromotionEvidence } from "./revision-approvals.js";
import { ExtensionRevisionGrants } from "./revision-grants.js";

export const CUTOVER_PROTOCOL = 1;
type Preparation = Omit<InstallWarmPermit, "attemptId"> & {
  previousSha: string;
  installGeneration: string;
  drainSeconds: number;
} & ({ targetGeneration: number; reviewHash: string } | { continuity: PromotionEvidence });

interface Receipt {
  replicaId: string;
  incarnation: string;
  targetsHash: string;
}

/** Durable preparation and the grant part of the caller's publication transaction. */
@Injectable()
export class InstallAttempts {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PluginInstallLock) private readonly installs: PluginInstallLock,
    @Inject(ExtensionRevisionApprovals)
    private readonly approvals: Pick<ExtensionRevisionApprovals, "prepareForCutover">,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
  ) {}

  /** Join the transaction that checked the source, package integrity, consent and placement. */
  @Transactional({ propagation: "mandatory" })
  async prepare(input: Preparation): Promise<InstallWarmPermit> {
    const db = this.kdb.db;
    await this.installs.lock(input.plugin);
    const current = await db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512", "approved_generation"])
      .where("name", "=", input.plugin)
      .where("sha256", "=", input.previousSha)
      .where("install_generation", "=", input.installGeneration)
      .where("desired_state", "=", "enabled")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!current?.approved_version || !current.approved_sha512 || !current.approved_generation)
      throw new Error("The serving extension changed. Review the update again.");
    const target = await db
      .selectFrom("extension_packages")
      .select(["version", "sha512"])
      .where("name", "=", input.plugin)
      .where("sha256", "=", input.sha256)
      .executeTakeFirst();
    if (!target?.sha512) throw new Error("Review the exact target revision before staging it.");
    const revision = { plugin: input.plugin, version: target.version, sha512: target.sha512 };
    let reviewHash: string;
    let generation: number | null;
    if ("continuity" in input) {
      const plan = await this.approvals.prepareForCutover(
        revision,
        input.permissions,
        input.continuity,
        "upgrade",
      );
      if (
        plan.status !== "prepared" ||
        !plan.continued ||
        plan.source.revision.version !== current.approved_version ||
        plan.source.revision.sha512 !== current.approved_sha512 ||
        plan.source.generation !== current.approved_generation
      )
        throw new Error("The serving grant no longer covers this update.");
      reviewHash = plan.proposal.reviewHash;
      generation = null;
    } else {
      const grant = await db
        .selectFrom("extension_revision_grants")
        .select("generation")
        .where("plugin", "=", revision.plugin)
        .where("version", "=", revision.version)
        .where("sha512", "=", revision.sha512)
        .where("generation", "=", input.targetGeneration)
        .where("review_hash", "=", input.reviewHash)
        .where("state", "=", "approved")
        .forShare()
        .executeTakeFirst();
      if (!grant) throw new Error("Review the exact target revision before staging it.");
      generation = grant.generation;
      reviewHash = input.reviewHash;
    }
    await db
      .deleteFrom("extension_install_attempts")
      .where("plugin", "=", input.plugin)
      .where((eb) =>
        eb.or([
          eb("phase", "=", "aborted"),
          eb.and([
            eb("phase", "!=", "published"),
            eb("expires_at", "<=", sql<Date>`clock_timestamp()`),
          ]),
          eb("drain_until", "<=", sql<Date>`clock_timestamp()`),
        ]),
      )
      .execute();
    const permit: InstallWarmPermit = {
      attemptId: randomUUID(),
      plugin: input.plugin,
      sha256: input.sha256,
      configHash: input.configHash,
      permissions: input.permissions,
    };
    await db
      .insertInto("extension_install_attempts")
      .values({
        id: permit.attemptId,
        plugin: input.plugin,
        install_generation: input.installGeneration,
        previous_sha: input.previousSha,
        previous_version: current.approved_version,
        previous_sha512: current.approved_sha512,
        previous_generation: current.approved_generation,
        target_sha: input.sha256,
        target_version: target.version,
        target_sha512: target.sha512,
        target_generation: generation,
        review_hash: reviewHash,
        drain_seconds: input.drainSeconds,
        config_hash: input.configHash,
        expires_at: sql<Date>`clock_timestamp() + interval '120 seconds'`,
      })
      .execute();
    const valid = await warmInstallQuery(db, permit).select("a.id").executeTakeFirst();
    if (!valid) throw new Error("The reviewed package no longer qualifies for staging.");
    for (const member of await this.live(input.plugin)) {
      await db
        .insertInto("extension_install_participants")
        .values({
          attempt_id: permit.attemptId,
          replica_id: member.id,
          incarnation: member.incarnation,
          targets_hash: null,
        })
        .execute();
    }
    return permit;
  }

  /** A reused id on a legacy binary cannot inherit a newer process's acknowledgement. */
  private async live(plugin: string) {
    const db = this.kdb.db;
    const replicas = await db
      .selectFrom("extension_replica_isolation as r")
      .where((eb) => freshReplica(eb, "r"))
      .forShare("r")
      .select([
        "r.replica_id",
        "r.cutover_incarnation",
        sql<boolean>`r.cutover_protocol = ${CUTOVER_PROTOCOL} and r.cutover_reported_at = r.heartbeat_at and r.state = 'available'`.as(
          "supported",
        ),
      ])
      .execute();
    const serving = await db
      .selectFrom("extension_replica_status as s")
      .where("s.plugin", "=", plugin)
      .where("s.state", "!=", "unloaded")
      .where((eb) => freshReplica(eb, "s"))
      .forShare("s")
      .select("s.replica_id")
      .execute();
    const members = new Map<string, string | null>();
    for (const row of serving) members.set(row.replica_id, null);
    for (const row of replicas)
      members.set(row.replica_id, row.supported ? row.cutover_incarnation : null);
    return [...members].map(([id, incarnation]) => ({ id, incarnation }));
  }

  @Transactional()
  async acknowledge(
    permit: InstallWarmPermit,
    receipt: Receipt,
    phase: "warming" | "freezing",
  ): Promise<boolean> {
    const db = this.kdb.db;
    const attempt = await warmInstallQuery(db, permit)
      .where("a.phase", "=", phase)
      .where("a.migrated_at", "is not", null)
      .select("a.id")
      .forUpdate("a")
      .executeTakeFirst();
    if (!attempt || !receipt.targetsHash) return false;
    const member = (await this.live(permit.plugin)).find((m) => m.id === receipt.replicaId);
    if (!member?.incarnation || member.incarnation !== receipt.incarnation) return false;
    const update = db
      .updateTable("extension_install_participants")
      .where("attempt_id", "=", permit.attemptId)
      .where("replica_id", "=", receipt.replicaId)
      .where("incarnation", "=", receipt.incarnation);
    const result =
      phase === "warming"
        ? await update
            .set({ targets_hash: receipt.targetsHash, warmed_at: sql<Date>`clock_timestamp()` })
            .executeTakeFirst()
        : await update
            .where("targets_hash", "=", receipt.targetsHash)
            .where("warmed_at", "is not", null)
            .set({ frozen_at: sql<Date>`clock_timestamp()` })
            .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  /** The writer must take the install lock first and recheck inside its publication transaction. */
  @Transactional({ propagation: "mandatory" })
  async barrier(permit: InstallWarmPermit, phase: "warming" | "freezing"): Promise<boolean> {
    const db = this.kdb.db;
    await this.installs.lock(permit.plugin);
    const attempt = await warmInstallQuery(db, permit)
      .where("a.phase", "=", phase)
      .where("a.migrated_at", "is not", null)
      .select("a.id")
      .forUpdate(["i", "a"])
      .forShare(["g", "old_grant"])
      .executeTakeFirst();
    if (!attempt) return false;
    const members = await this.live(permit.plugin);
    const receipts = await db
      .selectFrom("extension_install_participants")
      .where("attempt_id", "=", permit.attemptId)
      .select([
        "replica_id",
        "incarnation",
        sql<boolean>`frozen_at > clock_timestamp() - interval '5 seconds'`.as("frozen"),
        "warmed_at",
      ])
      .forUpdate()
      .execute();
    if (receipts.length !== members.length) return false;
    const byId = new Map(receipts.map((r) => [r.replica_id, r]));
    const confirmed = members.every((m) => {
      const r = byId.get(m.id);
      return Boolean(
        m.incarnation &&
          r &&
          r.incarnation === m.incarnation &&
          r.warmed_at &&
          (phase === "warming" || r.frozen),
      );
    });
    if (!confirmed) return false;
    // Receipt and membership locks may have waited past the deadline.
    return Boolean(
      await warmInstallQuery(db, permit)
        .where("a.phase", "=", phase)
        .select("a.id")
        .executeTakeFirst(),
    );
  }

  @Transactional()
  async freeze(permit: InstallWarmPermit): Promise<boolean> {
    if (!(await this.barrier(permit, "warming"))) return false;
    const result = await this.kdb.db
      .updateTable("extension_install_attempts")
      .where("id", "=", permit.attemptId)
      .where("phase", "=", "warming")
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .set({
        phase: "freezing",
        expires_at: sql<Date>`least(expires_at,clock_timestamp()+interval '5 seconds')`,
      })
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  /**
   * Join publication only. The caller must publish the install and the returned generation
   * on this attempt before the freeze expires in this same transaction, or roll it all back.
   * The barrier holds the exact source under FOR SHARE until commit. Recompute the proposal
   * with freshly verified publisher evidence before creating any reusable authority.
   */
  @Transactional({ propagation: "mandatory" })
  async promoteFrozenGrant(permit: InstallWarmPermit, evidence: PromotionEvidence) {
    if (!(await this.barrier(permit, "freezing")))
      throw new Error("The cutover barrier is no longer satisfied.");
    const attempt = await warmInstallQuery(this.kdb.db, permit)
      .where("a.phase", "=", "freezing")
      .select(["a.target_version", "a.target_sha512", "a.target_generation", "a.review_hash"])
      .executeTakeFirstOrThrow();
    const revision = {
      plugin: permit.plugin,
      version: attempt.target_version,
      sha512: attempt.target_sha512,
    };
    const plan = await this.approvals.prepareForCutover(
      revision,
      permit.permissions,
      evidence,
      "upgrade",
    );
    if (
      plan.status !== "prepared" ||
      (plan.continued
        ? attempt.target_generation !== null || plan.proposal.reviewHash !== attempt.review_hash
        : plan.grant.generation !== attempt.target_generation ||
          plan.grant.reviewHash !== attempt.review_hash)
    )
      throw new Error("The prepared review changed before publication.");
    const grant = plan.continued ? await this.grants.record(plan.proposal) : plan.grant;
    await this.grants.promote(revision);
    return grant;
  }

  @Transactional()
  async abort(plugin: string, attemptId: string): Promise<void> {
    await this.kdb.db
      .updateTable("extension_install_attempts")
      .where("plugin", "=", plugin)
      .where("id", "=", attemptId)
      .where("phase", "in", ["warming", "freezing"])
      .set({ phase: "aborted" })
      .execute();
  }
}
