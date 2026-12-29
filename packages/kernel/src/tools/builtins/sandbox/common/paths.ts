import {
  type SandboxRoots,
  ToolError,
  validateSandboxPath,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import {
  ATTACHMENTS_ROOT,
  attachmentsDir,
  attachmentsRoot,
} from "../../../../sandbox/attachments-path.js";
import { clip } from "../text.js";
import type { SandboxSession } from "./types.js";

export { ATTACHMENTS_ROOT, attachmentsDir, attachmentsRoot };

/** Maximum attachment filename length in UTF-8 bytes (255-byte filesystem limit minus room for `-N` suffixes). */
export const ATTACHMENT_NAME_MAX_BYTES = 200;

/**
 * The root-independent checks of a path (`validateSandboxPathShape`: non-empty, absolute, no
 * control characters, no empty or `..` segments), run before the call enters its device, so
 * a malformed path never creates or resumes an instance; root membership is checked inside
 * ({@link checkPath}).
 */
export function checkPathShape(path: string, field = "path"): void {
  const errors = validateSandboxPathShape(path);
  if (errors.length > 0) {
    throw new ToolError(
      `Invalid ${field} "${clip(path, 200)}": ${errors.join("; ")}. Pass an absolute path under the workspace, skills or temporary files directory.`,
    );
  }
}

/**
 * Checks a path inside the instance with `roots` (`validateSandboxPath`: absolute, under one of its
 * roots); an invalid one throws an error the model can act on, naming the instance's roots.
 */
export function checkPath(path: string, roots: SandboxRoots, field = "path"): string {
  const errors = validateSandboxPath(path, roots);
  if (errors.length > 0) {
    throw new ToolError(
      `Invalid ${field} "${clip(path, 200)}": ${errors.join("; ")}. Pass an absolute path under ${roots.workspace}, ${roots.skills} or ${roots.tmp}.`,
    );
  }
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * A file tool's path, bounded by the operation's admitted scope: any clean absolute path passes
 * here (shape checks only; the review proposes a directory crossing for a path outside the scope,
 * and the device refuses one the scope does not cover, protected paths included).
 */
export function checkToolPath(path: string, field = "path"): string {
  checkPathShape(path, field);
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * The shape checks of a file tool's path before the call enters its device: an absolute path gets
 * {@link checkPathShape}; a relative one (resolved against the working root inside,
 * {@link resolveToolPath}) must not start with `~` (never expanded) and must pass the same shape
 * checks (no control characters, no empty or `..` segments).
 */
export function checkFilePathShape(path: string, field = "file_path"): void {
  if (path.startsWith("/")) {
    checkPathShape(path, field);
    return;
  }
  let errors: string[];
  if (path.startsWith("~")) {
    errors = ["~ is not expanded"];
  } else if (path === "" || path === ".") {
    errors = ["path must name a file"];
  } else {
    errors = validateSandboxPathShape(`/${path}`);
  }
  if (errors.length > 0) {
    throw new ToolError(
      `Invalid ${field} "${clip(path, 200)}": ${errors.join("; ")}. Pass an absolute path, or a path relative to the working directory without '..' segments.`,
    );
  }
}

/**
 * A file tool's path made absolute: a relative path (shape-checked by {@link checkFilePathShape})
 * resolves against the session's working root, `.` segments dropped; an absolute one is kept.
 * The result still goes through {@link checkToolPath}.
 */
export function resolveToolPath(path: string, s: Pick<SandboxSession, "workingRoot">): string {
  if (path.startsWith("/")) return path;
  const segments = path.split("/").filter((seg) => seg !== "" && seg !== ".");
  if (segments.length === 0) return s.workingRoot;
  return `${s.workingRoot === "/" ? "" : s.workingRoot}/${segments.join("/")}`;
}

/** {@link checkToolPath} for a writing tool: the skills directory stays read-only either way. */
export function checkToolWritable(
  path: string,
  s: Pick<SandboxSession, "roots" | "workingRoot">,
): string {
  const p = checkToolPath(resolveToolPath(path, s), "file_path");
  if (p === s.roots.skills || p.startsWith(`${s.roots.skills}/`)) {
    throw new ToolError(
      `Path ${clip(p, 200)} is read-only (${s.roots.skills} holds skill files); pass another path instead.`,
    );
  }
  return p;
}

/** POSIX shell single-quote escaping. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

/** Split into stem and extension (extension at most 20 bytes; dotfiles have no extension). */
function splitExt(n: string): [string, string] {
  const dot = n.lastIndexOf(".");
  return dot > 0 && byteLength(n.slice(dot)) <= 20 ? [n.slice(0, dot), n.slice(dot)] : [n, ""];
}

/** Keep `stem + suffix + ext` within {@link ATTACHMENT_NAME_MAX_BYTES} bytes by truncating stem by code points. */
function fitName(stem: string, suffix: string, ext: string): string {
  const room = ATTACHMENT_NAME_MAX_BYTES - byteLength(suffix + ext);
  let out = "";
  let used = 0;
  for (const cp of stem) {
    const b = byteLength(cp);
    if (used + b > room) break;
    out += cp;
    used += b;
  }
  return out + suffix + ext;
}

/** Sanitize a filename into a single safe path segment (control chars, `/`, `\` -> `_`), preserving extension when truncating. */
function sanitizeName(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally stripping control characters
  const n = raw.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim();
  if (n === "" || n === "." || n === "..") return "attachment";
  if (byteLength(n) <= ATTACHMENT_NAME_MAX_BYTES) return n;
  const [stem, ext] = splitExt(n);
  return fitName(stem, "", ext);
}

/**
 * Deterministically assign sandbox filenames to attachments in order: sanitize into safe path
 * segments (<= {@link ATTACHMENT_NAME_MAX_BYTES} bytes), deduplicate against `used` and each other
 * using `-2`, `-3`, ... before the extension, falling back to `attachment-<first 8 chars of id>`
 * if still not a valid sandbox path.
 */
export function assignAttachmentNames(
  items: readonly { id: string; name: string }[],
  used: ReadonlySet<string>,
): Map<string, string> {
  const taken = new Set(used);
  const out = new Map<string, string>();
  for (const a of items) {
    let base = sanitizeName(a.name);
    if (validateSandboxPath(`${ATTACHMENTS_ROOT}/${base}`).length > 0) {
      base = `attachment-${a.id.slice(0, 8)}`;
    }
    let name = base;
    if (taken.has(name)) {
      const [stem, ext] = splitExt(base);
      for (let i = 2; taken.has(name); i++) name = fitName(stem, `-${i}`, ext);
    }
    taken.add(name);
    out.set(a.id, name);
  }
  return out;
}

/** Whether the read bytes look binary (a NUL byte in the first 8 KB). */
export function looksBinary(data: Uint8Array): boolean {
  return data.subarray(0, 8192).includes(0);
}
