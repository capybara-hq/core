import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type AgentDefinition, normalizeStoredDefinition } from "../../agents/definition.js";
import { EventLog } from "../../conversations/event-log.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { pluginContextIdemKey } from "../../runtime/context/plugin-context.js";
import { projectRootIdemKey } from "../../runtime/project/knowledge.js";
import { runContextIdemKey } from "../../runtime/run-context.service.js";
import { skillsCatalogIdemKey } from "../../skills/catalog.js";
import { ACTIVE_EVAL_STATUSES } from "../budget.js";
import type { CaseSnapshot, SnapshotEvent } from "../snapshot.js";
import type { ResolvedCandidate } from "../step-replay.js";
import { replayTrigger } from "./helpers.js";
import { ReplayClaimLost, type ReplaySeed, type RunReplayDeps } from "./types.js";

/** Batch size for inserting seeded events. */
const SEED_BATCH = 500;

/**
 * The seed of a full-run replay (C6): the `kind = 'eval'` conversation with the events before the
 * original run at their original seqs, the run row and its `run_started` (and the original
 * `skills_catalog`, `run_context`, `plugin_context` and `project_root` events), in one transaction
 * of its own.
 */
@Injectable()
export class EvalReplaySeeder {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "appendIn">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  /**
   * Writes the seed; `onSeeded` runs inside the same transaction (false = the claim is lost: the
   * seed rolls back and `ReplayClaimLost` is thrown).
   */
  @Transactional({ propagation: "requires_new" })
  async seed(
    p: ReplaySeed,
    onSeeded?: (conversationId: string) => Promise<boolean>,
  ): Promise<void> {
    const { conversationId, runId, evalRunId } = p;
    // Take a shared lock on the eval_runs row and re-check that it is still active: mutually
    // exclusive with cancellation / set deletion (UPDATE holds row lock), preventing orphaned eval conversations
    const live = await this.db
      .selectFrom("eval_runs")
      .select("id")
      .where("id", "=", evalRunId)
      .where("org_id", "=", p.orgId)
      .where("status", "in", [...ACTIVE_EVAL_STATUSES])
      .forShare()
      .executeTakeFirst();
    if (!live) throw new ReplayClaimLost();
    const seeded = await this.db
      .insertInto("conversations")
      .values({
        id: conversationId,
        org_id: p.orgId,
        agent_id: p.agentId,
        account_id: p.accountId,
        last_seq: p.runStartedSeq - 1,
        consumed_seq: p.consumed,
        kind: "eval",
        eval_run_id: evalRunId,
        source: p.source,
      })
      .returning("org_id")
      .executeTakeFirstOrThrow();
    for (let i = 0; i < p.seeds.length; i += SEED_BATCH) {
      await this.db
        .insertInto("conversation_events")
        .values(
          p.seeds.slice(i, i + SEED_BATCH).map((e: SnapshotEvent) => ({
            conversation_id: conversationId,
            org_id: seeded.org_id,
            seq: e.seq,
            type: e.type,
            run_id: e.runId,
            idem_key: null,
            payload: JSON.stringify(e.payload),
            created_at: new Date(e.createdAt),
          })),
        )
        .execute();
    }
    await this.db
      .insertInto("runs")
      .values({
        id: runId,
        conversation_id: conversationId,
        status: "running",
        agent_version: p.agentVersion,
        trigger_account_id: p.accountId,
        trigger_seq: p.trigger,
        started_at: new Date(),
      })
      .execute();
    await this.eventLog.appendIn(conversationId, [
      {
        type: "run_started",
        runId,
        idemKey: `run_started:${runId}`,
        payload: {
          agentVersion: p.agentVersion,
          model: p.model,
          triggerAccountId: p.accountId,
        },
      },
      ...(p.catalog
        ? [
            {
              type: "skills_catalog" as const,
              runId,
              idemKey: skillsCatalogIdemKey(runId),
              payload: p.catalog.payload,
            },
          ]
        : []),
      ...(p.runContext
        ? [
            {
              type: "run_context" as const,
              runId,
              idemKey: runContextIdemKey(runId),
              payload: p.runContext.payload,
            },
          ]
        : []),
      ...p.pluginContexts.map((c) => ({
        type: "plugin_context" as const,
        runId,
        idemKey: pluginContextIdemKey(runId, c.payload.plugin),
        payload: c.payload,
      })),
      ...(p.projectRoot
        ? [
            {
              type: "project_root" as const,
              runId,
              idemKey: projectRootIdemKey(runId),
              payload: p.projectRoot.payload,
            },
          ]
        : []),
    ]);
    if (onSeeded && !(await onSeeded(conversationId))) throw new ReplayClaimLost();
  }
}

/**
 * Deletes an eval conversation (cleans up leftover state before crash retry): deletes its runs'
 * checkpoints first, then deletes the conversation (events and runs cascade). Only deletes
 * `kind = 'eval'` rows.
 */
// org-filter: the id is an eval result's own eval_conversation_id (kernel-written, read by the worker
// from the claimed result row), and only `kind = 'eval'` rows are deleted
export async function deleteEvalConversation(
  d: Pick<RunReplayDeps, "db" | "checkpoints" | "hooks">,
  conversationId: string,
): Promise<void> {
  await d.hooks?.beforeDeleteConversation?.(conversationId);
  const runs = await d.db
    .selectFrom("runs")
    .innerJoin("conversations", "conversations.id", "runs.conversation_id")
    .select("runs.id")
    .where("runs.conversation_id", "=", conversationId)
    .where("conversations.kind", "=", "eval")
    .execute();
  for (const r of runs) await d.checkpoints?.deleteThread(r.id);
  await d.db
    .deleteFrom("conversations")
    .where("id", "=", conversationId)
    .where("kind", "=", "eval")
    .execute();
}

export interface PreparedReplay {
  seed: ReplaySeed;
  agent: AgentDefinition;
  source: ConversationSource;
  subagent: { definition: unknown; maxSteps: number } | undefined;
  forkRun: boolean;
}

/** Extracts seed inputs, effective agent definition, and conversation metadata from a snapshot. */
export function prepareReplay(
  s: CaseSnapshot,
  start: SnapshotEvent,
  candidate: ResolvedCandidate,
  ids: { evalRunId: string; accountId: string; conversationId: string; runId: string },
): PreparedReplay {
  const runStartedSeq = start.seq;
  const seeds = s.events.filter((e) => e.seq < runStartedSeq);
  // Conversation consumed_seq when the original run started: highest consumedUpToSeq from prior finished runs (0 if none)
  let consumed = 0;
  for (const e of seeds) {
    if (e.type === "run_finished") {
      consumed = Math.max(consumed, (e.payload as { consumedUpToSeq: number }).consumedUpToSeq);
    }
  }
  const trigger = replayTrigger(start.payload, seeds, consumed);
  const catalog = s.events.find(
    (e) => e.runId === s.runId && e.type === "skills_catalog" && e.seq > runStartedSeq,
  );
  const runContext = s.events.find(
    (e) => e.runId === s.runId && e.type === "run_context" && e.seq > runStartedSeq,
  );
  const pluginContexts = s.events
    .filter((e) => e.runId === s.runId && e.type === "plugin_context" && e.seq > runStartedSeq)
    .map((e) => ({ payload: e.payload as { plugin: string } }));
  const projectRoot = s.events.find(
    (e) => e.runId === s.runId && e.type === "project_root" && e.seq > runStartedSeq,
  );

  // A sub-agent's case (spec §15.3) runs the effective definition frozen in its subagent_started
  // (the request renders that event's preamble and instructions; its tools come from it too), with
  // only the candidate's model and params, and the logged step limit
  const subagent = s.events.find((e) => e.type === "subagent_started")?.payload as
    | { definition: unknown; maxSteps: number }
    | undefined;
  const agent =
    subagent === undefined
      ? candidate.definition
      : {
          ...normalizeStoredDefinition(s.subagent?.definition ?? subagent.definition),
          model: candidate.model,
          modelParams: candidate.params,
        };

  const triggerEvent = s.events.find((e) => e.seq === trigger);
  const forkRun =
    triggerEvent?.type === "user_message" &&
    (triggerEvent.payload as { skill?: unknown; dispatch?: unknown }).skill !== undefined &&
    (triggerEvent.payload as { dispatch?: unknown }).dispatch !== undefined;

  // The original conversation's source (recorded in the case); a case taken before it was
  // recorded replays as its run did by default: a web conversation, or a sub-agent's for a child
  const source: ConversationSource = s.source ?? (subagent === undefined ? "web" : "subagent");

  return {
    agent,
    source,
    subagent,
    forkRun,
    seed: {
      evalRunId: ids.evalRunId,
      orgId: s.orgId,
      agentId: s.agentId,
      source,
      accountId: ids.accountId,
      conversationId: ids.conversationId,
      runId: ids.runId,
      runStartedSeq,
      consumed,
      seeds,
      trigger,
      agentVersion: candidate.agentVersion,
      model: agent.model,
      catalog,
      runContext,
      pluginContexts,
      projectRoot,
    },
  };
}
