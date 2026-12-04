import { Global, Inject, Injectable, Module } from "@nestjs/common";
import type { KernelLogger } from "../../log.js";
import { KERNEL_LOGGER } from "../tokens.js";

/**
 * The kernel's in-process domain events (nest kernel spec §3b): a domain announces what happened,
 * and another domain reacts without the first depending on it. Same-process only, so only for
 * notifications that may be lost and are re-derived elsewhere; anything that must reach every
 * replica goes over the kernel bus (`KERNEL_BUS`).
 */
export interface KernelEventMap {
  /**
   * An organization was soft-deleted (after the commit). Channel connections drop their long
   * connections (the connection reads also filter deleted orgs, so a lost event only delays it).
   */
  "org.deleted": { orgId: string };
  /**
   * An organization disabled an extension (after the commit). Its channel connections in the org
   * drop their long connections at once (the supervisor's periodic re-check is the fallback).
   */
  "extension.org-disabled": { orgId: string; plugin: string };
  /** A committed catalog write may have removed access through an org's dependency graph. */
  "catalog.org-intent-changed": { orgId?: string };
  /**
   * A person decided a tool call approval (after the commit, exactly once: only the decision that
   * changed it from pending). The decision's transaction resumed the run and, for a conversation
   * with a channel target, owed the IM delivery that updates the card (with its `approval_decided`
   * append); the event itself is only the decision's announcement.
   */
  "approval.decided": {
    id: string;
    orgId: string;
    conversationId: string;
    runId: string;
    /** `skipped`: a network ask closed by the run's starter's message (network ask-to-allow §6.7). */
    status: "approved" | "denied" | "skipped";
  };
  /**
   * A person answered a tool call's input request, or skipped it with a message (after the commit,
   * exactly once). The same transaction contract as `approval.decided`.
   */
  "question.answered": {
    id: string;
    orgId: string;
    conversationId: string;
    runId: string;
    /**
     * `skipped`: the run's starter sent a message instead (reply-while-question spec §6.3);
     * `woken`: a watched wait's watcher settled it (browser long waits spec §5.3).
     */
    outcome: "answered" | "skipped" | "woken";
  };
  /**
   * A run started executing on this replica (its first start, a resume, or a takeover after a
   * stall), after it took the conversation lock and an org quota slot. The channel outbound
   * enqueues the conversation's IM delivery at once (a hint: the run's appends owe it, transactional
   * outbox spec §8.1).
   */
  "run.started": { conversationId: string; runId: string };
  /**
   * The `run-orphan-check` failed an orphaned run (after the commit): the waits stop its active
   * fork sub-agent at once (background sub-agents keep running, agent map spec §5.4). A lost event
   * is repaired by the `stop-tree` job the run's terminal transaction owed.
   */
  "run.orphaned": { runId: string };
  /**
   * A sub-agent's `subagent_delivery` was appended to its parent conversation (after the commit;
   * `SubagentDeliveries`). Waking an idle parent follows it; a lost event is re-derived by the
   * next `ensureRun` (a message, the end of a run, a page opening).
   */
  "subagent.delivered": { orgId: string; conversationId: string };
  /**
   * A background task of the conversation finished (after the commit of its
   * `background_task_finished` event). `BackgroundWake` asks the run queue for a wake run; a lost
   * event is re-derived by the next `ensureRun` (a message, the end of a run, a page opening).
   */
  "background_task.finished": { orgId: string; conversationId: string };
}

/** The payload's id for the failure log (`approvalId` / `questionId`, as the old hooks logged). */
function idFields<K extends keyof KernelEventMap>(
  event: K,
  payload: KernelEventMap[K],
): Record<string, string> {
  const id = (payload as { id?: unknown }).id;
  if (typeof id !== "string") return {};
  if (event === "approval.decided") return { approvalId: id };
  if (event === "question.answered") return { questionId: id };
  return { id };
}

type Handler<K extends keyof KernelEventMap> = (payload: KernelEventMap[K]) => Promise<void> | void;

/** Typed in-process event emitter; handlers run in order, a failing one is logged and skipped. */
@Injectable()
export class KernelEvents {
  private readonly handlers = new Map<keyof KernelEventMap, Handler<never>[]>();

  constructor(@Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">) {}

  /** Subscribes; returns the unsubscribe function. */
  on<K extends keyof KernelEventMap>(event: K, handler: Handler<K>): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler as Handler<never>);
    this.handlers.set(event, list);
    return () => {
      const at = list.indexOf(handler as Handler<never>);
      if (at >= 0) list.splice(at, 1);
    };
  }

  /** Runs every handler of `event` and waits for them. */
  async emit<K extends keyof KernelEventMap>(event: K, payload: KernelEventMap[K]): Promise<void> {
    for (const h of [...(this.handlers.get(event) ?? [])]) {
      try {
        await (h as Handler<K>)(payload);
      } catch (err) {
        this.log.warn("kernel event handler failed", { event, ...idFields(event, payload), err });
      }
    }
  }
}

/** Global: the one {@link KernelEvents}. */
@Global()
@Module({ providers: [KernelEvents], exports: [KernelEvents] })
export class KernelEventsModule {}
