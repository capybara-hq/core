import type { ExtensionContext, Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { afterCommit } from "../infra/database/after-commit.js";
import { currentStore } from "../infra/database/transaction-host.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { allowsHint, Hint, type HintKind, type InvalidationTopic } from "./hints.js";

function validateHint(topics: readonly InvalidationTopic[], hint: Hint): Hint {
  const parsed = Hint.parse(hint);
  if (topics.some((topic) => !allowsHint(topic, parsed)))
    throw new Error("Conversation state requires an account topic");
  return parsed;
}

/**
 * Publishes account invalidation hints on the kernel bus (account invalidation stream spec §4).
 * A hint is harmless to lose (the web's `live` freshness converges anyway), so it is an
 * after-commit side effect, never an outbox row: {@link publishAfterCommit} is what a writer calls
 * inside its transaction; a rollback publishes nothing. Topics come from the builders in
 * `hints.ts` and the row the writer already holds. A publish failure is logged and swallowed.
 * Without a bus (the Redis-free CLI contexts: `openKernelCli` with `redis: false`,
 * `KernelCliModule.overPool`) publishing is a no-op: nobody there holds a stream.
 */
@Injectable()
export class InvalidationHints {
  /**
   * The hints a live transaction owes, by kind (the topics a union): the first
   * {@link publishAfterCommit} in a transaction queues the one after-commit hook that publishes
   * them. Keyed weakly by the transaction's store, so an entry lives exactly as long as its
   * transaction; never shared between transactions, requests or replicas.
   */
  private readonly owed = new WeakMap<object, Map<HintKind, Set<InvalidationTopic>>>();

  constructor(
    // Optional: the Redis-free CLI has no bus; a hint is harmless to lose, so there it is skipped
    @Optional()
    @Inject(KERNEL_BUS)
    private readonly bus: Pick<ExtensionContext["bus"], "publish"> | undefined,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn">,
  ) {}

  /**
   * Publishes `hint` on every topic now. The hint is validated first (kind only: an extra field
   * throws, a programming error); bus failures are logged and never thrown.
   */
  async publish(topics: readonly InvalidationTopic[], hint: Hint): Promise<void> {
    const h = validateHint(topics, hint);
    const bus = this.bus;
    if (bus === undefined) return;
    const unique = [...new Set(topics)];
    await Promise.all(
      unique.map(async (topic) => {
        try {
          await bus.publish(topic, { kind: h.kind });
        } catch (err) {
          this.log.warn("invalidation hint publish failed", { topic, kind: h.kind, err });
        }
      }),
    );
  }

  /**
   * Publishes `hint` after the root transaction commits (at once outside a transaction); a
   * rollback drops it. The hint is validated now, so a bad hint fails the caller, not the hook.
   * Calls in one transaction coalesce: after the commit each kind is published once on the union
   * of its topics, so a bulk writer (a loop of rows) sends one hint per topic, not one per row.
   */
  publishAfterCommit(topics: readonly InvalidationTopic[], hint: Hint): void {
    const h = validateHint(topics, hint);
    const store = currentStore();
    if (store === undefined) {
      const list = [...topics];
      afterCommit(() => this.publish(list, h));
      return;
    }
    let byKind = this.owed.get(store);
    if (byKind === undefined) {
      const owed = new Map<HintKind, Set<InvalidationTopic>>();
      byKind = owed;
      this.owed.set(store, owed);
      afterCommit(async () => {
        this.owed.delete(store);
        // kinds in the order the transaction first owed them
        for (const [kind, set] of owed) await this.publish([...set], { kind });
      });
    }
    let set = byKind.get(h.kind);
    if (set === undefined) {
      set = new Set();
      byKind.set(h.kind, set);
    }
    for (const t of topics) set.add(t);
  }
}
