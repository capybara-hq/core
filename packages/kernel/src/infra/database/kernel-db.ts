import { Inject, Injectable } from "@nestjs/common";
import type { Kysely, Transaction } from "kysely";
import { type KernelDatabase, type KernelSchemaDb, kernelDb } from "../../db/kernel-schema.js";
import { KERNEL_POOL } from "../tokens.js";
import { hasTransactionFence, TransactionHost } from "./transaction-host.js";

type View = Kysely<KernelDatabase>;

/** The Kysely query entry points services use; each resolves to the context transaction or the pool. */
const QUERY_METHODS = [
  "selectFrom",
  "selectNoFrom",
  "insertInto",
  "replaceInto",
  "updateTable",
  "deleteFrom",
  "mergeInto",
  "with",
  "withRecursive",
  "executeQuery",
] as const;

// Kysely creates a fresh schema view. Guard the view itself so helpers passed db.db and
// services using the forwarded methods observe the same rule. Reads can still use the pool.
const fencedWrites = Object.fromEntries(
  (["insertInto", "replaceInto", "updateTable", "deleteFrom", "mergeInto"] as const).map((name) => [
    name,
    {
      value: () => {
        throw new Error("A fenced run must write inside a transaction");
      },
    },
  ]),
);

type QueryMethod = (typeof QUERY_METHODS)[number];

// Declaration merging types the proxied query methods that are attached to the prototype below.
export interface KernelDb extends Pick<View, QueryMethod | "fn"> {}

/**
 * What services inject instead of a Kysely instance: every call resolves to the transaction of
 * the current async context (opened by `@Transactional()`), else to the pool; the `capybara`
 * schema view applies either way. No `trx` parameters are passed around.
 */
@Injectable()
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: types the prototype-attached query methods
export class KernelDb {
  constructor(
    // biome-ignore lint/suspicious/noExplicitAny: the pool carries no schema types
    @Inject(KERNEL_POOL) readonly pool: Kysely<any>,
    @Inject(TransactionHost) private readonly txHost: TransactionHost,
  ) {}

  /** The kernel-schema handle of the current context (transaction or pool). */
  get db(): View | Transaction<KernelDatabase> {
    const transaction = this.txHost.current();
    const view = kernelDb(transaction ?? this.pool);
    if (!transaction && hasTransactionFence()) Object.defineProperties(view, fencedWrites);
    return view;
  }
}

for (const name of QUERY_METHODS) {
  Object.defineProperty(KernelDb.prototype, name, {
    value(this: KernelDb, ...args: unknown[]) {
      return (this.db[name] as (...a: unknown[]) => unknown)(...args);
    },
  });
}
Object.defineProperty(KernelDb.prototype, "fn", {
  get(this: KernelDb) {
    return this.db.fn;
  },
});

/** Run a CLI migration backfill before the application and its transaction provider exist. */
export async function runMigrationBackfill(
  pool: View,
  backfill: (db: KernelSchemaDb) => Promise<void>,
): Promise<void> {
  await pool.transaction().execute((trx) => backfill(kernelDb(trx)));
}
