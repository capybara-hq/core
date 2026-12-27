import type { ReviewFacts, SimpleCommand } from "../types.js";
import { hasPattern } from "./cli-args.js";
import { NO_VARS, type ResolvedFacts } from "./constants.js";

/** The home directory a path lies in by its `/home/<u>`, `/Users/<u>` or `/root` prefix, or null. */
export function homeOf(workspace: string): string | null {
  const parts = workspace.split("/").filter((p) => p.length > 0);
  if ((parts[0] === "home" || parts[0] === "Users") && parts.length >= 2)
    return `/${parts[0]}/${parts[1]}`;
  if (parts[0] === "root") return "/root";
  return null;
}

/** Whether the enforced scope lets a call write `path`: the workspace or another write root. */
export function inWriteRoots(path: string, facts: ResolvedFacts): boolean {
  return inside(path, facts.workspace) || facts.writeRoots.some((root) => inside(path, root));
}

export function resolveFacts(facts: ReviewFacts): ResolvedFacts {
  const workspace = normalizePath(facts.workspace);
  const derived = homeOf(workspace);
  // the home of the device's own workspace: a project outside every home keeps protecting it
  const device = facts.deviceHome?.startsWith("/") ? normalizePath(facts.deviceHome) : null;
  const deviceHome = device === null || device === "/" ? null : device;
  // an implausible reported home (`/`, or an ancestor of a derived home such as `/Users`) would
  // make every path a home path: it is ignored and only the derived homes are used
  const given = facts.home?.startsWith("/") ? normalizePath(facts.home) : null;
  const reported =
    given === null ||
    given === "/" ||
    [derived, deviceHome].some((d) => d !== null && isAncestor(given, d))
      ? null
      : given;
  const cwd = facts.cwd === undefined ? workspace : normalizePath(facts.cwd);
  return {
    workspace,
    cwd,
    writeRoots: (facts.writeRoots ?? []).filter((r) => r.startsWith("/")).map(normalizePath),
    // the owner's home as the pipeline knows it (the machine's), else the workspace's prefix
    home: reported ?? derived ?? deviceHome,
    homes: [...new Set([reported, derived, deviceHome].filter((h): h is string => h !== null))],
    written: new Set(
      (facts.written ?? []).map((p) =>
        p.endsWith("/**") ? `${normalizePath(p.slice(0, -3))}/**` : normalizePath(p),
      ),
    ),
    serviceEntry: facts.serviceEntry?.startsWith("/") ? normalizePath(facts.serviceEntry) : null,
  };
}

export function normalizePath(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}` || "/";
}

/** Replace `$X` / `${X}` from the tracked table; null when a variable has no known value. */
export function substituteVariables(
  value: string,
  vars: ReadonlyMap<string, string | null>,
): string | null {
  let unresolved = false;
  const out = value.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (_match, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare ?? "";
      const known = vars.get(name);
      if (known === undefined || known === null) {
        unresolved = true;
        return "";
      }
      return known;
    },
  );
  return unresolved ? null : out;
}

/** `~` / `$HOME` / tracked variables expanded and relative paths made absolute; null if unknown. */
export function expandPath(
  path: string,
  facts: ResolvedFacts,
  cwd: string = facts.cwd,
  vars: ReadonlyMap<string, string | null> = NO_VARS,
): string | null {
  let p = path;
  if (p === "~" || p.startsWith("~/")) {
    if (facts.home !== null) p = facts.home + p.slice(1);
  } else {
    const homeRef = /^\$(?:\{HOME\}|HOME)(?=\/|$)/.exec(p);
    if (homeRef !== null) {
      const rest = p.slice(homeRef[0].length);
      // Without a known home, keep the path in `~` form so the secret/persistence checks match it
      // symbolically (`$HOME/.ssh/...` is the same file as `~/.ssh/...`).
      p = facts.home === null ? `~${rest}` : facts.home + rest;
    }
  }
  const substituted = substituteVariables(p, vars);
  if (substituted === null) return null;
  p = substituted;
  // An unresolved variable anywhere in the path (including command substitution) cannot be
  // resolved: never treat `$HOME/$(echo .ssh)/id_rsa` as a harmless absolute path.
  if (/[$`]/.test(p)) return null;
  if (p.startsWith("/") || p.startsWith("~")) return normalizePath(p);
  return normalizePath(`${cwd}/${p}`);
}

export function inside(child: string, root: string): boolean {
  if (child === root) return true;
  if (root === "/") return child.startsWith("/");
  return child.startsWith(`${root}/`);
}

export function isAncestor(ancestor: string, child: string): boolean {
  if (ancestor === child) return false;
  if (ancestor === "/") return child.startsWith("/");
  return child.startsWith(`${ancestor}/`);
}

export function tildeForm(path: string, facts: ResolvedFacts): string {
  if (facts.home !== null && inside(path, facts.home)) {
    return path === facts.home ? "~" : `~${path.slice(facts.home.length)}`;
  }
  return path;
}

/** Case-folded spelling for the home-level judgements. */
export const foldCase = (value: string): string => value.toLowerCase();

/**
 * Every spelling of `path` the home-level rules (secrets, shell and editor rc files, persistence,
 * the device's files) judge: its `~` form against each of {@link ResolvedFacts.homes} it lies in,
 * then the path itself. macOS's default file system is case-insensitive, so `/USERS/me/.SSH` names
 * the same file as `/Users/me/.ssh`: the home is matched case-folded and the rules compare the
 * case-folded forms ({@link foldedForms}), which only widens what they catch. Workspace containment
 * keeps the exact spelling.
 */
export function homeForms(path: string, facts: ResolvedFacts): string[] {
  const folded = foldCase(path);
  const out: string[] = [];
  for (const h of facts.homes) {
    const home = foldCase(h);
    if (folded === home) out.push("~");
    // a root home keeps the path's own leading slash: `/.ssh/x` is `~/.ssh/x`, never `~.ssh/x`
    else if (home === "/") out.push(`~${path}`);
    else if (folded.startsWith(`${home}/`)) out.push(`~${path.slice(h.length)}`);
  }
  out.push(path);
  return out;
}

/** {@link homeForms}, case-folded: what the home-level rules compare against lowercase patterns. */
export const foldedForms = (path: string, facts: ResolvedFacts): string[] =>
  homeForms(path, facts).map(foldCase);

export const TMP_ROOTS = [
  "/tmp",
  "/private/tmp",
  "/var/tmp",
  "/var/folders",
  "/private/var/folders",
];

export const tmpRootOf = (path: string): boolean => TMP_ROOTS.some((root) => inside(path, root));

export function cwdOf(command: SimpleCommand, facts: ResolvedFacts): string {
  return command.cwd ?? facts.cwd;
}

/** Expand a segment's top-level brace groups into the strings they could become. */
export function braceAlternatives(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close < 0) return [pattern];
  const body = pattern.slice(open + 1, close);
  if (body.includes("..")) return [pattern]; // `{1..9}` is a sequence, not a list
  const parts = body.split(",");
  if (parts.length < 2) return [pattern];
  return parts.flatMap((part) =>
    braceAlternatives(`${pattern.slice(0, open)}${part}${pattern.slice(close + 1)}`),
  );
}

/** A shell segment pattern as a regex source. A shape it cannot read matches anything. */
export function segmentPatternSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i] as string;
    if (c === "*") {
      out += ".*";
      continue;
    }
    if (c === "?") {
      out += ".";
      continue;
    }
    if (c === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close < 0) return ".*";
      const body = pattern.slice(i + 1, close).replace(/\\/g, "\\\\");
      out += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
      i = close;
      continue;
    }
    if (c === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close < 0) return ".*";
      const body = pattern.slice(i + 1, close);
      if (body.includes("..")) return ".*";
      out += `(?:${body.split(",").map(segmentPatternSource).join("|")})`;
      i = close;
      continue;
    }
    // A lone closer, or an ordinary character: a pattern shape is ambiguous, so match anything.
    if (c === "}" || c === "]") {
      out += ".*";
      continue;
    }
    out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

/**
 * Whether the pattern can start with a literal dot. A pattern that cannot never matches a dotfile
 * (`~/*` excludes `.ssh`); expanding the braces first is what tells `{,.}ssh` apart from `*`.
 */
export function patternFitsDotfile(pattern: string): boolean {
  if (pattern.startsWith(".")) return true;
  const alternatives = braceAlternatives(pattern);
  if (alternatives.length > 64) return true;
  return alternatives.some((alternative) => alternative.startsWith("."));
}

/**
 * Whether the shell pattern segment can expand to `literal`. Conservative: an unreadable shape and
 * an expansion too large to enumerate match, so the caller asks instead of allowing.
 */
export function segmentMatches(pattern: string, literal: string): boolean {
  if (!hasPattern(pattern)) return foldCase(pattern) === foldCase(literal);
  if (literal.startsWith(".") && !patternFitsDotfile(pattern)) return false;
  try {
    // Folded on purpose: a case-insensitive file system makes `.SSH` and `.ssh` the same directory.
    return new RegExp(`^${segmentPatternSource(pattern)}$`, "iu").test(literal);
  } catch {
    return true;
  }
}
