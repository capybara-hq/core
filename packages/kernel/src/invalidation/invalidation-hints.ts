import type { ExtensionContext, Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { afterCommit } from "../infra/database/after-commit.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import { Hint, type InvalidationTopic } from "./hints.js";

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
    const h = Hint.parse(hint);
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
   */
  publishAfterCommit(topics: readonly InvalidationTopic[], hint: Hint): void {
    const h = Hint.parse(hint);
    const list = [...topics];
    afterCommit(() => this.publish(list, h));
  }
}
