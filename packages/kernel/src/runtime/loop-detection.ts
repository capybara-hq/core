import { createHash } from "node:crypto";
import type { EventPayload } from "../conversations/events.js";
import { canonicalJson } from "../tools/canonical-json.js";

/** Digests only. No argument, provider id or output is copied into the checkpoint. */
export interface LoopFingerprint {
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

/** Pair a finished batch in model order, even if the tools completed out of order. */
export function fingerprintStep(
  assistant: EventPayload<"assistant_message">,
  results: readonly EventPayload<"tool_result">[],
): LoopFingerprint | null {
  if (assistant.stopReason !== "tool_use" || !results.length) return null;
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
    if (result.isError) failures.push([call.name, result.content]);
    // Include the successful operation so a series of different edits returning "ok"
    // still advances, even with the same commentary or a failing sibling.
    else successes.push([signature, result.content, result.loadedTools ?? [], result.media ?? []]);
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
    text: text ? digest(text) : null,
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
  if (repeats(settings.sameToolThreshold, "calls")) return "same_tool";

  const previous = history.at(-2);
  const count = 2 * settings.alternatingCycles;
  if (
    previous &&
    previous.calls !== last.calls &&
    history.length >= count &&
    history.slice(-count).every((s, i) => sameOperation(s, i % 2 === 0 ? previous : last))
  )
    return "alternating";
  return null;
}
