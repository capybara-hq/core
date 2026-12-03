import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { DataErasureRequestsTable } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { oweErasure } from "./jobs.js";

export type ErasureRow = Selectable<DataErasureRequestsTable>;
export type ErasureKind = ErasureRow["kind"];
export type ErasureStage = ErasureRow["stage"];
const statusColumns = [
  "id",
  "kind",
  "stage",
  "blocked_reason as blockedReason",
  "scope_boundaries as scopeBoundaries",
  "due_at as dueAt",
  "completed_at as completedAt",
] as const;

@Injectable()
export class ErasureRequests {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async enqueue(kind: ErasureKind, targetId: string, progress?: Record<string, unknown>) {
    const orgId = kind === "org" ? targetId : null;
    const scope = currentScope();
    if (!scope || (scope.kind === "org" && scope.orgId !== orgId))
      throw new Error("Erasure admission requires the target scope");
    const inserted = await this.db
      .insertInto("data_erasure_requests")
      .values({
        kind,
        org_id: orgId,
        target_id: targetId,
        progress: progress === undefined ? null : JSON.stringify(progress),
      })
      .onConflict((oc) => oc.columns(["kind", "target_id"]).doNothing())
      .returning(statusColumns)
      .executeTakeFirst();
    if (inserted) {
      await oweErasure(this.outbox, inserted.id, 0, orgId);
      return inserted;
    }
    const existing = await this.active(kind, targetId);
    if (!existing) throw new Error("Erasure request changed during admission");
    return existing;
  }

  async active(kind: ErasureKind, targetId: string) {
    const orgId = kind === "org" ? targetId : null;
    const scope = currentScope();
    if (!scope || (scope.kind === "org" && scope.orgId !== orgId)) return;
    return this.db
      .selectFrom("data_erasure_requests")
      .select(statusColumns)
      .where("kind", "=", kind)
      .where("target_id", "=", targetId)
      .where("org_id", orgId === null ? "is" : "=", orgId)
      .executeTakeFirst();
  }

  async status(id: string) {
    const scope = currentScope();
    if (!scope) return;
    if (scope.kind === "org")
      return this.db
        .selectFrom("data_erasure_requests")
        .select(statusColumns)
        .where("org_id", "=", scope.orgId)
        .where("id", "=", id)
        .executeTakeFirst();
    // org-filter: deployment-wide authorized operator lookup of an opaque receipt
    return asPlatform("read erasure receipt", () =>
      this.db
        .selectFrom("data_erasure_requests")
        .select(statusColumns)
        .where("id", "=", id)
        .executeTakeFirst(),
    );
  }

  resolveOwner(id: string) {
    // org-filter: deployment-wide worker lookup of the scope for an opaque request ID
    return asPlatform("resolve erasure request scope", () =>
      this.db
        .selectFrom("data_erasure_requests")
        .select("org_id")
        .where("id", "=", id)
        .executeTakeFirst(),
    );
  }

  @Transactional({ propagation: "mandatory" })
  async claim(id: string, generation: number) {
    const scope = currentScope();
    if (!scope) throw new Error("Erasure claim requires a worker scope");
    const owner = scope.kind === "org" ? scope.orgId : (await this.resolveOwner(id))?.org_id;
    if (owner === undefined) return;
    return this.db
      .selectFrom("data_erasure_requests")
      .selectAll()
      .where("org_id", owner === null ? "is" : "=", owner)
      .where("id", "=", id)
      .where("generation", "=", generation)
      .where("stage", "!=", "done")
      .where("due_at", "<=", sql<Date>`now()`)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
  }

  private transition(row: ErasureRow) {
    return this.db
      .updateTable("data_erasure_requests")
      .where("id", "=", row.id)
      .where("org_id", row.org_id === null ? "is" : "=", row.org_id)
      .where("generation", "=", row.generation)
      .where("stage", "!=", "done");
  }

  @Transactional({ propagation: "mandatory" })
  async advance(
    row: ErasureRow,
    stage: Exclude<ErasureStage, "done">,
    blockedReason: string | null,
    dueAt: Date,
    progress?: Record<string, unknown> | null,
    scopeBoundaries?: ErasureRow["scope_boundaries"],
  ) {
    const next = await this.transition(row)
      .set({
        stage,
        blocked_reason: blockedReason,
        due_at: dueAt,
        generation: row.generation + 1,
        ...(scopeBoundaries !== undefined && { scope_boundaries: scopeBoundaries }),
        ...(progress !== undefined && {
          progress: progress === null ? null : JSON.stringify(progress),
        }),
      })
      .returning("generation")
      .executeTakeFirst();
    if (next) await oweErasure(this.outbox, row.id, next.generation, row.org_id, dueAt);
    return !!next;
  }

  @Transactional({ propagation: "mandatory" })
  async complete(row: ErasureRow) {
    const completed = await this.transition(row)
      .set({
        stage: "done",
        completed_at: sql`now()`,
        due_at: sql`now()`,
        target_id: null,
        org_id: null,
        progress: null,
        blocked_reason: null,
        generation: row.generation + 1,
      })
      .returning("id")
      .executeTakeFirst();
    return !!completed;
  }
}

export type ErasureStatus = NonNullable<Awaited<ReturnType<ErasureRequests["status"]>>>;
