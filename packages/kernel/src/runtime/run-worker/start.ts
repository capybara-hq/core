import type { ConversationSource } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { type AgentDefinition, normalizeStoredDefinition } from "../../agents/definition.js";
import { isDirect } from "../../agents/direct.js";
import type { ConversationEvent } from "../../conversations/events.js";
import {
  effectiveDefinition,
  NO_SELECTION,
  readSelection,
  type Selection,
  sameModel,
  sameSelection,
} from "../../conversations/selection.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { CompactOrigin } from "../compaction.service.js";
import { tightestLimit } from "../limits.js";
import type { SubagentParent } from "../loop.js";
import { ProviderListError } from "../providers.js";
import { TERMINAL_STATUSES } from "../run-jobs.js";
import { dispatchOfChildRun, rootConversationOf } from "../subagents/child.js";
import { childRunDefinition } from "../subagents/definition.js";
import { accountName } from "./helpers.js";
import type { RunWorkerHost } from "./host.js";
import type {
  ActiveRun,
  AppendRunStartedResult,
  LoadedRunRow,
  RunConversation,
  RunStartRow,
} from "./types.js";

/** Resolved definition, limits, parent context, role, and prior start event for one run. */
export interface RunSetup {
  agent: AgentDefinition;
  saved: AgentDefinition | undefined;
  maxSteps: number | undefined;
  parent: SubagentParent | undefined;
  childName: string | undefined;
  role: OrgRole;
  existingStart: ConversationEvent | undefined;
}

/** Resolves a sub-agent run's frozen definition, step limit, child name, and parent context. */
async function resolveSubagentSetup(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: RunConversation,
  runtimeMaxSteps: number,
): Promise<{
  agent: AgentDefinition;
  maxSteps: number | undefined;
  parent: SubagentParent;
  childName: string;
}> {
  const conversationId = conv.id;
  const runId = run.id;
  // a sub-agent runs its effective definition frozen at dispatch, never agent_versions
  // (spec §6.3), and works for the parent call that dispatched this run
  const started = await host.eventLog.findByIdem(conversationId, "subagent_started");
  if (started?.type !== "subagent_started") {
    throw new Error(`sub-agent conversation ${conversationId} has no subagent_started`);
  }
  // a follow-up runs with its task message's narrowing (final review I1): the frozen tools
  // and org skills the current version still allows, recorded at its dispatch
  const trigger = (
    await host.eventLog.readAfter(conversationId, Number(run.trigger_seq) - 1, 1)
  )[0];
  const agent = childRunDefinition(
    normalizeStoredDefinition(started.payload.definition),
    trigger?.type === "user_message" && trigger.seq === Number(run.trigger_seq)
      ? trigger.payload.dispatch?.narrowed
      : undefined,
  );
  // the tighter of the logged limit and the deployment's (0 in either = no limit there)
  const maxSteps = tightestLimit(started.payload.maxSteps, runtimeMaxSteps);
  const childName = started.payload.template.invokedSkill?.name ?? started.payload.agentType;
  const row = await dispatchOfChildRun(host.db, runId);
  const otherAgent = started.payload.template.source === "agent";
  const parentConversationId = row?.parentConversationId ?? started.payload.parent.conversationId;
  if (conv.subagent_depth < 1) {
    throw new Error(`Invalid depth for sub-agent conversation ${conversationId}`);
  }
  const depth = conv.subagent_depth - 1;
  const rootConversationId =
    depth === 0 ? parentConversationId : await rootConversationOf(host.db, parentConversationId);
  // the tree's budget window of THIS run (agent map spec §6): its own `budget_run_id`, set when
  // it was created (a dispatch, or a wake run from the root's current window), else its
  // dispatch's; never derived from the parent run, which for a wake run is the first dispatch's
  const budgetRunId = run.budget_run_id ?? row?.budgetRunId;
  const parent: SubagentParent = row
    ? {
        conversationId: row.parentConversationId,
        runId: row.parentRunId,
        callId: row.parentCallId,
        depth,
        rootConversationId,
        otherAgent,
        ...(budgetRunId !== undefined && { budgetRunId }),
        ...(row.forSkill === true && { forSkill: true }),
      }
    : {
        conversationId: started.payload.parent.conversationId,
        runId: started.payload.parent.runId,
        callId: started.payload.parent.callId,
        depth,
        rootConversationId,
        otherAgent,
        ...(budgetRunId !== undefined && { budgetRunId }),
      };
  return { agent, maxSteps, parent, childName };
}

/** Loads the run's effective definition, step limit, parent context, role, and existing start event. */
export async function resolveRunSetup(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: RunConversation,
  runtimeMaxSteps: number,
): Promise<RunSetup> {
  let agent: AgentDefinition;
  // a chat run's saved agent version, under the conversation's model switch (UI refresh B); a
  // sub-agent has none: it never takes a selection
  let saved: AgentDefinition | undefined;
  let maxSteps = tightestLimit(runtimeMaxSteps);
  let parent: SubagentParent | undefined;
  let childName: string | undefined;

  if (conv.kind === "subagent") {
    const sub = await resolveSubagentSetup(host, run, conv, runtimeMaxSteps);
    agent = sub.agent;
    maxSteps = sub.maxSteps;
    parent = sub.parent;
    childName = sub.childName;
  } else {
    const version = await host.db
      .selectFrom("agent_versions")
      .select("definition")
      .where("agent_id", "=", conv.agent_id)
      .where("version", "=", run.agent_version)
      .executeTakeFirstOrThrow();
    saved = normalizeStoredDefinition(version.definition);
    agent = saved;
  }

  // the trigger account's role, read once per run for the plugin context and plugin tool
  // handlers (memory plugin spec §6.2); an account no longer in the org counts as a guest
  const role =
    (
      await host.db
        .selectFrom("memberships")
        .select("role")
        .where("org_id", "=", conv.org_id)
        .where("account_id", "=", run.trigger_account_id)
        .executeTakeFirst()
    )?.role ?? "guest";

  // The model / effort switch in effect (UI refresh B): the latest `model_switched` before this
  // run's `run_started`, read under the conversation lock when the run starts, so a replay
  // (`selectionAt`) sees exactly what the run used.
  // A sub-agent (no `saved`) runs its frozen definition as is.
  const existingStart = await host.eventLog.findByIdem(conv.id, `run_started:${run.id}`);
  if (existingStart && saved !== undefined) {
    agent = effectiveDefinition(saved, await readSelection(host.db, conv.id, existingStart.seq));
  }
  return { agent, saved, maxSteps, parent, childName, role, existingStart };
}

/**
 * The run's extension tool keys by plugin, resolved as a chat run's first step lists them
 * (disabled tools, org switches, the conversation's source): a provider's `tools`.
 */
export async function pluginToolKeys(
  host: RunWorkerHost,
  conv: { id: string; org_id: string; source: ConversationSource },
  agent: AgentDefinition,
): Promise<Map<string, string[]>> {
  const { tools } = await host.tools.forAgent(conv.org_id, {
    disabledTools: agent.disabledTools,
    subagentTools: agent.subagentTools,
    subagents: agent.subagents,
    sandboxConversationId: conv.id,
    source: conv.source,
  });
  const out = new Map<string, string[]>();
  for (const t of tools) {
    if (t.source.kind !== "plugin") continue;
    const keys = out.get(t.source.plugin) ?? [];
    keys.push(t.key);
    out.set(t.source.plugin, keys);
  }
  return out;
}

/**
 * When the conversation was switched to a model that no longer resolves (provider disabled,
 * model removed), writes `model_switched { model: null, effort: null, reason: "unavailable" }`
 * for this run (idempotent) and clears the cached selection: the run and the next ones use the
 * agent's model. A provider that only failed to list its models is not "gone" (the run's ladder
 * handles it). Resolved for the conversation's org (its effective provider config).
 */
export async function fallBackIfUnavailable(
  host: RunWorkerHost,
  orgId: string,
  conversationId: string,
  runId: string,
  agent: AgentDefinition,
): Promise<void> {
  const sel = await readSelection(host.db, conversationId);
  if (sel.model === null || sameModel(sel.model, agent.model)) return;
  try {
    await host.models.resolve(orgId, sel.model);
    return;
  } catch (e) {
    if (e instanceof ProviderListError) return;
    if (!(e instanceof ApiError && e.code === "agent.model_unavailable")) throw e;
  }
  host.log.warn("switched-to model unavailable; falling back to the agent's model", {
    conversationId,
    runId,
    model: sel.model,
  });
  const ev = await host.fallBackIn(conversationId, runId, sel);
  if (ev === null) return;
  await host.eventLog.notify(conversationId, ev.seq);
  await host.eventLog.publishChanged(conversationId, "selection");
}

/**
 * Whether the run is gone or terminal, read in the caller's transaction under the locks
 * (conversation, then run, as `RunFinish.finishIn`): the job read its status before taking the
 * conversation lock, and a stop may have ended it since.
 */
// org-filter: locks the conversation of the run this worker holds (kernel-written job id)
async function endedUnderLocks(
  db: KernelSchemaDb,
  conversationId: string,
  runId: string,
): Promise<boolean> {
  await db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .forUpdate()
    .execute();
  const row = await db
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .forUpdate()
    .executeTakeFirst();
  return !row || TERMINAL_STATUSES.has(row.status);
}

/** Derives trigger metadata fields for a `run_started` event payload. */
function runStartedTriggerFields(
  triggerSeq: string,
  compact: CompactOrigin | null,
  boundary: { type: string; payload: unknown } | undefined,
): Record<string, unknown> {
  if (compact !== null) {
    return {
      trigger: "compact" as const,
      ...(compact === "idle" && { compactOrigin: "idle" as const }),
    };
  }
  if (boundary?.type === "background_task_finished") {
    return { trigger: "background_task" as const, triggerSeq: Number(triggerSeq) };
  }
  if (boundary?.type === "subagent_delivery") {
    return { trigger: "subagent" as const, triggerSeq: Number(triggerSeq) };
  }
  if (boundary?.type === "user_message") {
    // an automation's message (scheduled tasks spec §6), or an event automation's
    // (collaboration spec §4.6); display only
    const payload = boundary.payload as { schedule?: unknown; automationEvent?: unknown };
    if (payload.automationEvent !== undefined) {
      return { trigger: "automation_event" as const };
    }
    if (payload.schedule !== undefined) {
      return { trigger: "schedule" as const };
    }
  }
  return {};
}

/**
 * Transaction body for `RunWorker.appendRunStarted`: writes `run_started` under the conversation
 * row lock, with the model / effort switch in effect then.
 */
export async function appendRunStartedTx(
  host: RunWorkerHost,
  conversationId: string,
  run: RunStartRow,
  current: AgentDefinition,
  saved: AgentDefinition | undefined,
  compact: CompactOrigin | null,
): Promise<AppendRunStartedResult> {
  const t = host.db;
  if (await endedUnderLocks(t, conversationId, run.id)) {
    return { toSeq: undefined, agent: current, terminal: true };
  }
  const agent =
    saved !== undefined
      ? effectiveDefinition(saved, await readSelection(t, conversationId))
      : current;
  // a wake run's boundary is a finished background task (background Bash §3) or a sub-agent's
  // delivery (agent map spec §5.3), not a message
  // org-filter: conversationId is the claimed run's conversation under its row lock
  const boundary = await t
    .selectFrom("conversation_events")
    .select(["type", "payload"])
    .where("conversation_id", "=", conversationId)
    .where("seq", "=", run.trigger_seq)
    .executeTakeFirst();
  const [ev] = await host.eventLog.appendIn(conversationId, [
    {
      type: "run_started",
      runId: run.id,
      idemKey: `run_started:${run.id}`,
      payload: {
        agentVersion: run.agent_version,
        model: agent.model,
        triggerAccountId: run.trigger_account_id,
        ...runStartedTriggerFields(run.trigger_seq, compact, boundary),
      },
    },
  ]);
  return { toSeq: ev?.seq, agent };
}

/** Transaction body for `RunWorker.fallBackIn`: null when the person switched again meanwhile. */
// org-filter: the conversation of the run this worker holds (kernel-written job id)
export async function fallBackInTx(
  host: RunWorkerHost,
  conversationId: string,
  runId: string,
  sel: Selection,
): Promise<ConversationEvent | null> {
  const t = host.db;
  // re-check under the row lock: a person who switched again since the read above wins
  await t
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!sameSelection(await readSelection(t, conversationId), sel)) return null;
  const [written] = await host.eventLog.appendIn(conversationId, [
    {
      type: "model_switched",
      runId,
      idemKey: `model_fallback:${runId}`,
      payload: { model: null, effort: null, byAccountId: null, reason: "unavailable" },
    },
  ]);
  await t
    .updateTable("conversations")
    .set({ selection: JSON.stringify(NO_SELECTION) })
    .where("id", "=", conversationId)
    .execute();
  return written ?? null;
}

/** Transaction body for `RunWorker.markRunning`: transitions only an active run within the fence. */
export async function markRunningTx(
  db: KernelSchemaDb,
  runId: string,
): Promise<{ started_at: Date | null } | undefined> {
  return db
    .updateTable("runs")
    .set({ status: "running", started_at: sql<Date>`COALESCE(started_at, now())` })
    .where("id", "=", runId)
    .where("status", "in", ["queued", "running"])
    .returning("started_at")
    .executeTakeFirst();
}

/**
 * Transitions a queued non-compaction run to `running`: writes `run_started`, records skills
 * catalog, run context, plugin context, and project knowledge, and marks the run row running.
 * Returns `{ terminal: true }` when a concurrent stop ended the run before it started.
 */
export async function startQueuedRun(
  host: RunWorkerHost,
  run: LoadedRunRow,
  conv: RunConversation,
  setup: RunSetup,
  state: ActiveRun,
): Promise<{ terminal: true } | { terminal: false; agent: AgentDefinition; startedAt: Date }> {
  const runId = run.id;
  const conversationId = conv.id;
  let agent = setup.agent;
  const direct = conv.kind === "chat" && (await isDirect(host.db, conv.org_id, conv.agent_id));

  if (!setup.existingStart) {
    await host.hooks?.beforeRunStarted?.(runId, conversationId);
    if (!direct && setup.saved !== undefined) {
      await fallBackIfUnavailable(host, conv.org_id, conversationId, runId, setup.saved);
    }
    const started = await host.appendRunStarted(conversationId, run, agent, setup.saved);
    // the status was read before the conversation lock: a stop that ended the run meanwhile
    // (a queued run's direct abort, an orphan abort) wins, and the run never starts
    if (started.terminal) return { terminal: true };
    agent = started.agent;
    const toSeq = started.toSeq;
    if (toSeq !== undefined) await host.eventLog.notify(conversationId, toSeq);
    // a return to an idle conversation (idle compaction spec S11): off the run's path, never
    // throws; this branch is a non-compact run's first start
    if (conv.kind === "chat") host.track(host.idleReturn.record(conv, runId));
  }

  // Skills catalog snapshot (ruling M17): written before the run is running, and again on a
  // crash retry (deduped by its idem key). Both records re-read the run under the conversation
  // and run row locks in their append transactions: a stop that ended it meanwhile (a retried
  // start reads `queued` before any lock) wins, nothing is appended after its end, and the run
  // never starts.
  const catalogged = await host.skillsCatalog.record(
    { orgId: conv.org_id, agentId: conv.agent_id, conversationId, runId, agent },
    { log: host.log },
  );
  if (!catalogged) return { terminal: true };

  // run context (spec §5): after the catalog, before the run is running, so before any
  // compaction and model call; a retried run start finds its event or no change
  const contexted = await host.runContext.record({
    orgId: conv.org_id,
    conversationId,
    runId,
    triggerSeq: Number(run.trigger_seq),
    agent,
    ...(setup.parent !== undefined && {
      subagent: {
        parentConversationId: setup.parent.conversationId,
        parentRunId: setup.parent.runId,
        name: setup.childName ?? agent.name,
      },
    }),
  });
  if (!contexted) return { terminal: true };

  // plugin context (memory plugin spec §6.1): after the run context, still before the run is
  // running; the providers are asked outside any transaction, a chat run only, so a stop may
  // end the run meanwhile: its append transaction re-reads the run under the locks
  const pluginContexted =
    direct ||
    (await host.pluginContext.record({
      orgId: conv.org_id,
      conversationId,
      runId,
      agentId: conv.agent_id,
      agentName: agent.name,
      ownerAccountId: conv.account_id,
      // only a chat run asks the providers
      ownerName: conv.kind === "chat" ? await accountName(host.db, conv.account_id) : "",
      triggerAccountId: run.trigger_account_id,
      source: conv.source,
      role: setup.role,
      kind: conv.kind,
      toolKeysByPlugin: () => pluginToolKeys(host, conv, agent),
      // the run's own abort watch starts with its execution below: until then, the shutdown
      signal: state.shutdown.signal,
    }));
  if (!pluginContexted) return { terminal: true };

  // project knowledge (project root spec §4.4): a conversation bound to a project reads its
  // AGENTS.md and skills on the device before the first model call, outside any transaction;
  // a free one reads nothing, a sub-agent copies its root's latest snapshot. Its append
  // re-reads the run under the locks, as above.
  const projectRead = await host.projectKnowledge.record({
    orgId: conv.org_id,
    conversationId,
    runId,
    kind: conv.kind,
    // a sub-agent copies its root's snapshot: it works in the root's project
    ...(setup.parent !== undefined && { rootConversationId: setup.parent.rootConversationId }),
    signal: state.shutdown.signal,
  });
  if (!projectRead) return { terminal: true };

  await host.hooks?.beforeRunning?.(runId, conversationId);
  // never over a terminal status: a run finished meanwhile stays finished
  const updated = await host.markRunning(runId);
  if (updated === undefined) return { terminal: true };
  return { terminal: false, agent, startedAt: updated.started_at as Date };
}
