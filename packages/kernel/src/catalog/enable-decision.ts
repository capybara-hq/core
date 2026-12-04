import { AsyncLocalStorage } from "node:async_hooks";
import type { EnableTarget } from "./enable-targets.js";

/**
 * The org admin's approval of one enable request while it calls the target's switch writer
 * (org-usable spec "Members and guests": the decision commits with the switch write). The writer
 * settles the org's pending requests for the target in its own transaction
 * (`settleEnableRequests`); with a decision in scope that settlement re-checks the decided
 * request is still pending under a row lock and approves it there, so a concurrent reject or a
 * second approval can never leave the target on with another outcome recorded. Scoped to one
 * call chain (AsyncLocalStorage), never shared between requests or replicas.
 */
export interface EnableDecision {
  orgId: string;
  requestId: string;
  target: EnableTarget;
  actor: string;
  actorTokenId?: string | undefined;
  auditDetail?: Record<string, unknown> | undefined;
  /** Set by the settlement that approved the request. */
  approved: boolean;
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
