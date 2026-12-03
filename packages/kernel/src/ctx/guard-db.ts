import {
  Command,
  ConnectionBuilder,
  ControlledTransactionBuilder,
  Kysely,
  TransactionBuilder,
} from "kysely";
import { isExtensionTransaction } from "../infra/database/extension-handoff.js";

/**
 * Protects the owned pool and records the underlying transactions used for durable effects.
 * Kysely methods use private fields, so they are always called on the underlying object.
 */
export function guardDb(
  db: Kysely<unknown>,
  plugin: string,
  transactions: WeakMap<object, Kysely<unknown>>,
): Kysely<unknown> {
  const guarded = new Proxy(db, {
    get(target, prop) {
      // Async disposal must never close an instance-owned pool.
      if (prop === "destroy" || prop === Symbol.asyncDispose) {
        return () => {
          throw new Error(
            `plugin ${plugin}: ctx.db.destroy() is not allowed; the kernel owns the connection pool`,
          );
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        guardValue(
          (value as (...a: unknown[]) => unknown).apply(target, args),
          plugin,
          transactions,
        );
    },
  });
  if (isExtensionTransaction(db)) transactions.set(guarded, db);
  return guarded;
}

/** Builders can return another database handle or pass one into a callback. */
const BUILDERS = [ConnectionBuilder, TransactionBuilder, ControlledTransactionBuilder, Command];

const isBuilder = (v: unknown): v is object => BUILDERS.some((B) => v instanceof B);

/** Wrap only values that can expose another database handle. */
function guardValue(
  v: unknown,
  plugin: string,
  transactions: WeakMap<object, Kysely<unknown>>,
): unknown {
  if (v instanceof Kysely) return guardDb(v as Kysely<unknown>, plugin, transactions);
  if (isBuilder(v)) return guardBuilder(v, plugin, transactions);
  return v;
}

/** Protect callback arguments, builder results and handles returned by promises. */
function guardBuilder<T extends object>(
  builder: T,
  plugin: string,
  transactions: WeakMap<object, Kysely<unknown>>,
): T {
  return new Proxy(builder, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const wrapped = args.map((a) =>
          typeof a === "function"
            ? (...cbArgs: unknown[]) =>
                (a as (...x: unknown[]) => unknown)(
                  ...cbArgs.map((c) => guardValue(c, plugin, transactions)),
                )
            : a,
        );
        const out = guardValue(
          (value as (...a: unknown[]) => unknown).apply(target, wrapped),
          plugin,
          transactions,
        );
        return out instanceof Promise
          ? out.then((r: unknown) => guardValue(r, plugin, transactions))
          : out;
      };
    },
  });
}
