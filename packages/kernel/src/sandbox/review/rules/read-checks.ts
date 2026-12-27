import type { SimpleCommand } from "../types.js";
import {
  baseName,
  hasInPlace,
  isConcretePathWord,
  isIgnoredDevice,
  longOption,
  nonOptionArgs,
  pathCandidates,
  shortCluster,
  shortOptionHas,
} from "./cli-args.js";
import { secretTokens } from "./command-tokens.js";
import {
  ASSIGNMENT,
  AWAY_READS,
  CODE_LOADING_ENV,
  type DetailedParse,
  type Invocation,
  LAUNCHCTL_CHANGES,
  type ParseFailure,
  READ_PROGRAMS,
  type ResolvedFacts,
} from "./constants.js";
import { assignsName, eachInvocation, invocationsOf, stripNeutral } from "./invocations.js";
import { credentialProducer } from "./network-credentials.js";
import { consumeNonPath, nonPathTokens } from "./non-path-args.js";
import { isDevicePath } from "./path-classification.js";
import { cwdOf, expandPath, inWriteRoots, substituteVariables, tmpRootOf } from "./paths.js";
import { readProgramOutput, writtenBy } from "./write-targets.js";

/** Why a read is allowed: the shell's `allow.read` and a file-tool `Read` under a profile. */
export const READ_REASON = "Reads files; reading is allowed.";

const CD_OUTSIDE = "cd outside the workspace";

/** The commands with their effective directories, and those run in a directory a `cd` left for. */
type CwdParse =
  | { ok: true; value: SimpleCommand[]; away: ReadonlySet<SimpleCommand> }
  | ParseFailure;

/**
 * Whether `inv` only reads (`allow.read`): a read program without its writing or command-running
 * forms (`sed -i`, `find -delete` / `-exec`), no unresolved path word, and, when `secrets` is set,
 * no secret path among its words.
 */
export function readsOnly(
  inv: Invocation,
  command: SimpleCommand,
  facts: ResolvedFacts,
  secrets: boolean,
): boolean {
  if (!READ_PROGRAMS.has(inv.program)) return false;
  if (inv.program === "sed" && hasInPlace(inv.args)) return false;
  if (inv.program === "kill" && !inv.args.includes("-l")) return false;
  if (credentialProducer(inv)) return false;
  if (inv.program === "crontab" && (!inv.args.includes("-l") || nonOptionArgs(inv.args).length > 0))
    return false;
  if (inv.program === "launchctl") {
    const action = nonOptionArgs(inv.args)[0];
    if (action !== undefined && LAUNCHCTL_CHANGES.includes(action)) return false;
  }
  // `find -delete` / `-exec` / `-fprint` is not a read: its targets are dynamic.
  if (
    inv.program === "find" &&
    inv.args.some((a) =>
      ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"].includes(a),
    )
  ) {
    return false;
  }
  // A path-like word or redirection target with an unresolved variable is not a confident read;
  // the line falls to `unsure` instead of `allow`. A value in a known non-path position (`git
  // commit -m $MSG`, a grep pattern) does not count.
  const nonPath = nonPathTokens(command);
  const unresolved = [...inv.argv, ...command.redirects.map((redirect) => redirect.target)].some(
    (token) => {
      if (consumeNonPath(nonPath, token)) return false;
      return pathCandidates(token).some(
        (candidate) =>
          isConcretePathWord(candidate) &&
          expandPath(candidate, facts, cwdOf(command, facts), command.vars) === null,
      );
    },
  );
  if (unresolved) return false;
  // an option or script that writes a file or runs a program (`sort -o`, `gawk -i inplace`), or an
  // environment prefix that loads code into the program (`LD_PRELOAD=…`, `PAGER=…`)
  if (writesByOption(inv)) return false;
  if (variableOperands(inv, command)) return false;
  if (unsafeEnvironment(inv, command)) return false;
  if (!secrets) return true;
  // Reading a secret path is not "reading anything except the secret paths".
  return (
    secretTokens(
      {
        argv: inv.argv,
        redirects: command.redirects,
        pipeline: command.pipeline,
        ...(command.cwd !== undefined && { cwd: command.cwd }),
        ...(command.vars !== undefined && { vars: command.vars }),
        ...(command.away !== undefined && { away: command.away }),
      },
      facts,
    ).length === 0
  );
}

/**
 * Whether a `sed` call only prints: its options are `-n` / `-E` / `-r` / `-e SCRIPT` and every
 * script statement is a line print, delete or quit (`1,20p`, `/re/p`, `5q`) or a substitution with
 * no writing or running flag (`s/a/b/g`). Anything else (`w file`, `e cmd`, `-f script`) is not.
 */
function sedOnlyPrints(args: string[]): boolean {
  const scripts: string[] = [];
  const ops: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "-e" || a === "--expression") {
      scripts.push(args[i + 1] ?? "");
      i += 1;
    } else if (a.startsWith("--expression=")) scripts.push(a.slice("--expression=".length));
    else if (/^-[nEr]*e$/.test(a)) {
      scripts.push(args[i + 1] ?? "");
      i += 1;
    } else if (/^-[nEr]+$/.test(a) || ["--quiet", "--silent", "--regexp-extended"].includes(a)) {
      // printing options
    } else if (a.startsWith("-")) return false;
    else ops.push(a);
  }
  if (scripts.length === 0 && ops[0] !== undefined) scripts.push(ops[0]);
  const line = "(\\d+|\\$|/[^/]*/)";
  const statement = new RegExp(
    `^(${line}(,${line})?!?[pdq]|(${line}(,${line})?)?s/[^/]*/[^/]*/[gIip0-9]*)$`,
  );
  return (
    scripts.length > 0 &&
    scripts.every((script) =>
      script.split(/[;\n]/).every((part) => part.trim() === "" || statement.test(part.trim())),
    )
  );
}

/**
 * Whether a read program's options, operands or script make it write a file or run a program,
 * GNU abbreviations of the long options included (`sort --out=x`, `--comp=prog`).
 */
function writesByOption(inv: Invocation): boolean {
  const { program, args } = inv;
  const any = (test: (arg: string) => boolean) => args.some(test);
  switch (program) {
    case "find":
      return any((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a));
    case "sort":
      return any(
        (a) =>
          shortCluster(a, "oT") ||
          longOption(a, "temporary-directory") ||
          longOption(a, "output") ||
          longOption(a, "compress-program", 2),
      );
    case "uniq":
      return nonOptionArgs(args).length > 1;
    case "tree":
      // -R creates 00Tree.html throughout the traversal.
      return any((a) => shortCluster(a, "oR"));
    case "xxd":
      return (
        readProgramOutput(inv) !== null ||
        any((a) => shortCluster(a, "r") || longOption(a, "revert", 2)) ||
        nonOptionArgs(args).length > 1
      );
    case "yq":
      return any((a) => shortCluster(a, "i") || longOption(a, "inplace", 2));
    case "rg":
      return any(
        (a) =>
          longOption(a, "hostname-bin", 5) ||
          (longOption(a, "pre", 3) && !longOption(a, "pre-glob", 5)),
      );
    case "bat":
      return any((a) => a === "--pager" || a.startsWith("--pager="));
    case "sed":
      // a `w` / `W` command or flag writes a file (`e` is `unsure.interpreter`'s)
      return any((a) => !a.startsWith("-") && /[wW](\s|$)/.test(a));
    case "awk":
    case "gawk":
      // an extension or include (`-i inplace` edits in place) loads code; `-E` runs a program file
      return any(
        (a) =>
          /@\s*[a-zA-Z_]/.test(a) ||
          shortCluster(a, "ilEe") ||
          ["include", "load", "exec", "source"].some((long) => longOption(a, long, 2)),
      );
    default:
      return false;
  }
}

/** A redirect or a known output only accounts for that write, never another effect. */
export function hasUnreviewedReadEffect(command: SimpleCommand): boolean {
  return invocationsOf(command).some(
    (inv) =>
      READ_PROGRAMS.has(inv.program) &&
      (variableOperands(inv, command) ||
        unsafeEnvironment(inv, command) ||
        (writesByOption(inv) && readProgramOutput(inv) === null)),
  );
}

/** Expanded operands can supply options, an output file or an awk program. */
function variableOperands(inv: Invocation, command: SimpleCommand): boolean {
  if (!["xxd", "uniq", "sort", "tree", "awk", "gawk"].includes(inv.program)) return false;
  const prefix = command.argv.slice(0, command.argv.indexOf(inv.raw));
  return (
    prefix.some((word) => baseName(word) === "xargs") ||
    inv.args.some((a) => /[*?[]/.test(a) || /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(a))
  );
}

/** Prefixes can load code. A prefix or export can select a directory for sort temporary files. */
function unsafeEnvironment(inv: Invocation, command: SimpleCommand): boolean {
  if (inv.program === "sort" && command.exportsTmpdir) return true;
  const end = command.argv.indexOf(inv.raw);
  return command.argv.slice(0, end < 0 ? command.argv.length : end).some((word) => {
    const name = ASSIGNMENT.exec(word)?.[1] ?? "";
    return CODE_LOADING_ENV.test(name) || (inv.program === "sort" && name === "TMPDIR");
  });
}

/**
 * Walk the chain and give each command its effective directory (a `cd` earlier in the line moves
 * the commands after it). A `cd` to a directory `leaves` holds (by default: outside the workspace,
 * the other write roots and tmp) marks every command after it as `away`, even after a later `cd`
 * back: those may only read ({@link onlyReadAway}), since a relative write there lands outside
 * the write roots. A `cd` that cannot be resolved, or into the device's own files, is `unsure`.
 */
function assignCwds(
  commands: SimpleCommand[],
  facts: ResolvedFacts,
  leaves: (dir: string) => boolean = (dir) => !inWriteRoots(dir, facts) && !tmpRootOf(dir),
): CwdParse {
  let cwd = facts.cwd;
  const away = new Set<SimpleCommand>();
  let left = false;
  for (const command of commands) {
    command.cwd = cwd;
    if (left) {
      away.add(command);
      command.away = true;
    }
    const inv = stripNeutral(command.argv);
    if (inv === null) continue;
    if (inv.program === "pushd" || inv.program === "popd") {
      return { ok: false, unsure: "pushd/popd changes the directory" };
    }
    if (inv.program !== "cd") continue;
    const target = nonOptionArgs(inv.args)[0];
    if (target === undefined)
      return { ok: false, unsure: "cd without a target (the home directory)" };
    const resolved = expandPath(target, facts, cwd);
    // `~user`, `~-` and `~+` stay unexpanded: the directory is not known
    if (resolved === null || !resolved.startsWith("/"))
      return { ok: false, unsure: "cd into a directory that cannot be resolved" };
    if (leaves(resolved)) {
      if (isDevicePath(resolved, facts)) return { ok: false, unsure: CD_OUTSIDE };
      left = true;
    }
    cwd = resolved;
  }
  return { ok: true, value: commands, away };
}

/**
 * Whether every command run after a `cd` left the write roots only reads (#2353): a `cd`, or a
 * program {@link readsOnly} accepts (secret reads are judged by the rules, as with an absolute
 * path) that writes nothing, redirects no output, and has no option that writes or runs a program
 * its words name. Anything else keeps the whole line `unsure`, as before the cwd was tracked there.
 */
function onlyReadAway(away: ReadonlySet<SimpleCommand>, facts: ResolvedFacts): boolean {
  for (const command of away) {
    // output discarded to a device (`2>/dev/null`) is no write
    if (command.redirects.some((r) => r.op !== "<" && !isIgnoredDevice(r.target))) return false;
    if (command.argv.length === 0) continue;
    if (writtenBy(command, facts).length > 0) return false;
    // `..` in a file word is resolved by the file system through a symlinked cwd, not lexically
    // as the review resolves it (`cd` itself is logical, so its `..` is not refused)
    const words = [...command.argv, ...command.redirects.map((r) => r.target)];
    if (
      stripNeutral(command.argv)?.program !== "cd" &&
      words.some((w) => w.split("/").includes(".."))
    ) {
      return false;
    }
    const invs = invocationsOf(command);
    if (invs.length !== 1) return false;
    const inv = invs[0] as Invocation;
    if (inv.program === "cd") continue;
    // `nohup` writes `nohup.out` into the directory
    if (command.argv.slice(0, command.argv.indexOf(inv.raw)).some((w) => baseName(w) === "nohup")) {
      return false;
    }
    if (!AWAY_READS.has(inv.program) || !readsOnly(inv, command, facts, false)) return false;
    if (inv.program === "sed" && !sedOnlyPrints(inv.args)) return false;
    // a program file, `print > "f"`, `print | "cmd"`, `system()` and `getline` read no script
    // the review can vouch for there
    if (
      ["awk", "gawk"].includes(inv.program) &&
      inv.args.some(
        (a) =>
          shortCluster(a, "f") ||
          longOption(a, "file", 2) ||
          (!a.startsWith("-") && /[>|]|system|getline/.test(a)),
      )
    ) {
      return false;
    }
  }
  return true;
}

/** A simple assignment value (`X=$HOME/.kube`), expanded with the variables seen so far. */
function assignmentValue(
  raw: string,
  facts: ResolvedFacts,
  vars: ReadonlyMap<string, string | null>,
): string | null {
  let p = raw;
  if (p === "~" || p.startsWith("~/")) {
    if (facts.home !== null) p = facts.home + p.slice(1);
  } else {
    const homeRef = /^\$(?:\{HOME\}|HOME)(?=\/|$)/.exec(p);
    if (homeRef !== null) {
      const rest = p.slice(homeRef[0].length);
      p = facts.home === null ? `~${rest}` : facts.home + rest;
    }
  }
  const substituted = substituteVariables(p, vars);
  if (substituted === null || /[$`]/.test(substituted)) return null;
  return substituted;
}

function lineExportsTmpdir(commands: SimpleCommand[]): boolean {
  // Judge exports line-wide, including pipelines and assignments after sort.
  return (
    eachInvocation(
      commands,
      (inv) =>
        (inv.program === "export" ||
          (["declare", "typeset"].includes(inv.program) && shortOptionHas(inv.args, "x"))) &&
        inv.args.some((arg) => arg.startsWith("TMPDIR=")),
    ).length > 0
  );
}

function applyTokenAssignments(
  tokens: readonly string[],
  facts: ResolvedFacts,
  vars: Map<string, string | null>,
): void {
  for (const token of tokens) {
    const match = ASSIGNMENT.exec(token);
    if (match === null) continue;
    vars.set(match[1] as string, assignmentValue(match[2] ?? "", facts, vars));
  }
}

function snapshotCommandVars(
  command: SimpleCommand,
  vars: ReadonlyMap<string, string | null>,
): Map<string, string | null> {
  // Leading `X=v` prefixes of this command: unresolved here, not persisted.
  const snapshot = new Map(vars);
  for (const token of command.argv) {
    const match = ASSIGNMENT.exec(token);
    if (match === null) break;
    snapshot.set(match[1] as string, null);
  }
  return snapshot;
}

/**
 * Track simple assignments for the rule pass.
 *
 * What persists to later commands is only what a real shell persists: a standalone assignment
 * statement (`X=v`) and `export/declare/typeset X=v`. A leading `X=v` environment prefix on a
 * command (`X=/tmp cmd ...`) neither changes the shell's variables nor the expansions of that same
 * command: the shell expands the command words before it runs the command, and the assignment only
 * reaches that command's environment. So a variable a prefix shadows is unresolved for this
 * command's expansions (fail closed instead of trusting the prefix value), and no prefix is ever
 * written to the persistent table. Each command snapshots the table visible to it (with `PWD`).
 */
function assignVariables(commands: SimpleCommand[], facts: ResolvedFacts): void {
  const vars = new Map<string, string | null>();
  const exportsTmpdir = lineExportsTmpdir(commands);
  for (const command of commands) {
    if (exportsTmpdir) command.exportsTmpdir = true;
    vars.set("PWD", command.cwd ?? facts.cwd);
    const standalone = command.argv.length > 0 && command.argv.every((t) => ASSIGNMENT.test(t));
    if (standalone) applyTokenAssignments(command.argv, facts, vars);
    const inv = stripNeutral(command.argv);
    if (inv !== null && ["export", "declare", "typeset"].includes(inv.program)) {
      applyTokenAssignments(inv.args, facts, vars);
    }
    command.vars = snapshotCommandVars(command, vars);
  }
}

/**
 * The commands of a parsed line with their directories and variables, or why the line is
 * `unsure`: a line whose commands after a `cd` out of the write roots do more than read.
 */
export function prepareCommands(
  commands: SimpleCommand[],
  facts: ResolvedFacts,
  leaves?: (dir: string) => boolean,
): DetailedParse {
  // CDPATH sends a relative `cd` somewhere else than the review resolves it to
  if (assignsName(commands, /^CDPATH$/))
    return { ok: false, unsure: "CDPATH changes where cd goes" };
  const withCwds = assignCwds(commands, facts, leaves);
  if (!withCwds.ok) return withCwds;
  assignVariables(withCwds.value, facts);
  if (withCwds.away.size > 0 && assignsName(commands, CODE_LOADING_ENV))
    return { ok: false, unsure: CD_OUTSIDE };
  if (!onlyReadAway(withCwds.away, facts)) return { ok: false, unsure: CD_OUTSIDE };
  return { ok: true, value: withCwds.value };
}
