/**
 * The macOS write rules as data, evaluated in this process (device model simplification design,
 * §6.1): Linux runs each sandboxed command on an overlay (`linux-overlay.ts`) and merges into the
 * machine only what these rules let a command write on macOS. Both platforms take the rules from
 * one function, {@link writeRuleParts}, so they cannot drift:
 *
 * - every write deny of `runtimeConfig` (the protected paths, each with what lies beneath it, and
 *   the protected-name globs, compiled the way sandbox-runtime renders them for Seatbelt, with the
 *   optional `/…` tail of a deny);
 * - then the ordered git rules (`gitWriteRules`), last match wins, each for its operations and
 *   vnode type, as Seatbelt applies them.
 *
 * The deny list counts as a write deny too. Operations: `create` (a new file, directory or link;
 * the far end of a rename), `write` (new contents of an existing file) and `unlink` (a removal;
 * the near end of a rename). Seatbelt's `file-write*` covers all three.
 */

import { denyGlobRegex } from "@anthropic-ai/sandbox-runtime/dist/sandbox/glob-pattern.js";
import { coveredBy, type FixedRules } from "../rules/fixed.js";
import { type SeatbeltWriteRule, writeRuleParts } from "./runtime-config.js";

export type WriteOp = "create" | "write" | "unlink";
export type WriteKind = "file" | "directory" | "symlink";

interface CompiledRule {
  allow: boolean;
  /** undefined: every operation (`file-write*`). */
  ops?: ReadonlySet<WriteOp>;
  re: RegExp;
  kind?: WriteKind;
}

const hasGlob = (p: string) => /[*?[]/.test(p);

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A glob deny of `writable` root `anchor` as Seatbelt gets it: the anchor literal, the rest
 * through sandbox-runtime's own deny compiler (a trailing `/**` stripped first).
 */
function denyGlob(pattern: string, anchor: string): RegExp {
  const stripped = pattern.replace(/\/\*\*$/, "");
  const tail = stripped.slice(anchor.length);
  return new RegExp(`^${escapeRegex(anchor)}${denyGlobRegex(tail).slice(1)}`);
}

function compileRule(rule: SeatbeltWriteRule): CompiledRule {
  const ops = rule.operations.includes("file-write*")
    ? undefined
    : new Set<WriteOp>(
        rule.operations.map((o) => (o === "file-write-create" ? "create" : "unlink")),
      );
  let kind: WriteKind | undefined;
  if (rule.vnodeType === "DIRECTORY") kind = "directory";
  else if (rule.vnodeType === "SYMLINK") kind = "symlink";
  return {
    allow: rule.action === "allow",
    ...(ops ? { ops } : {}),
    re: new RegExp(rule.regex),
    ...(kind ? { kind } : {}),
  };
}

/** The write rules of one command over its writable places, as this process evaluates them. */
export class WritePolicy {
  private readonly literals: string[];
  private readonly globs: RegExp[];
  private readonly rules: CompiledRule[];

  /**
   * `writable`: every place the command may write (its overlay roots and its temporary directory
   * and sandbox home), as `runtimeConfig` lists them. `anyCase`: git names in any case.
   */
  constructor(writable: readonly string[], f: FixedRules, anyCase: boolean) {
    const parts = writeRuleParts(writable, f, anyCase);
    this.literals = [...parts.denyWrite.filter((p) => !hasGlob(p)), ...f.denyRead];
    this.globs = parts.denyWrite.filter(hasGlob).map((p) => {
      const anchor = writable
        .filter((w) => p.startsWith(`${w}/`))
        .sort((a, b) => b.length - a.length)[0];
      return denyGlob(p, anchor ?? "");
    });
    this.rules = parts.writeRegexRules.map(compileRule);
  }

  /** Whether macOS would let a command do `op` on a `kind` at `path` (absolute, inside a root). */
  allows(path: string, op: WriteOp, kind: WriteKind): boolean {
    let allowed = !coveredBy(path, this.literals) && !this.globs.some((re) => re.test(path));
    for (const r of this.rules) {
      if (r.ops && !r.ops.has(op)) continue;
      if (r.kind && r.kind !== kind) continue;
      if (r.re.test(path)) allowed = r.allow;
    }
    return allowed;
  }
}

/**
 * Whether a link the command made at `path` to `target` (as written) reaches into a `.git` or a
 * bare `*.git` directory, or into one of `unvetted` (the command's temporary directory and sandbox
 * home, which it writes directly): a repository planted there would be honoured through the link.
 * The target is resolved lexically against the link's directory.
 */
export function linkReachesUnvetted(
  path: string,
  target: string,
  unvetted: readonly string[],
  anyCase: boolean,
): boolean {
  const parts = (target.startsWith("/") ? target : `${path}/../${target}`).split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  const fold = (n: string) => (anyCase ? n.toLowerCase() : n);
  if (resolved.some((n) => fold(n) === ".git" || fold(n).endsWith(".git"))) return true;
  const abs = `/${resolved.join("/")}`;
  return coveredBy(abs, unvetted);
}
