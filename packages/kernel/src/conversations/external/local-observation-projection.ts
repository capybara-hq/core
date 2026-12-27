import { sql } from "kysely";
import { LOCAL_SERVICE } from "../../device-access/host-decisions.js";
import {
  observationPlacements,
  observationService,
  type Placement,
} from "../../dial-in/observation-authority.js";
import { observationScope } from "../../dial-in/observation-generation.js";
import type { ObservationReceipts } from "../../dial-in/observation-receipts.js";
import { approvedHostPlacements } from "../../extensions/approved-host-service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { currentScope } from "../../infra/database/org-scope.js";
import type { Scope } from "../conversation-lists.js";
import {
  currentObservationBinding,
  type ObservationBinding,
  type ObservationService,
} from "./local-observation-bindings.js";
import { launchContext } from "./local-processes.js";

type Positive = { state: "running" | "idle"; remainingMs: number };
type Page = Map<string, Positive>;
type Batch = { service: ObservationService; bindings: ObservationBinding[] };
type Reader = Pick<ObservationReceipts, "read">;
// A grouped response holds at most 50 locations with 20 conversations
// each. Overflow is one location. Refuse unexpected fan-out before Redis.
const MAX_SERVICES = 50;
const MAX_PAGE = MAX_SERVICES * 20;
const MAX_BATCH = 512;
const BUDGET_MS = 500;

// Resolve only the latest launch per requested conversation. Join the grants once
// per service, keeping package plans and full consent records out of every row.
async function snapshot(db: KernelDb, { orgId, accountId }: Scope, ids: string[]) {
  const services = observationPlacements(
    db,
    orgId,
    accountId,
    sql`p.placement_id IN (SELECT placement_id FROM page)`,
  );
  const targets = sql<Placement & { bindings: ObservationBinding[] }>`
    WITH page AS MATERIALIZED (
      SELECT l.* FROM unnest(${ids}::text[]) requested(id)
      CROSS JOIN LATERAL (
        SELECT * FROM capybara.device_local_launches ll
        WHERE ll.org_id=${orgId} AND ll.account_id=${accountId}
          AND ll.conversation_id=requested.id AND ll.service=${LOCAL_SERVICE}
          AND ll.outcome='accepted' AND NOT ll.death_reported AND NOT ll.stop_acknowledged
        OFFSET 0
      ) l
    ), eligible AS MATERIALIZED (
      SELECT l.device_id,l.machine_id,l.epoch,l.instance_id,l.placement_id,l.digest,
        jsonb_agg(jsonb_build_object('treeId',b.tree_id,'bindingId',b.id,
          'revision',b.revision,'conversationId',l.conversation_id)) AS bindings
      FROM page l
      CROSS JOIN LATERAL (
        SELECT * FROM capybara.device_work_bindings w
        WHERE w.org_id=l.org_id AND w.id=l.binding_id OFFSET 0
      ) b
      ${launchContext}
      WHERE ${currentObservationBinding}
      GROUP BY l.device_id,l.machine_id,l.epoch,l.instance_id,l.placement_id,l.digest
    )
    SELECT s.*,e.bindings FROM eligible e JOIN (${services}) s
      ON s."deviceId"=e.device_id AND s."machineId"=e.machine_id AND s.epoch=e.epoch
      AND s."instanceId"=e.instance_id AND s."placementId"=e.placement_id AND s.digest=e.digest`;
  const rows = await approvedHostPlacements(
    db.db,
    orgId,
    "local-agents",
    "agents",
    targets,
    ids.length,
  );
  const result = new Map<string, Batch>();
  const wanted = new Set(ids);
  for (const row of rows) {
    const service = observationService(row);
    if (!service) continue;
    for (const binding of row.bindings) {
      if (!wanted.delete(binding.conversationId)) return new Map<string, Batch>();
    }
    result.set(observationScope(service), { service, bindings: row.bindings });
  }
  if (result.size > MAX_SERVICES) return new Map<string, Batch>();
  return result;
}

function* split(page: Map<string, Batch>) {
  for (const { service, bindings } of page.values()) {
    for (let i = 0; i < bindings.length; i += MAX_BATCH)
      yield { service, bindings: bindings.slice(i, i + MAX_BATCH) };
  }
}

function pageClock() {
  const start = performance.now();
  const wall = Date.now();
  return () => {
    const elapsed = performance.now() - start;
    const delta = Date.now() - wall;
    if (elapsed < 0 || delta < 0 || Math.abs(elapsed - delta) > 100) return Infinity;
    return Math.ceil(Math.max(elapsed, delta)) + 1;
  };
}

async function collect<T, R>(
  jobs: Iterator<T>,
  elapsed: () => number,
  run: (item: T) => Promise<R>,
) {
  const results: R[] = [];
  async function worker() {
    while (elapsed() < BUDGET_MS) {
      const job = jobs.next();
      if (job.done) return;
      try {
        results.push(await run(job.value));
      } catch {
        // A failed service contributes no evidence to this page.
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return results;
}

function intersect(batch: Batch, current: Map<string, Batch>) {
  const live = current.get(observationScope(batch.service));
  if (!live) return [];
  const rows = new Map(live.bindings.map((b) => [b.bindingId, b]));
  return batch.bindings.filter((b) => {
    const now = rows.get(b.bindingId);
    return (
      now?.revision === b.revision &&
      now.treeId === b.treeId &&
      now.conversationId === b.conversationId
    );
  });
}

async function project(
  reader: Reader,
  db: KernelDb,
  scope: Scope,
  ids: string[],
  elapsed: () => number,
): Promise<Page> {
  const first = await snapshot(db, scope, ids);
  const pending = await collect(split(first), elapsed, async (batch) => ({
    batch,
    finalize: await reader.read(batch.service, batch.bindings),
  }));
  const result: Page = new Map();
  if (!pending.length || elapsed() >= BUDGET_MS) return result;
  const current = await snapshot(db, scope, ids);
  await collect(pending.values(), elapsed, async ({ batch, finalize }) => {
    const authorized = intersect(batch, current);
    if (!authorized.length) return;
    const evidence = await finalize(authorized);
    for (const { conversationId, treeId } of authorized) {
      const item = evidence.get(treeId);
      if (item) result.set(conversationId, item);
    }
  });
  // Even early devices pay the whole page's elapsed time. Never restart a TTL.
  const cost = elapsed();
  if (!(cost < BUDGET_MS)) return new Map();
  const page: Page = new Map();
  for (const [id, { state, remainingMs }] of result) {
    const ttl = Math.min(25_000, remainingMs) - cost;
    if (Number.isSafeInteger(ttl) && ttl > 0) page.set(id, { state, remainingMs: ttl });
  }
  return page;
}

/** One per API reader, outside a transaction for independent snapshots.
 * Caller supplies only visible interactive local rows
 * without pending actions or a terminal hint. Missing entries mean unknown. */
export class LocalObservationProjection {
  private active = 0;
  constructor(private readonly reader: Reader) {}
  async read(db: KernelDb, scope: Scope, conversationIds: readonly string[]): Promise<Page> {
    const org = currentScope();
    if (
      org?.kind !== "org" ||
      org.orgId !== scope.orgId ||
      !scope.serving.includes("local-agents") ||
      !conversationIds.length ||
      conversationIds.length > MAX_PAGE ||
      this.active >= 2
    )
      return new Map();
    const elapsed = pageClock();
    this.active++;
    // One deadline across all services. Keep the slot until outstanding I/O
    // drains, so a stalled backend cannot accumulate abandoned reads.
    const work = project(this.reader, db, scope, [...new Set(conversationIds)], elapsed)
      .catch(() => new Map<string, Positive>())
      .finally(() => {
        this.active--;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Page>((resolve) => {
      timer = setTimeout(() => resolve(new Map()), BUDGET_MS);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
