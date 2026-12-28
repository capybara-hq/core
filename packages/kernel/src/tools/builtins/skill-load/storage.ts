import { createHash } from "node:crypto";
import {
  type ObjectStore,
  SKILL_ENTRY_FILE,
  SKILLS_SANDBOX_ROOT,
  skillSandboxPath,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import type { SkillManifest } from "../../../db/kernel-schema.js";
import { ApiError } from "../../../errors.js";
import { SANDBOX_TOOL_NAMES } from "../../builtin-names.js";
import type { BuiltinCallContext } from "../../registry.js";
import type { PreparationSession } from "../sandbox/common.js";
import type { LoadedVersion, MarkerEntry } from "./types.js";

/**
 * Marker directory for skills copied into the sandbox (kernel-controlled: only the provider can
 * write to the skills root as root; skill names never start with `.`, so no collisions occur).
 * `skillsRoot`: the instance's skills root.
 */
export const skillsMarkerDir = (skillsRoot: string = SKILLS_SANDBOX_ROOT): string =>
  `${skillsRoot}/.capybara`;
/** {@link skillsMarkerDir} of an instance with the default roots. */
export const SKILLS_MARKER_DIR = skillsMarkerDir();
/** The marker file of one skill version. */
export const skillMarkerPath = (
  name: string,
  digest: string,
  skillsRoot: string = SKILLS_SANDBOX_ROOT,
): string => `${skillsMarkerDir(skillsRoot)}/${name}@${digest}.json`;

const MARKER_MAX_BYTES = 256 * 1024;
/** Maximum number of files listed in the result (the rest are summarized by count). */
const MAX_LISTED_FILES = 200;

const STORAGE_UNAVAILABLE_TEXT =
  "File storage is temporarily unavailable, so the skill's files cannot be read; retry later.";

export const integrityText = (name: string): string =>
  `Skill "${name}" failed an integrity check (its stored files do not match the uploaded package); ask an administrator to upload the skill again.`;

/** Parses a version's marker; a broken one counts as missing (the version is copied again). */
function parseMarker(data: Uint8Array): MarkerEntry | undefined {
  try {
    const r = JSON.parse(new TextDecoder().decode(data)) as unknown;
    if (r === null || typeof r !== "object" || Array.isArray(r)) return undefined;
    const e = r as Record<string, unknown>;
    if (typeof e.digest !== "string") return undefined;
    return {
      digest: e.digest,
      files: Array.isArray(e.files)
        ? e.files.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return undefined;
  }
}

/** Maps storage unavailability to a retryable tool error; rethrows all other errors as is. */
function storageError(e: unknown): unknown {
  if (e instanceof ApiError && e.code === "storage.unavailable") {
    return new ToolError(STORAGE_UNAVAILABLE_TEXT);
  }
  return e;
}

/** A stored skill file is missing or does not match its manifest entry (size, sha256). */
export class SkillIntegrityError extends Error {}

/**
 * Reads one skill file and checks it against its manifest entry (size and sha256). A missing or
 * mismatching object throws {@link SkillIntegrityError}; a storage error is rethrown as is
 * (`storage.unavailable` from the store). Shared with a person's skill invocation (phase D), the
 * skill file routes and the previewers' read grant. `keepBytes`: the whole object is still read
 * and hashed, but only its first `keepBytes` bytes are kept and returned (the result is shorter
 * than `file.size` when the file is longer).
 */
export async function readSkillFile(
  store: ObjectStore,
  key: string,
  file: SkillManifest["files"][number],
  opts: { signal?: AbortSignal; keepBytes?: number } = {},
): Promise<Uint8Array> {
  const { signal, keepBytes = Number.POSITIVE_INFINITY } = opts;
  const got = await store.get(key, signal && { signal });
  if (!got) throw new SkillIntegrityError(`${key} is missing`);
  const hash = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let n = 0;
  let kept = 0;
  const reader = got.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > file.size) throw new SkillIntegrityError(`${key} is larger than its manifest says`);
      hash.update(value);
      if (kept < keepBytes) {
        const part =
          kept + value.byteLength > keepBytes ? value.subarray(0, keepBytes - kept) : value;
        chunks.push(part);
        kept += part.byteLength;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (n !== file.size || hash.digest("hex") !== file.sha256) {
    throw new SkillIntegrityError(`${key} does not match its manifest`);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** {@link readSkillFile} for the model: integrity and storage failures become tool errors. */
export async function readVerified(
  store: ObjectStore,
  key: string,
  file: SkillManifest["files"][number],
  skill: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  try {
    return await readSkillFile(store, key, file, { signal });
  } catch (e) {
    if (e instanceof SkillIntegrityError) throw new ToolError(integrityText(skill));
    throw storageError(e);
  }
}

/**
 * Copies the skill version whole to `<skills root>/<name>@<digest>/` (skipped when its marker matches).
 * Every file is checked against the manifest before it is written; the marker is written last, so
 * a failure midway means the next call starts over.
 */
export async function copySkill(s: PreparationSession, v: LoadedVersion): Promise<void> {
  const { name } = v.entry;
  const markerPath = skillMarkerPath(name, v.digest, s.roots.skills);
  const m = await s.p.readFile(markerPath, { maxBytes: MARKER_MAX_BYTES, signal: s.signal });
  const cur = m && !m.truncated ? parseMarker(m.data) : undefined;
  if (cur?.digest === v.digest) return;
  for (const f of v.manifest.files) {
    const data =
      f.path === SKILL_ENTRY_FILE
        ? v.entryBytes
        : await readVerified(v.store, `${v.keyPrefix}${f.path}`, f, name, s.signal);
    await s.p.writeFile(skillSandboxPath(name, v.digest, f.path, s.roots.skills), data, s.signal);
  }
  const entry: MarkerEntry = { digest: v.digest, files: v.manifest.files.map((f) => f.path) };
  await s.p.writeFile(markerPath, new TextEncoder().encode(JSON.stringify(entry)), s.signal);
}

/** Whether any sandbox tool is available in this step (without one, copied files cannot be used). */
export const hasSandboxTools = (ctx: BuiltinCallContext): boolean =>
  (ctx.tools ?? []).some(
    (t) =>
      t.source.kind === "builtin" &&
      (SANDBOX_TOOL_NAMES as readonly string[]).includes(t.source.name),
  );

/** Formats the file list (at most {@link MAX_LISTED_FILES} lines). */
export function fileList(files: SkillManifest["files"]): string {
  const shown = files.slice(0, MAX_LISTED_FILES).map((f) => `- ${f.path} (${f.size} bytes)`);
  if (files.length > shown.length) shown.push(`- … and ${files.length - shown.length} more files`);
  return shown.join("\n");
}
