import type { Transaction } from "kysely";

/** A live transaction from this extension's ctx.db. */
// biome-ignore lint/suspicious/noExplicitAny: transactions may use any extension schema
export type ExtensionTransaction = Transaction<any>;

export interface DurableEffectOptions {
  /** Stable within the effect kind, extension and org. Reuse it only for the same intent. */
  idempotencyKey: string;
  tx?: ExtensionTransaction;
}

export type StagedEffectOptions = DurableEffectOptions & { tx: ExtensionTransaction };
export type DirectEffectOptions = DurableEffectOptions & { tx?: undefined };

export interface StagedExtensionEffect {
  idempotencyKey: string;
  status: "staged";
}

export type ExtensionOutboxEffect =
  | {
      kind: "queue";
      orgId: string;
      queue: string;
      data: unknown;
      /** An absolute time in ISO 8601 format. */
      runAt?: string;
    }
  | {
      kind: "inbox.resolve";
      orgId: string;
      accountId: string;
      postKey: string;
    };

export interface ExtensionOutbox {
  add(effect: ExtensionOutboxEffect, options: StagedEffectOptions): Promise<StagedExtensionEffect>;
  add(effect: ExtensionOutboxEffect, options: DirectEffectOptions): Promise<void>;
}
