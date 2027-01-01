import type { KyselyPlugin, OperationNode } from "kysely";
import { RawNode, SelectQueryNode } from "kysely";
import { hasTransactionFence } from "./transaction-fence.js";

/** A revoked execution must never write its own terminal failure. */
export class ExecutionRevoked extends Error {
  constructor() {
    super("execution revoked");
  }
}

// Raw statements have no typed DML nodes. Only admit a single read, including read-only CTEs.
// The compiled check also sees SQL assembled from nested raw fragments.
// This lexical check can reject reads containing write keywords in comments or literals.
// It cannot detect side effects inside functions called by a SELECT. Those need a transaction.
function readSql(text: string): boolean {
  return (
    /^\s*(select|with|values|show)\b/i.test(text) &&
    !/;\s*\S|\b(insert|update|delete|merge|into|truncate)\b/i.test(text)
  );
}

function readNode(node: OperationNode): boolean {
  if (RawNode.is(node)) return readSql(node.sqlFragments.join(" "));
  if (!SelectQueryNode.is(node)) return false;
  return node.with?.expressions.every((cte) => readNode(cte.expression)) ?? true;
}

/** Install on every pool view, even one captured before entering the run. */
export const runWriteFence: KyselyPlugin = {
  transformQuery({ node }) {
    if (hasTransactionFence() && !readNode(node)) throw new ExecutionRevoked();
    return node;
  },
  async transformResult({ result }) {
    return result;
  },
};

/** Kysely skips transformQuery for precompiled statements passed to executeQuery. */
export function checkStandaloneQuery(text: string): void {
  if (hasTransactionFence() && !readSql(text)) throw new ExecutionRevoked();
}
