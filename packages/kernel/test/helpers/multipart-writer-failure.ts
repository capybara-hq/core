import { chai } from "vitest";

type History = {
  calls: readonly (readonly unknown[])[];
  invocationCallOrder: readonly number[];
  results: readonly { type: string }[];
  settledResults: readonly { type: string }[];
};

function complete(history: History, count: number) {
  return (
    history.calls.length === count &&
    history.results.length === count &&
    history.settledResults.length === count &&
    history.invocationCallOrder.length === count &&
    history.invocationCallOrder.every((n) => Number.isSafeInteger(n) && n > 0)
  );
}

function phase(history: History, index: number) {
  const result = history.results[index]?.type;
  const settled = history.settledResults[index]?.type;
  if (result === "throw" && settled === "rejected") return "throw";
  if (result === "return") {
    if (settled === "fulfilled" || settled === "rejected" || settled === "incomplete")
      return settled;
  }
  return "unknown";
}

// Snapshot only the spy's observation at assertion failure, never the transaction outcome.
function snapshot(claim: History, methods: History, terminals: Record<string, unknown>[]) {
  if (!complete(claim, 1) || !complete(methods, 3) || terminals.length !== 1) return "unknown";
  const [post, probe, cleanup] = methods.invocationCallOrder;
  const [attempt] = claim.invocationCallOrder;
  if (
    !post ||
    !probe ||
    !cleanup ||
    !attempt ||
    !(post < probe && probe < cleanup && cleanup < attempt) ||
    claim.calls[0]?.length !== 0 ||
    !["POST", "DELETE", "DELETE"].every(
      (method, i) => methods.calls[i]?.length === 1 && methods.calls[i]?.[0] === method,
    )
  )
    return "unknown";
  const claimed = terminals[0]?.claimed;
  if (typeof claimed !== "boolean") return "unknown";
  return `revalidate=${phase(methods, 2)} claim=${phase(claim, 0)} claimed=${claimed}`;
}

export function rethrowWriterFailure(
  error: unknown,
  claim: { mock: History },
  methods: { mock: History },
  terminals: Record<string, unknown>[],
): never {
  try {
    if (error instanceof chai.AssertionError)
      console.error(`writer assertion: ${snapshot(claim.mock, methods.mock, terminals)}`);
  } catch {
    // Neither a malformed diagnostic nor an unavailable output sink replaces the assertion.
  }
  throw error;
}
