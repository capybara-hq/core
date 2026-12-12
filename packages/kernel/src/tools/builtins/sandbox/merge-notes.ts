import type { ExecWriteMerge } from "@capybara-hq/plugin-sdk";
import { clip } from "./text.js";

/** The most paths one merge note lists; the rest is counted ("… and N more"). */
export const MERGE_NOTE_MAX_PATHS = 10;
/** The longest path and merge error a merge note repeats. */
const MERGE_NOTE_PATH_CHARS = 300;
const MERGE_ERROR_CHARS = 500;
/** The most uncounted paths a note names as a number ("… and more than 100000 more" beyond). */
export const MERGE_NOTE_MAX_REST = 100_000;
/** Control and format characters a device's path or text may not bring into a note. */
const UNSAFE_NOTE_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/**
 * A device's path or text in a note: clipped, as a JSON string, so a `]` or a quote inside it can
 * never close the note and fake another one.
 */
const noteText = (s: string, max: number): string =>
  JSON.stringify(clip(s.replace(UNSAFE_NOTE_RE, "?"), max));

/** `paths` as one list, at most {@link MERGE_NOTE_MAX_PATHS}, the rest of `count` counted. */
function pathList(paths: readonly string[], count: number | undefined): string {
  const shown = paths.slice(0, MERGE_NOTE_MAX_PATHS).map((p) => noteText(p, MERGE_NOTE_PATH_CHARS));
  const rest = Math.max(count ?? 0, paths.length) - shown.length;
  if (rest > MERGE_NOTE_MAX_REST)
    return `${shown.join(", ")} … and more than ${MERGE_NOTE_MAX_REST} more`;
  return rest > 0 ? `${shown.join(", ")} … and ${rest} more` : shown.join(", ");
}

/**
 * What the command's sandboxed writes became on the computer (a device that merges a command's
 * writes from an overlay, #1556 e1): the paths it did not keep (protected paths such as a new
 * `.git`), the ones it did not merge because they changed on the computer meanwhile, and a merge
 * that failed closed. Without them the model would take what it saw inside the sandbox (an `ls`
 * after `git init`) for the computer's state. Lines for the model: in a `Bash` result's text, and
 * for a background command in its completion notice and in `TaskOutput` once it ended.
 */
export function mergeNotes(
  r: {
    [K in keyof ExecWriteMerge]?: ExecWriteMerge[K] | undefined;
  },
): string[] {
  const notes: string[] = [];
  if (r.mergeError !== undefined)
    notes.push(
      `[None of this command's file changes were kept on the computer: ${noteText(r.mergeError, MERGE_ERROR_CHARS)}. What the command saw inside the sandbox is not the computer's state; check before relying on it.]`,
    );
  if (r.dropped !== undefined && r.dropped.length > 0)
    notes.push(
      `[Not kept on the computer (protected paths): ${pathList(r.dropped, r.droppedCount)}. They existed only inside the sandbox while the command ran; create them outside the sandbox if they are needed.]`,
    );
  if (r.conflicts !== undefined && r.conflicts.length > 0)
    notes.push(
      `[Not merged, changed on the computer meanwhile: ${pathList(r.conflicts, r.conflictCount)}. The computer's version was kept; the command's version of each file is beside it as <name>.capybara-conflict-<random>.]`,
    );
  return notes;
}
