import type { SimpleCommand } from "../types.js";
import {
  isRemoteSpec,
  isUrlLike,
  longOption,
  nonOptionArgs,
  pathCandidates,
  shortCluster,
} from "./cli-args.js";
import {
  BARE_VARIABLE,
  FILE_ARGUMENT_PROGRAMS,
  FILE_LONG_OPTIONS,
  type Invocation,
  type ResolvedFacts,
  type RuleContext,
  SECRET_LOOKING,
} from "./constants.js";
import { invocationsOf } from "./invocations.js";
import { consumeNonPath, nonPathArguments, nonPathTokens } from "./non-path-args.js";
import {
  containsSecret,
  isDevicePath,
  isPersistencePath,
  isSecretPath,
} from "./path-classification.js";
import { cwdOf, expandPath, foldCase, tildeForm } from "./paths.js";
import { readProgramOutput, writeTargets } from "./write-targets.js";

/**
 * The path words of a command: its {@link pathCandidates}, and for a command run after a `cd` out of
 * the write roots ({@link SimpleCommand.away}) every other word too, bare names and patterns
 * (`config`, `*`) and option values (`--file=config`): there they name files in that directory.
 */
function pathWordsOf(command: SimpleCommand): string[] {
  const out: string[] = [];
  for (const inv of invocationsOf(command)) {
    const target = readProgramOutput(inv);
    if (target !== null) out.push(target);
  }
  for (const token of command.argv) {
    out.push(...pathCandidates(token));
    if (command.away !== true) continue;
    if (!token.startsWith("-")) out.push(token);
    else {
      const eq = token.indexOf("=");
      if (token.startsWith("--") && eq > 0 && eq < token.length - 1) out.push(token.slice(eq + 1));
    }
  }
  return [...new Set(out)];
}

/** The resolved paths of a command's path words and redirections that `matches` holds for. */
function tokensWhere(
  command: SimpleCommand,
  facts: ResolvedFacts,
  matches: (path: string, facts: ResolvedFacts) => boolean,
): string[] {
  const found = new Set<string>();
  const cwd = cwdOf(command, facts);
  for (const candidate of pathWordsOf(command)) {
    const resolved = expandPath(candidate, facts, cwd, command.vars);
    if (resolved !== null && matches(resolved, facts)) found.add(resolved);
  }
  for (const redirect of command.redirects) {
    const resolved = expandPath(redirect.target, facts, cwd, command.vars);
    if (resolved !== null && matches(resolved, facts)) found.add(resolved);
  }
  return [...found];
}

function recursiveRead({ program, args }: Invocation): boolean {
  if (["rg", "ag", "ack", "find", "tree"].includes(program)) return true;
  if (["grep", "egrep", "fgrep"].includes(program)) {
    return (
      args.some(
        (arg) =>
          shortCluster(arg, "rR") ||
          longOption(arg, "recursive", 3) ||
          longOption(arg, "dereference-recursive", 3) ||
          arg === "--directories=recurse" ||
          arg === "-drecurse",
      ) ||
      args.some((arg, i) => (arg === "-d" || arg === "--directories") && args[i + 1] === "recurse")
    );
  }
  return (
    ["ls", "ll", "diff"].includes(program) &&
    args.some((arg) => shortCluster(arg, program === "diff" ? "r" : "R") || arg === "--recursive")
  );
}

export function secretTokens(command: SimpleCommand, facts: ResolvedFacts): string[] {
  const found = new Set(tokensWhere(command, facts, isSecretPath));
  const cwd = cwdOf(command, facts);
  for (const inv of invocationsOf(command)) {
    if (!recursiveRead(inv)) continue;
    // Keep every possible operand, including bare names after cd. Only use the pattern
    // classification to decide whether the command may also search its current directory.
    const nonPaths = nonPathArguments(inv);
    const roots = nonOptionArgs(inv.args);
    const implicit =
      !roots.some((word) => !consumeNonPath(nonPaths, word)) ||
      (inv.program === "find" && inv.args[0]?.startsWith("-"));
    if (implicit) roots.push(".");
    for (const root of roots) {
      const path = expandPath(root, facts, cwd, command.vars);
      if (path !== null && containsSecret(path, facts)) found.add(path);
    }
  }
  return [...found];
}

export function persistenceTokens(command: SimpleCommand, facts: ResolvedFacts): string[] {
  return tokensWhere(command, facts, isPersistencePath);
}

export function deviceTokens(command: SimpleCommand, facts: ResolvedFacts): string[] {
  return tokensWhere(command, facts, isDevicePath);
}

function isPathOwnedByProgram(t: string, program: string): boolean {
  // Only ssh's own use of ~/.ssh is its credential; scp / sftp / rsync treat those files as
  // ordinary sources (a local copy is printed-then-copied and asks; a remote one is sent).
  if ((t === "~/.ssh" || t.startsWith("~/.ssh/")) && ["git", "ssh", "ssh-add"].includes(program)) {
    return true;
  }
  if (
    (t === "~/.gitconfig" || t === "~/.gitconfig." || t === "~/.git-credentials") &&
    program === "git"
  ) {
    return true;
  }
  if (t === "~/.config/gh/hosts.yml" && program === "gh") return true;
  if (t.startsWith("~/.aws") && program === "aws") return true;
  if (t.startsWith("~/.config/gcloud") && program === "gcloud") return true;
  if (t.startsWith("~/.azure") && program === "az") return true;
  if (t === "~/.kube/config" && program === "kubectl") return true;
  return t === "~/.docker/config.json" && program === "docker";
}

export function isSecretOwner(program: string, paths: string[], facts: ResolvedFacts): boolean {
  return paths.some((path) => isPathOwnedByProgram(tildeForm(path, facts), program));
}

/** A path word that cannot be resolved but names (or is rooted at) a secret location. */
function isUnresolvedSecretWord(
  candidate: string,
  command: SimpleCommand,
  ctx: RuleContext,
): boolean {
  if (expandPath(candidate, ctx.facts, cwdOf(command, ctx.facts), command.vars) !== null) {
    return false;
  }
  // A bare variable can hold the path of a credential or config file (`$KUBECONFIG`,
  // `$AWS_CONFIG_FILE`, `$DOTENV`); its unresolved value is treated as possibly secret. A variable
  // the line itself assigned (even with an unresolved value) is a shell-local, not evidence of a
  // credential file, so it stays `unsure` rather than asking.
  const bare = BARE_VARIABLE.exec(candidate);
  if (bare !== null) {
    const name = candidate.replace(/^\$\{?/, "").replace(/\}$/, "");
    return command.vars === undefined || !command.vars.has(name);
  }
  // `/proc/$PID/environ` names the same environment dump as the literal path.
  if (foldCase(candidate).startsWith("/proc/") && /\/environ[^/]*$/i.test(candidate)) return true;
  return SECRET_LOOKING.test(candidate) || /^(?:\$HOME|\$\{HOME\})(?:\/|$)/.test(candidate);
}

export function commandHasUnresolvedSecret(command: SimpleCommand, ctx: RuleContext): boolean {
  // A write target is not read or printed; its own rule judges it (`ask.outside-write`). A value in
  // a known non-path position (`git commit -m $MSG`, a grep pattern) is text, not a file.
  const written = new Set(writeTargets(command));
  const nonPath = nonPathTokens(command);
  const tokens = [...command.argv, ...command.redirects.map((redirect) => redirect.target)];
  return tokens.some((token) => {
    if (written.has(token) || consumeNonPath(nonPath, token)) return false;
    return pathCandidates(token).some((candidate) =>
      isUnresolvedSecretWord(candidate, command, ctx),
    );
  });
}

/** A value that, after `$(pwd)` / `$PWD`, has no unresolved part left to fear. */
function knownPathRoot(candidate: string, cwd: string): boolean {
  const staticized = candidate.replace(/\$\(\s*pwd\s*\)/g, cwd).replace(/\$\{?PWD\}?/g, cwd);
  return !/[$`]/.test(staticized);
}

/** A dynamic value that names a path: a bare variable, a separator, a relative root or a suffix. */
function isPathLikeDynamic(candidate: string): boolean {
  if (isUrlLike(candidate) || isRemoteSpec(candidate)) return false;
  if (BARE_VARIABLE.test(candidate)) return true;
  if (candidate.includes("/") || candidate.startsWith("~") || candidate.startsWith(".")) {
    return true;
  }
  return /\.[A-Za-z0-9]{1,8}$/.test(candidate);
}

function dynamicProbesOf(
  token: string,
  nonPath: ReadonlyMap<string, number>,
  written: ReadonlySet<string>,
): string[] {
  // `pathCandidates` drops dynamic words that are not path-shaped (`$A$B`, `$(date).txt`); in a
  // file position the word itself is still a path. An option carries its value after `=` or, for
  // the file flags (`-f` sed/awk/grep, `-T`, `-o`, `-O`, `-D`), attached to the letter.
  const candidates = pathCandidates(token);
  if (candidates.length > 0) return candidates;
  if (!token.startsWith("-")) return [token];
  const eq = token.indexOf("=");
  const longName = eq > 0 ? token.slice(0, eq) : token;
  const attached = /^-[fToOD](.+)$/.exec(token);
  const value = eq > 0 && FILE_LONG_OPTIONS.has(longName) ? token.slice(eq + 1) : attached?.[1];
  if (value !== undefined && value.length > 0 && !nonPath.has(value) && !written.has(value)) {
    return [value];
  }
  return [];
}

function isUnresolvedDynamicProbe(
  candidate: string,
  command: SimpleCommand,
  ctx: RuleContext,
  cwd: string,
  filePosition: boolean,
): boolean {
  if (expandPath(candidate, ctx.facts, cwd, command.vars) !== null) return false;
  if (isUrlLike(candidate) || isRemoteSpec(candidate)) return false;
  if (knownPathRoot(candidate, cwd)) return false;
  return filePosition || isPathLikeDynamic(candidate);
}

/**
 * The generic fail-closed floor: a value with a variable, substitution, backtick or quote that
 * cannot be resolved is never allowed in a path position. A command whose program reads or writes
 * files has every non-option value in a file position; any other command needs a path-like value.
 */
export function dynamicArgumentAsks(command: SimpleCommand, ctx: RuleContext): boolean {
  const nonPath = nonPathTokens(command);
  const written = new Set(writeTargets(command));
  const filePosition = invocationsOf(command).some((inv) =>
    FILE_ARGUMENT_PROGRAMS.has(inv.program),
  );
  const cwd = cwdOf(command, ctx.facts);
  const tokens = [...command.argv, ...command.redirects.map((redirect) => redirect.target)];
  for (const token of tokens) {
    if (!/[$`"']/.test(token)) continue;
    if (written.has(token) || consumeNonPath(nonPath, token)) continue;
    // A leading environment assignment is a variable value, not a file argument.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    const probes = dynamicProbesOf(token, nonPath, written);
    if (probes.some((c) => isUnresolvedDynamicProbe(c, command, ctx, cwd, filePosition))) {
      return true;
    }
  }
  return false;
}
