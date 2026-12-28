import type { ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../linked-signal.js";

/** Generator return queues behind a pending next. Interrupt the isolated call before joining it. */
export function interruptibleStream(
  signal: AbortSignal,
  open: (signal: AbortSignal) => AsyncIterable<ModelStreamEvent>,
): AsyncIterable<ModelStreamEvent> {
  return {
    [Symbol.asyncIterator]() {
      const link = linkSignals([signal]);
      const source = open(link.signal)[Symbol.asyncIterator]();
      return {
        async next() {
          try {
            const next = await source.next();
            if (next.done) link.dispose();
            return next;
          } catch (error) {
            link.dispose();
            throw error;
          }
        },
        async return() {
          link.abort();
          await source.return?.();
          return { done: true as const, value: undefined };
        },
        async throw(error: unknown) {
          link.abort();
          await source.return?.();
          throw error;
        },
      };
    },
  };
}
