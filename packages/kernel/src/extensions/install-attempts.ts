import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { freshReplica, type InstallWarmPermit, warmInstallQuery } from "./approved-permissions.js";
import { CUTOVER_PROTOCOL } from "./lifecycle-topics.js";
import { PluginInstallLock } from "./locks.js";
import { revisionReviewHash } from "./review-hash.js";
import { ExtensionRevisionApprovals, type PromotionEvidence } from "./revision-approvals.js";
import { ExtensionRevisionGrants } from "./revision-grants.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
} from "./revision-review.js";

export { CUTOVER_PROTOCOL };

interface Confirmation {
  actor: string;
  hash: string;
  confirm(): Promise<number>;
}

type Preparation = Omit<InstallWarmPermit, "attemptId"> & {
  previousSha: string;
  installGeneration: string;
  drainSeconds: number;
} & (
    | { targetGeneration: number; reviewHash: string }
    | { continuity: PromotionEvidence }
    | { reviewer: string; review: RevisionReview; ack: FullAccessAcknowledgement }
  );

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
    const attemptId = randomUUID();
    let intent: string | undefined;
    if ("review" in input) {
      const { review } = input;
      assertReviewConfirmable(review);
      checkAcknowledgement(review, input.ack);
      if (
        review.consent.kind !== "review" ||
        review.display.authority !== "super_admin" ||
        revisionReviewHash(review.display) !== review.hash ||
        review.revision.plugin !== revision.plugin ||
        review.revision.version !== revision.version ||
        review.revision.sha512 !== revision.sha512
      )
        throw new Error("Review the exact target revision before staging it.");
      const prior = await db
        .selectFrom("extension_revision_grants")
        .where("plugin", "=", revision.plugin)
        .where("version", "=", revision.version)
        .where("sha512", "=", revision.sha512)
        .orderBy("generation", "desc")
        .select([sql<string>`xmin::text`.as("stamp"), "disabled_keys"])
        .forShare()
        .executeTakeFirst();
      if (prior?.disabled_keys.length)
        throw new Error("Restore withdrawn keys before staging a new review.");
      intent = JSON.stringify({
        replaceScope: true,
        previousStamp: prior?.stamp ?? null,
        keys: review.display.rows.map((r) => r.key),
        realms: review.display.execution.realms,
        scope: {
          mode: review.display.approvalScope.mode,
          // Do not duplicate organization identifiers in deployment records.
          orgHashes: review.display.approvalScope.orgs.map((id) =>
            createHash("sha256")
              .update(attemptId + id)
              .digest("hex"),
          ),
        },
      });
      reviewHash = review.hash;
      generation = null;
    } else if ("continuity" in input) {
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
      attemptId,
      plugin: input.plugin,
      sha256: input.sha256,
      configHash: input.configHash,
      permissions: input.permissions,
    };
    const inserted = await db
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
        ...("review" in input && { reviewer: input.reviewer, review_intent: intent }),
        drain_seconds: input.drainSeconds,
        config_hash: input.configHash,
        expires_at: sql<Date>`clock_timestamp() + interval '120 seconds'`,
      })
      .onConflict((oc) => oc.doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!inserted) throw new ApiError("conflict", "Another isolated install is in progress");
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
        "r.state",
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
    return [...members].map(([id, incarnation]) => {
      const state = replicas.find((r) => r.replica_id === id)?.state;
      return {
        id,
        incarnation,
        reason: state && state !== "available" ? state : "unknown_protocol",
      };
    });
  }

  async blockers(plugin: string) {
    return (await this.live(plugin))
      .filter((m) => !m.incarnation)
      .map(({ id, reason }) => ({ replicaId: id, reason }));
  }

  /** Only new ids join. A restarted id must never inherit a frozen receipt. */
  @Transactional()
  async participating(replicaId: string, incarnation: string) {
    const db = this.kdb.db;
    const active = await db
      .selectFrom("extension_install_attempts as a")
      .innerJoin("extension_packages as p", "p.sha256", "a.target_sha")
      .innerJoin("extension_replica_isolation as r", (j) =>
        j.on("r.replica_id", "=", replicaId).on("r.cutover_incarnation", "=", incarnation),
      )
      .where("r.state", "=", "available")
      .where("r.cutover_protocol", "=", CUTOVER_PROTOCOL)
      .whereRef("r.heartbeat_at", "=", "r.cutover_reported_at")
      .where((eb) => freshReplica(eb, "r"))
      .where("a.phase", "in", ["warming", "freezing"])
      .where("a.expires_at", ">", sql<Date>`clock_timestamp()`)
      .selectAll("a")
      .select("p.section")
      .select(
        sql<number>`extract(epoch from (a.expires_at-clock_timestamp()))*1000`.as("remaining"),
      )
      .orderBy("a.plugin")
      .forUpdate("a")
      .execute();
    for (const a of active) {
      if (a.phase !== "warming") continue;
      await db
        .insertInto("extension_install_participants")
        .values({
          attempt_id: a.id,
          replica_id: replicaId,
          incarnation,
          targets_hash: null,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    return active;
  }

  async phase(id: string) {
    const row = await this.kdb.db
      .selectFrom("extension_install_attempts")
      .select("phase")
      .where("id", "=", id)
      .where((eb) =>
        eb.or([eb("phase", "=", "published"), eb("expires_at", ">", sql<Date>`clock_timestamp()`)]),
      )
      .executeTakeFirst();
    return row?.phase ?? "aborted";
  }

  /** Only deployment config fences publication. Org overrides can change which targets
   * need warming. Each admission still resolves its own effective config and grant. */
  async configHash(plugin: string) {
    const row = await this.kdb.db
      .selectFrom("extension_deployment_configs")
      .select(sql<string>`md5(xmin::text || updated_at::text)`.as("stamp"))
      .where("plugin", "=", plugin)
      .executeTakeFirst();
    return row?.stamp ?? "unset";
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

  /** The caller holds the ordered item and install locks. Its effects and the last
   * database-time fence must commit together with the grant and both install pointers. */
  @Transactional({ propagation: "mandatory" })
  async publish(
    permit: InstallWarmPermit,
    evidence: PromotionEvidence,
    finish: () => Promise<void>,
    confirmation?: Confirmation,
  ) {
    const db = this.kdb.db;
    // Bound lock acquisition and each statement while heartbeats wait. Respect tighter
    // session limits. PG 17+ also bounds the whole transaction. On PG 15 (single) and
    // 16 (including split), pg_settings omits transaction_timeout. The final CAS checks
    // the absolute deadline across statements on every supported version.
    // Our connections leave transaction_timeout at zero. SET LOCAL starts a new
    // timer but cannot shorten an already active session or role timer. Expiry
    // terminates the backend and the pool must discard that connection.
    const budget = await sql`
      with remaining as (
        select least(5000, floor(extract(epoch from (expires_at-clock_timestamp()))*1000))::int as ms
        from capybara.extension_install_attempts where id=${permit.attemptId} and phase='freezing'
      )
      select set_config(name, least(ms, nullif(setting::int,0))::text, true)
      from remaining, pg_settings
      where ms > 0 and name in ('lock_timeout','statement_timeout','transaction_timeout')
    `.execute(db);
    if (budget.rows.length < 2) throw new Error("The cutover barrier expired.");
    // Exclude a new participant registration between the last membership read and commit.
    await sql`LOCK TABLE capybara.extension_replica_isolation, capybara.extension_replica_status IN SHARE MODE`.execute(
      db,
    );
    const grant = await this.promoteFrozenGrant(permit, evidence, confirmation);
    await db
      .updateTable("extension_installs")
      .set({ sha256: permit.sha256, version: grant.revision.version, migrated_sha: permit.sha256 })
      .where("name", "=", permit.plugin)
      .executeTakeFirstOrThrow();
    await finish();
    const row = await db
      .selectFrom("extension_installs")
      .select("install_generation")
      .where("name", "=", permit.plugin)
      .where("sha256", "=", permit.sha256)
      .where("desired_state", "=", "enabled")
      .where("migrated_sha", "=", permit.sha256)
      .where("approved_version", "=", grant.revision.version)
      .where("approved_generation", "=", grant.generation)
      .where("approved_sha512", "=", grant.revision.sha512)
      .executeTakeFirstOrThrow();
    const updated = await db
      .updateTable("extension_install_attempts")
      .set({
        phase: "published",
        target_generation: grant.generation,
        published_generation: row.install_generation,
        drain_until: sql<Date>`clock_timestamp()+make_interval(secs => drain_seconds)`,
      })
      .where("id", "=", permit.attemptId)
      .where("phase", "=", "freezing")
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n)
      throw new Error("The cutover lost its freeze before publication.");
    return grant;
  }

  private async promoteFrozenGrant(
    permit: InstallWarmPermit,
    evidence: PromotionEvidence,
    confirmation?: Confirmation,
  ) {
    if (!(await this.barrier(permit, "freezing")))
      throw new Error("The cutover barrier is no longer satisfied.");
    const attempt = await warmInstallQuery(this.kdb.db, permit)
      .where("a.phase", "=", "freezing")
      .select([
        "a.target_version",
        "a.target_sha512",
        "a.target_generation",
        "a.review_hash",
        "a.review_intent",
        "a.reviewer",
      ])
      .executeTakeFirstOrThrow();
    const revision = {
      plugin: permit.plugin,
      version: attempt.target_version,
      sha512: attempt.target_sha512,
    };
    if (attempt.review_intent) {
      if (
        !confirmation ||
        !attempt.review_intent.replaceScope ||
        confirmation.actor !== attempt.reviewer ||
        confirmation.hash !== attempt.review_hash
      )
        throw new Error("The catalog confirmation no longer matches the attempt.");
      const generation = await confirmation.confirm();
      const grant = await this.grants.live(revision);
      if (
        !grant ||
        grant.generation !== generation ||
        grant.reviewHash !== attempt.review_hash ||
        grant.approvedBy !== attempt.reviewer ||
        grant.state !== "approved"
      )
        throw new Error("The target review changed during confirmation.");
      await this.grants.promote(revision);
      return grant;
    }
    if (confirmation) throw new Error("Unexpected catalog confirmation.");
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
  async abort(
    plugin: string,
    attemptId: string,
    shortfall?: { replicaId: string; missingWarmTargets: number },
  ): Promise<void> {
    const result = await this.kdb.db
      .updateTable("extension_install_attempts")
      .where("plugin", "=", plugin)
      .where("id", "=", attemptId)
      .where("phase", "in", ["warming", "freezing"])
      .set({ phase: "aborted" })
      .executeTakeFirst();
    // Only the replica that won the abort records its reason. The writer can be
    // another process and can miss the bus hint, so commit both together.
    if (shortfall && result.numUpdatedRows === 1n) {
      await audit(this.kdb.db, {
        action: "extension.cutover_blocked",
        target: attemptId,
        detail: { plugin, reason: "warm_capacity", ...shortfall },
      });
    }
  }

  /** Diagnostic only. The attempt id scopes this indexed lookup to one decision. */
  async abortError(permit: InstallWarmPermit): Promise<ApiError> {
    // org-filter: deployment-wide isolated installs never belong to an org.
    const event = await asPlatform("Read the deployment cutover diagnosis", () =>
      this.kdb.db
        .selectFrom("audit_events")
        .select("detail")
        .where("org_id", "is", null)
        .where("target", "=", permit.attemptId)
        .where("action", "=", "extension.cutover_blocked")
        .executeTakeFirst(),
    );
    const missing = event?.detail.missingWarmTargets;
    if (typeof missing === "number" && missing > 0)
      return new ApiError(
        "extension.cutover_blocked",
        "The prior revision is still installed. Increase extensionHost.capacity.servingLanes or retry when load drops.",
        [{ reason: "warm_capacity", missingWarmTargets: missing }],
      );
    const blockers = await this.blockers(permit.plugin);
    if (blockers.length)
      return new ApiError(
        "extension.cutover_blocked",
        "The prior revision is still installed. Upgrade all replicas and restore isolation before retrying.",
        blockers.map(({ reason }) => ({ reason })),
      );
    return new ApiError(
      "conflict",
      "The isolated update expired or was cancelled. The prior revision remains installed.",
    );
  }
}
