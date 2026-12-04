import { AsyncLocalStorage } from "node:async_hooks";
import type { EnableTarget } from "./enable-targets.js";

/**
 * The org admin's approval of one enable request while it calls the target's switch writer
 * (org-usable spec "Members and guests": the decision commits with the switch write). The writer
 * settles the org's pending requests for the target in its own transaction
 * (`settleEnableRequests`); with a decision in scope that settlement re-checks the decided
 * request is still pending under a row lock and decides it there, so a concurrent reject or a
 * second approval can never leave the target on with another outcome recorded. The caller reads
 * the committed row afterwards (a rolled-back write leaves it pending). Scoped to one call chain
 * (AsyncLocalStorage), never shared between requests or replicas; job and bus boundaries clear it
 * ({@link withoutEnableDecision}).
 */
export interface EnableDecision {
  orgId: string;
  requestId: string;
  target: EnableTarget;
  actor: string;
  actorTokenId?: string | undefined;
  auditDetail?: Record<string, unknown> | undefined;
  /**
   * Set when a settlement decided the request in the writer's transaction. Only meaningful with
   * the committed row: a rolled-back transaction leaves the row pending whatever this says.
   */
  settled?: boolean;
}

const storage = new AsyncLocalStorage<EnableDecision>();

/** Runs `fn` (the switch writer call) with `decision` in scope. */
export function withEnableDecision<T>(decision: EnableDecision, fn: () => Promise<T>): Promise<T> {
  return storage.run(decision, fn);
}

/** The approval in scope, if any. */
export function currentEnableDecision(): EnableDecision | undefined {
  return storage.getStore();
}

/**
 * Runs `fn` with no approval in scope: work that outlives or is detached from the call that
 * started it (a queue job, a bus delivery) never settles a request as an admin's decision.
 */
export function withoutEnableDecision<T>(fn: () => T): T {
  return storage.exit(fn);
}
