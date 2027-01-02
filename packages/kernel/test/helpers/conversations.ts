// biome-ignore-all lint/suspicious/noExplicitAny: test pools carry no schema types
/**
 * The conversations providers over a test's own Kysely, for tests without a running kernel
 * (unit tests that need a few providers without an application). Handles built for the same
 * Kysely object (or for its `legacyDbFor` view) share one `TransactionHost`, so the legacy code a
 * test drives and the event log it appends through share their transactions.
 */

import type { Kysely } from "kysely";
import type { AgentLookup } from "../../src/agents/agent-lookup.js";
import { AgentTemplatesService } from "../../src/agents/templates.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { AttachmentsService } from "../../src/conversations/attachments.service.js";
import {
  ConversationsService,
  type RunControl,
} from "../../src/conversations/conversations.service.js";
import { type EventBus, EventLog } from "../../src/conversations/event-log.js";
import type { LogContentBlock } from "../../src/conversations/events.js";
import { ConversationQueue } from "../../src/conversations/queue.service.js";
import { ApiError, errorBody } from "../../src/errors.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger, type KernelLogger } from "../../src/log.js";
import type { SkillInvoker } from "../../src/skills/invoke.js";
import { ceilingWritesOver, handlesFor, NO_PUSH } from "./identity.js";

export { legacyDbFor } from "./identity.js";

const quiet = createLogger("error", { write: () => {} });

/**
 * The event log over a test's pool and bus. An append to a conversation with a channel target owes
 * its IM delivery through `outbox` (default: one with no fast path, so the row stays in PG).
 */
export function eventLogFor(
  raw: Kysely<any>,
  bus: EventBus,
  outbox?: Pick<OutboxService, "add">,
): EventLog {
  const h = handlesFor(raw);
  return new EventLog(
    h.db,
    bus,
    quiet,
    outbox ?? new OutboxService(h.txHost, h.db, async () => {}),
    h.txHost,
    NO_PUSH,
  );
}

/** The agent templates over a test's pool. */
export function agentTemplatesFor(raw: Kysely<any>): AgentTemplatesService {
  return new AgentTemplatesService(handlesFor(raw).db);
}

/** The attachments service over a test's pool (none: a service that must not touch the database). */
export function attachmentsFor(d: {
  db?: Kysely<any>;
  storage: ConstructorParameters<typeof AttachmentsService>[1];
  config: () => KernelConfig;
  canAccessConversation: (
    orgId: string,
    conversationId: string,
    viewer: string,
  ) => Promise<boolean>;
  log: Pick<KernelLogger, "info" | "warn">;
  cache?: ConstructorParameters<typeof AttachmentsService>[6] | undefined;
}): AttachmentsService {
  const h = d.db === undefined ? undefined : handlesFor(d.db);
  return new AttachmentsService(
    h?.db ?? ({} as never),
    d.storage,
    { get: d.config },
    { isAccessible: d.canAccessConversation },
    d.log,
    h?.txHost ?? ({} as never),
    d.cache ?? { get: async () => undefined, set: async () => {} },
  );
}

/** The database handles a hand-built service runs on: a test pool's, or the kernel app's. */
export interface DbHandles {
  db: KernelDb;
  txHost: TransactionHost;
}

/** A run control that starts and stops nothing (the old optional `runs` left out). */
const noRuns: RunControl = {
  ensureRunAfterCommit: async () => {},
  oweEnsureRun: async () => true,
  wakeHeldTree: async () => {},
  oweHeldTreeIn: async () => {},
  resumeIn: async () => "not-waiting",
  oweStopDeletedTree: async () => true,
  abortIfOrphaned: async () => false,
  abortQueued: async () => false,
  abortWaiting: async () => false,
  requestAbort: async () => {},
  startCompaction: async () => "",
  stopTree: async () => 0,
};

/**
 * A conversations service over test doubles: what is left out refuses (`readResources`,
 * `bindFiles`, `invoker`, the model `providers`) or does nothing (`runs`); conversations are
 * created unbound (no device).
 */
export function conversationsFor(
  h: DbHandles,
  d: {
    eventLog: EventLog;
    agents: Pick<AgentLookup, "get">;
    runs?: RunControl;
    bindFiles?: (
      orgId: string,
      conversationId: string,
      accountId: string,
      ids: readonly string[],
    ) => Promise<LogContentBlock[]>;
    invoker?: Pick<SkillInvoker, "prepare">;
  },
): ConversationsService {
  const refuse = (what: string) => () => {
    throw new Error(`${what} is not available in this test`);
  };
  // Tests that only expire a conversation need no agent lookup.
  const get: AgentLookup["get"] = (...args) => d.agents.get(...args);
  const invoker = d.invoker;
  return new ConversationsService(
    {
      preflightInitial: refuse("permission preflight"),
      initialize: refuse("permission initialization"),
      lockInitial: async () => {},
      defaultProfile: async () => "approve-for-me",
    },
    h.db,
    d.eventLog,
    { lockAndAuthorize: refuse("organization lock"), precheck: refuse("membership") },
    { get, forConversation: get },
    { isAccessible: async () => true },
    d.runs ?? noRuns,
    { resolve: refuse("providers"), list: refuse("providers") },
    { readResources: refuse("readResources") },
    {
      attachForMessage: d.bindFiles ?? refuse("bindFiles"),
      labelsFor: async () => new Map(),
      checkMessageFileCount: () => {},
    },
    { prepare: invoker ? (a) => invoker.prepare(a) : refuse("invoker") },
    { stopTree: async () => {} },
    // no sandbox provider here: new conversations stay unbound
    { forNew: async () => null },
    // unbound conversations have no project to bind
    {
      resolveForBinding: refuse("resolveForBinding"),
    },
    // ... nor project files to check
    { statAll: refuse("statAll") },
    // no runs here: a message skips no question
    { skipPendingIn: async () => ({ records: [], toSeq: null }) },
    { skipNetworkIn: async () => ({ records: [], seqs: new Map() }) },
    { emit: async () => {} },
    h.txHost,
    ceilingWritesOver(h),
    { invalidate: async () => {} },
    // owed share snapshot deletions are dropped here
    { add: async () => true },
    // no connectors here: a message naming one refuses
    { resolveForMessage: refuse("resolveForMessage") },
    // no conversation targets here: no external conversation is served
    { serves: async () => false, providersFor: async () => ({ providers: [], failed: new Set() }) },
    // no external conversations here: no request items to resolve
    { resolveKernelItems: async () => {} },
    { resolve: async () => [] },
    { scope: refuse("location scope"), validatePick: refuse("location validation") },
    { get: () => ({ directChat: false }) },
  );
}

/** The queue over a hand-built conversations service. */
export function queueFor(
  h: DbHandles,
  d: { eventLog: EventLog; conversations: ConversationsService; runs?: RunControl },
): ConversationQueue {
  return new ConversationQueue(h.db, d.eventLog, d.conversations, d.runs ?? noRuns, h.txHost);
}

/** An HTTP-like answer of {@link seedQueued}, so tests read it as they read an `inject` response. */
export interface SeededQueued {
  statusCode: number;
  body: string;
  json(): any;
}

/**
 * Puts a leftover item into the conversation queue through the service: no route queues any more,
 * so tests of the leftover routes and of the dispatcher seed rows this way. Answers 201 / 200, or
 * the error's status and envelope.
 */
export async function seedQueued(
  app: { get<T>(token: abstract new (...args: never[]) => T): T },
  orgId: string,
  conversationId: string,
  accountId: string,
  input: Parameters<ConversationQueue["add"]>[3],
): Promise<SeededQueued> {
  const answer = (statusCode: number, value: unknown): SeededQueued => ({
    statusCode,
    body: JSON.stringify(value),
    json: () => JSON.parse(JSON.stringify(value)),
  });
  try {
    const out = await withOrgScope(orgId, () =>
      app.get(ConversationQueue).add(orgId, conversationId, accountId, input),
    );
    return answer(out.created ? 201 : 200, {
      item: out.item,
      ...(out.event !== undefined && { event: out.event }),
    });
  } catch (e) {
    if (e instanceof ApiError) return answer(e.status, errorBody(e.code, e.message, e.details));
    throw e;
  }
}
