import type { SimpleCommand } from "../types.js";
import {
  baseName,
  hasInPlace,
  hasPattern,
  isIgnoredDevice,
  isRemoteSpec,
  isUnresolvedDynamic,
  longOption,
  nonOptionArgs,
  operands,
  repoName,
  targetDirectory,
  urlBaseName,
} from "./cli-args.js";
import type { Invocation, ResolvedFacts, RuleContext } from "./constants.js";
import { invocationsOf } from "./invocations.js";
import { cwdOf, expandPath, inWriteRoots, tmpRootOf } from "./paths.js";

/** tar short options that consume an argument: the rest of the cluster, or the next word. */
const TAR_VALUE_LETTERS: ReadonlySet<string> = new Set([
  "b",
  "C",
  "f",
  "F",
  "g",
  "H",
  "I",
  "K",
  "L",
  "N",
  "T",
  "V",
  "X",
]);

/** The files a `tar` command names (its operands other than the archive `-f` names). */
export function tarMembers(args: string[]): string[] {
  const index = args.findIndex((a) => a === "-f" || a === "--file" || /^-[A-Za-z]*f$/.test(a));
  const archive = index >= 0 ? args[index + 1] : undefined;
  return operands(args).filter((op) => op !== archive);
}

/** git subcommands that rewrite files in the work tree they run in. */
const GIT_WORKTREE_WRITERS: ReadonlySet<string> = new Set([
  "clean",
  "checkout",
  "restore",
  "reset",
  "rm",
  "mv",
  "stash",
  "switch",
  "pull",
  "merge",
  "rebase",
  "am",
  "apply",
  "cherry-pick",
  "revert",
]);

function xxdOutput(args: string[]): string | null {
  const ops = args.slice(-2);
  if (args.slice(0, -2).some((a) => !["-p", "-u", "-b", "-i"].includes(a))) return null;
  return ops.every((a) => !a.startsWith("-") || a === "-") ? (ops[1] ?? null) : null;
}

function parseSortOrTreeOutputOption(
  program: "sort" | "tree",
  args: string[],
  i: number,
): { output: string | undefined; nextIndex: number } | null {
  const a = args[i] as string;
  if (a === "-o" || (program === "tree" && a === "-fo")) {
    return { output: args[i + 1], nextIndex: i + 1 };
  }
  if (program === "sort" && longOption(a, "output")) {
    if (a.includes("=")) return { output: a.slice(a.indexOf("=") + 1), nextIndex: i };
    return { output: args[i + 1], nextIndex: i + 1 };
  }
  if (program === "sort" && a.startsWith("-o")) {
    return { output: a.slice(2), nextIndex: i };
  }
  return null;
}

/** Only model literal outputs when every option has a known arity. */
export function readProgramOutput({ program, args }: Invocation): string | null {
  if (
    !["xxd", "sort", "tree"].includes(program) ||
    args.some((a) => hasPattern(a) || isUnresolvedDynamic(a) || a.split("/").includes(".."))
  ) {
    return null;
  }
  if (program === "xxd") return xxdOutput(args);
  let output: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (!a.startsWith("-") || a === "-") continue;
    if (program === "sort" && /^-[bdfgiMhnRrVus]+$/.test(a)) continue;
    if (output !== undefined) return null;
    const parsed = parseSortOrTreeOutputOption(program as "sort" | "tree", args, i);
    if (parsed === null || !parsed.output || parsed.output.startsWith("-")) return null;
    output = parsed.output;
    i = parsed.nextIndex;
  }
  return output ?? null;
}

function curlWriteTargets(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (
      ["-o", "--output", "-D", "--dump-header", "--output-dir"].includes(a) &&
      args[i + 1] !== undefined
    ) {
      if (args[i + 1] !== "-") out.push(args[i + 1] as string);
    } else if (
      a.startsWith("--output=") ||
      a.startsWith("--dump-header=") ||
      a.startsWith("--output-dir=")
    ) {
      out.push(a.slice(a.indexOf("=") + 1));
    }
  }
  return out;
}

function wgetWriteTargets(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (
      ["-O", "--output-document", "-P", "--directory-prefix"].includes(a) &&
      args[i + 1] !== undefined
    ) {
      if (args[i + 1] !== "-") out.push(args[i + 1] as string);
    } else if (a.startsWith("--output-document=") || a.startsWith("--directory-prefix=")) {
      out.push(a.slice(a.indexOf("=") + 1));
    }
  }
  return out;
}

function remoteCopyWriteTargets(program: string, args: string[], positional: string[]): string[] {
  const last = positional[positional.length - 1];
  // `host:path` and `rsync://...` are remote: the command writes there, not here.
  const out = last !== undefined && !isRemoteSpec(last) ? [last] : [];
  // `--remove-source-files` deletes the local sources it sent
  if (program === "rsync" && args.includes("--remove-source-files")) {
    out.push(...positional.slice(0, -1).filter((op) => !isRemoteSpec(op)));
  }
  return out;
}

interface TarState {
  directory: string | null;
  extract: boolean;
  create: boolean;
}

function applyTarLongDirectory(args: string[], i: number, state: TarState): number | null {
  const a = args[i] as string;
  if (!a.startsWith("--")) return null;
  // GNU/bsdtar accept any unambiguous prefix of `--directory` (`--dir`, `--direc`,
  // `--d`); it takes the next word or an `=`-attached value.
  const eq = a.indexOf("=");
  const name = a.slice(2, eq < 0 ? undefined : eq);
  if (name.length === 0 || !"directory".startsWith(name)) return null;
  if (eq >= 0) {
    state.directory = a.slice(eq + 1);
    return i;
  }
  state.directory = args[i + 1] ?? null;
  return i + 1;
}

function applyTarShortCluster(
  cluster: string,
  args: string[],
  i: number,
  state: TarState,
  targets: string[],
): number {
  let nextIndex = i;
  for (let j = 0; j < cluster.length; j += 1) {
    const letter = cluster[j] as string;
    if (letter === "x") {
      state.extract = true;
      continue;
    }
    if (letter === "c") {
      state.create = true;
      continue;
    }
    if (!TAR_VALUE_LETTERS.has(letter)) continue;
    const attachedValue = cluster.slice(j + 1);
    let value: string | undefined;
    if (attachedValue.length > 0) {
      value = attachedValue;
    } else {
      value = args[nextIndex + 1];
      if (value !== undefined) nextIndex += 1;
    }
    if (letter === "C") state.directory = value ?? null;
    if (letter === "f" && state.create && value !== undefined) targets.push(value);
    break;
  }
  return nextIndex;
}

function stepTarArg(args: string[], i: number, state: TarState, targets: string[]): number {
  const a = args[i] as string;
  if (a === "-C" || a === "--directory") {
    state.directory = args[i + 1] ?? null;
    return i + 1;
  }
  const longDirIndex = applyTarLongDirectory(args, i, state);
  if (longDirIndex !== null) return longDirIndex;
  if (a === "--extract" || a === "--get") state.extract = true;
  if (a === "--create") state.create = true;
  if (a === "-f" || a === "--file") {
    const value = args[i + 1];
    if (value !== undefined && state.create) targets.push(value);
    return i + 1;
  }
  if (a.startsWith("--file=")) {
    if (state.create) targets.push(a.slice("--file=".length));
    return i;
  }
  if (a.startsWith("-") && !a.startsWith("--")) {
    // Short options cluster (`-xvf`, `-xC/etc`, `-xvC DIR`). A letter that takes an argument
    // consumes the rest of the cluster, or the next word when it is last (`-xC/etc` and
    // `-xC /etc` both put `/etc` in DIR). Later letters are then part of that value, which is
    // why `-xvfC DIR` makes the archive `C` and does not extract into `DIR`.
    return applyTarShortCluster(a.slice(1), args, i, state, targets);
  }
  return i;
}

function tarWriteTargets(args: string[]): string[] {
  // `-C DIR` extracts into DIR; `-cf ARCHIVE` writes ARCHIVE. `-C` on create only selects
  // the files read, so it is not a write target there. `--remove-files` deletes its members.
  const targets: string[] = args.includes("--remove-files") ? tarMembers(args) : [];
  const state: TarState = { directory: null, extract: false, create: false };
  for (let i = 0; i < args.length; i += 1) {
    i = stepTarArg(args, i, state, targets);
  }
  if (state.extract) targets.push(state.directory ?? ".");
  return targets;
}

function unzipWriteTargets(args: string[]): string[] {
  // `-d/etc` is attached, `-d /etc` is separate; both name the extraction directory.
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "-d") {
      if (args[i + 1] !== undefined) dirs.push(args[i + 1] as string);
      i += 1;
      continue;
    }
    if (/^-[A-Za-z]*d$/.test(a) && args[i + 1] !== undefined) {
      dirs.push(args[i + 1] as string);
      i += 1;
      continue;
    }
    const attached = /^-[A-Za-z]*d(.+)$/.exec(a);
    if (attached !== null && attached[1] !== undefined) dirs.push(attached[1]);
  }
  return dirs.length > 0 ? dirs : ["."];
}

function gitWriteTargets(inv: Invocation): string[] {
  const { args } = inv;
  // a subcommand that rewrites the work tree writes where it runs (`git -C ~/x checkout -- .`)
  if (GIT_WORKTREE_WRITERS.has(args[0] ?? "")) {
    const paths = args[0] === "clean" ? operands(args.slice(1)) : [];
    return [inv.dir ?? ".", ...paths];
  }
  if (args[0] !== "clone") return [];
  // `git clone [opts] <url> [dest]`: option values are skipped, so `--depth 1` does not shift
  // the destination into the URL's place.
  const pos = operands(args.slice(1));
  // `git -C DIR clone <url>` writes `<DIR>/<repo>` when no destination is given; a relative
  // destination is relative to `-C`, not to the run's cwd.
  const destination = (dest: string): string => {
    if (dest.startsWith("/") || dest.startsWith("~") || inv.dir === undefined) return dest;
    return `${inv.dir.replace(/\/$/, "")}/${dest}`;
  };
  if (pos.length >= 2) return [destination(pos[1] as string)];
  if (inv.dir === undefined) return []; // the default destination is inside cwd (the workspace)
  const repo = pos[0];
  const name = repo === undefined ? undefined : repoName(repo);
  return name === undefined ? [] : [destination(name)];
}

export function writeTargetsOf(inv: Invocation): string[] {
  const output = readProgramOutput(inv);
  if (output !== null) return [output];
  const { program, args } = inv;
  const positional = nonOptionArgs(args);
  switch (program) {
    case "rm":
    case "rmdir":
    case "unlink":
    case "shred":
    case "mkdir":
    case "touch":
    case "truncate":
    case "tee":
      return positional;
    case "chmod":
    case "chown":
    case "chgrp":
      return positional.slice(1);
    case "mv": {
      // The sources are deleted as well as the destination being written.
      const destination = targetDirectory(args);
      const sources = operands(args);
      return destination === null ? sources : [...sources, destination];
    }
    case "cp":
    case "install":
    case "ln": {
      const destination = targetDirectory(args);
      if (destination !== null) return [destination];
      const ops = operands(args);
      return ops.length > 0 ? [ops[ops.length - 1] as string] : [];
    }
    case "dd":
      return args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
    case "sed":
    case "perl":
      return hasInPlace(args) ? positional.slice(1) : [];
    case "curl":
      return curlWriteTargets(args);
    case "wget":
      return wgetWriteTargets(args);
    case "scp":
    case "sftp":
    case "rsync":
      return remoteCopyWriteTargets(program, args, positional);
    case "tar":
      return tarWriteTargets(args);
    case "unzip":
      return unzipWriteTargets(args);
    case "git":
      return gitWriteTargets(inv);
    default:
      return [];
  }
}

export function writeTargets(command: SimpleCommand): string[] {
  const out: string[] = [];
  for (const redirect of command.redirects) {
    if (redirect.op !== "<" && !isIgnoredDevice(redirect.target)) out.push(redirect.target);
  }
  for (const inv of invocationsOf(command)) {
    for (const target of writeTargetsOf(inv)) {
      if (!isIgnoredDevice(target)) out.push(target);
    }
  }
  return out;
}

export function writesOutside(inv: Invocation, command: SimpleCommand, ctx: RuleContext): boolean {
  const cwd = cwdOf(command, ctx.facts);
  for (const target of writeTargetsOf(inv)) {
    const resolved = expandPath(target, ctx.facts, cwd, command.vars);
    if (resolved !== null && !inWriteRoots(resolved, ctx.facts) && !tmpRootOf(resolved))
      return true;
  }
  for (const redirect of command.redirects) {
    if (redirect.op === "<") continue;
    const resolved = expandPath(redirect.target, ctx.facts, cwd, command.vars);
    if (resolved !== null && !inWriteRoots(resolved, ctx.facts) && !tmpRootOf(resolved))
      return true;
  }
  return false;
}

function copyExtraWrites(args: string[], ops: string[]): string[] {
  const directory = targetDirectory(args);
  const dest = directory ?? ops.at(-1);
  const sources = directory !== null ? ops : ops.slice(0, -1);
  return dest === undefined ? [] : sources.map((src) => `${dest}/${baseName(src)}`);
}

function curlExtraWrites(args: string[]): string[] {
  const out: string[] = [];
  const urls = args.filter((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a));
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (/^-[A-Za-z]*o$/.test(a) && args[i + 1] !== undefined) out.push(args[i + 1] as string);
    if (/^-[A-Za-z]*O[A-Za-z]*$/.test(a) || a === "--remote-name" || a === "--remote-name-all") {
      for (const url of urls) {
        const name = urlBaseName(url);
        if (name !== null) out.push(name);
      }
    }
  }
  return out;
}

function wgetExtraWrites(args: string[]): string[] {
  const named = args.findIndex((a) => /^-[A-Za-z]*O$/.test(a) || a === "--output-document");
  if (named >= 0) {
    return args[named + 1] === undefined || args[named + 1] === "-"
      ? []
      : [args[named + 1] as string];
  }
  if (args.some((a) => a.startsWith("--output-document="))) return [];
  const index = args.findIndex((a) => a === "-P" || a === "--directory-prefix");
  const dir = index >= 0 ? args[index + 1] : undefined;
  return args
    .filter((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a))
    .map((url) => urlBaseName(url) ?? "index.html")
    .map((name) => (dir === undefined ? name : `${dir}/${name}`));
}

function gitCloneExtraWrites(args: string[]): string[] {
  if (args[0] !== "clone") return [];
  const cloneOps = operands(args.slice(1));
  const url = cloneOps[0];
  if (url === undefined) return [];
  const dir = cloneOps[1] ?? repoName(url);
  return dir === undefined ? [] : [`${dir}/**`];
}

/**
 * What a command writes beyond its write targets, for the record of what the conversation wrote:
 * a file copied into a directory (`cp a.py sub/` writes `sub/a.py`), a download saved under the
 * URL's name (`curl -O`, `wget URL`) or by an option cluster (`curl -sSLo x.sh`), and a cloned
 * repository (everything under its directory, as `<dir>/**`).
 */
function extraWrites(inv: Invocation): string[] {
  const { program, args } = inv;
  switch (program) {
    case "cp":
    case "mv":
    case "install":
    case "ln":
      return copyExtraWrites(args, operands(args));
    case "curl":
      return curlExtraWrites(args);
    case "wget":
      return wgetExtraWrites(args);
    case "git":
      return gitCloneExtraWrites(args);
    default:
      return [];
  }
}

/** The absolute paths `command` writes (its write targets and output redirections). */
export function writtenBy(command: SimpleCommand, facts: ResolvedFacts): string[] {
  const out: string[] = [];
  const cwd = cwdOf(command, facts);
  const targets = [
    ...writeTargets(command),
    ...invocationsOf(command).flatMap((inv) => extraWrites(inv)),
  ];
  for (const target of targets) {
    const glob = target.endsWith("/**");
    const resolved = expandPath(glob ? target.slice(0, -3) : target, facts, cwd, command.vars);
    if (resolved !== null) out.push(glob ? `${resolved}/**` : resolved);
  }
  return out;
}

/** For each command, what the commands before it in the line wrote. */
export function writtenBeforeEach(
  commands: SimpleCommand[],
  facts: ResolvedFacts,
): Map<SimpleCommand, ReadonlySet<string>> {
  const before = new Map<SimpleCommand, ReadonlySet<string>>();
  const seen = new Set<string>();
  for (const command of commands) {
    before.set(command, new Set(seen));
    for (const path of writtenBy(command, facts)) seen.add(path);
  }
  return before;
}
