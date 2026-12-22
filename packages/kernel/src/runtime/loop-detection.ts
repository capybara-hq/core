import { createHash } from "node:crypto";
import type { EventPayload } from "../conversations/events.js";
import { canonicalJson } from "../tools/canonical-json.js";

/** Digests only. No argument, provider id or output is copied into the checkpoint. */
export interface LoopFingerprint {
  /** An auxiliary call consumed this window, even when its verdict was unavailable. */
  checked?: true;
  calls: string;
  success: string | null;
  error: string | null;
  text: string | null;
}

interface Thresholds {
  sameToolThreshold: number;
  alternatingCycles: number;
  repeatedTextThreshold: number;
  repeatedErrorThreshold: number;
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

const NO_CALLS = digest([]);

/** Replace only references declared on this result. Unrelated ids may indicate progress. */
function resultEvidence(result: EventPayload<"tool_result">, hashes?: ReadonlyMap<string, string>) {
  let content = result.content;
  const output = result.outputId;
  if (output) content = content.replaceAll(output, "<output>");
  const media = (result.media ?? []).map(({ attachmentId, ...metadata }, i) => {
    content = content.replaceAll(attachmentId, `<attachment-${i}>`);
    return [metadata, hashes?.get(attachmentId) ?? null];
  });
  return [content, output ? (hashes?.get(output) ?? null) : null, result.loadedTools ?? [], media];
}

/** Pair a finished batch in model order, even if the tools completed out of order. */
export function fingerprintStep(
  assistant: EventPayload<"assistant_message">,
  results: readonly EventPayload<"tool_result">[],
  hashes?: ReadonlyMap<string, string>,
): LoopFingerprint | null {
  if (assistant.stopReason !== "tool_use") return null;
  const calls = assistant.content.filter((block) => block.type === "tool_call");
  if (calls.length !== results.length) return null;
  const byId = new Map(results.map((r) => [r.callId, r]));
  const successes: unknown[] = [];
  const failures: unknown[] = [];
  const signatures: string[] = [];
  for (const call of calls) {
    const result = byId.get(call.id);
    if (!result || result.step !== assistant.step) return null;
    byId.delete(call.id);
    const signature = digest([call.name, call.input]);
    signatures.push(signature);
    const evidence = resultEvidence(result, hashes);
    if (result.isError) failures.push([call.name, evidence]);
    // Include the successful operation so a series of different edits returning "ok"
    // still advances, even with the same commentary or a failing sibling.
    else successes.push([signature, evidence]);
  }
  const text = assistant.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  return {
    calls: digest(signatures),
    success: successes.length ? digest(successes) : null,
    error: failures.length ? digest(failures) : null,
    // Empty tool_use replies can keep a run alive without taking any action. Count
    // these as repeated empty replies, never as repeated tool calls.
    text: text || !calls.length ? digest(text) : null,
  };
}

function sameOperation(a: LoopFingerprint, b: LoopFingerprint): boolean {
  return a.calls === b.calls && a.success === b.success;
}

/** The caller supplies a contiguous suffix since the last human input or continuation. */
export function detectLoop(
  history: readonly LoopFingerprint[],
  settings: Thresholds,
): string | null {
  const last = history.at(-1);
  if (!last) return null;
  const repeats = (count: number, field: keyof LoopFingerprint) =>
    last[field] !== null &&
    history.length >= count &&
    history.slice(-count).every((s) => s[field] === last[field] && s.success === last.success);

  if (repeats(settings.repeatedErrorThreshold, "error")) return "repeated_error";
  if (repeats(settings.repeatedTextThreshold, "text")) return "repeated_text";
  if (last.calls === NO_CALLS) return null;
  if (repeats(settings.sameToolThreshold, "calls")) return "same_tool";

  const previous = history.at(-2);
  const count = 2 * settings.alternatingCycles;
  if (
    previous &&
    previous.calls !== NO_CALLS &&
    previous.calls !== last.calls &&
    history.length >= count &&
    history.slice(-count).every((s, i) => sameOperation(s, i % 2 === 0 ? previous : last))
  )
    return "alternating";
  return null;
}
