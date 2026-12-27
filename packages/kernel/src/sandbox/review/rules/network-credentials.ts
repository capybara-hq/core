import type { SimpleCommand } from "../types.js";
import {
  isRemoteSpec,
  isUrlLike,
  looksLikePath,
  nonOptionArgs,
  shortOptionHas,
  stripQuotePair,
} from "./cli-args.js";
import { commandHasUnresolvedSecret, isSecretOwner, secretTokens } from "./command-tokens.js";
import { type Invocation, KEYCHAIN_DUMP, type RuleContext, SECRET_LOOKING } from "./constants.js";
import { ghStatusShowsToken } from "./git-gh.js";
import { eachInvocation, invocationsOf } from "./invocations.js";
import { isSecretPath } from "./path-classification.js";
import { cwdOf, expandPath } from "./paths.js";

/** Options of `ps` that take a value, so the next word is not a BSD-style letter cluster. */
const PS_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-G",
  "-g",
  "-p",
  "-q",
  "-s",
  "-t",
  "-U",
  "-u",
  "-O",
  "-o",
  "--Group",
  "--User",
  "--user",
  "--group",
  "--pid",
  "--ppid",
  "--quick-pid",
  "--session",
  "--sid",
  "--tty",
  "--format",
  "--sort",
  "--cols",
  "--columns",
  "--width",
  "--lines",
  "--rows",
]);

/**
 * Whether a `ps` invocation prints each process's environment.
 *
 * macOS: a bare BSD-style cluster containing `e` (`ps eww`, `ps auxe`, `ps axe`) or `E`
 * (`ps axE`) displays it, and a dashed `-E` does too (`ps -E`).
 *
 * Linux procps: any `x` selector switches to the BSD reading, where a dashed or bare `e` means the
 * environment (`ps -xe`, `ps -ex`, `ps -xef`, `ps -auxe`, `ps -xe -u user`), and `e` may sit in a
 * different argument from `x` (`ps -e -x`, `ps -x -e`). Without `x`, UNIX-syntax `-e` (`ps -e`,
 * `ps -ef`, `ps -eww`) only selects every process and stays a plain listing. This over-asks
 * `ps -e -x` on macOS (where `-e` is `-A`), which one prompt absorbs; never a false denial.
 */
function psShowsEnvironment(args: string[]): boolean {
  let hasX = false; // an `x` selector in a dashed or a bare BSD-style cluster
  let dashedE = false; // a lower-case `e` in a dashed cluster (`-e`, `-xe`, `-ex`)
  let dashedUpperE = false; // an upper-case `E` in a dashed cluster (`ps -E`, `ps -AE`)
  let bareE = false; // `e` or `E` in a bare BSD-style cluster (`eww`, `axE`, `auxe`)
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "--") break;
    if (PS_VALUE_OPTIONS.has(a)) {
      i += 1; // the option's value is not a BSD-style letter cluster (`ps -u user -C editor`)
      continue;
    }
    if (a.startsWith("--")) continue;
    if (a.startsWith("-")) {
      const letters = a.slice(1);
      if (letters.includes("x")) hasX = true;
      if (letters.includes("e")) dashedE = true;
      if (letters.includes("E")) dashedUpperE = true;
      continue;
    }
    if (a.includes("x")) hasX = true;
    if (a.includes("e") || a.includes("E")) bareE = true;
  }
  // A bare cluster prints the environment by itself; a dashed `E` always does; a dashed `e` only
  // on the Linux BSD path, whose marker is an `x` selector anywhere in the same invocation.
  return bareE || dashedUpperE || (dashedE && hasX);
}

/**
 * Whether an invocation prints credentials to its stdout: the environment (`env`, `set`,
 * `export -p`, `declare -x`, `printenv`, every `ps` environment display, `launchctl getenv`) or a
 * stored credential (`gh auth token`, `gh auth status --show-token`, `git credential fill`). Plain
 * shell reads allow these programs, yet their output is the owner's exported cloud keys and tokens
 * or a stored login. Printing one asks; piping it into a network command is a secret
 * exfiltration (see `readsSecret`).
 *
 * Only the printing forms count: `env VAR=1 cmd` never reaches here (the parser unwraps it),
 * `export VAR=1` / `set -e` / `declare -x VAR=1` / `ps aux` / `ps -ef` / `launchctl list` print
 * nothing sensitive, and `printenv` in an argument position of another program is that program's
 * argument, not a producer.
 */
export function credentialProducer(inv: Invocation): boolean {
  const { program, args } = inv;
  if (program === "env") return args.length === 0;
  if (program === "printenv") return true;
  if (program === "set") return args.length === 0;
  if (program === "export") return args.length === 0 || shortOptionHas(args, "p");
  if (program === "declare" || program === "typeset") {
    // `-p` prints the named values; a bare `declare` / `declare -x` lists every variable. `-f` /
    // `-F` list functions, which hold no values, and `declare -x VAR=1` only sets one.
    if (shortOptionHas(args, "p")) return true;
    if (shortOptionHas(args, "f") || shortOptionHas(args, "F")) return false;
    return nonOptionArgs(args).length === 0;
  }
  if (program === "ps") return psShowsEnvironment(args);
  if (program === "launchctl") return nonOptionArgs(args)[0] === "getenv";
  if (program === "gh") {
    const words = args.filter((a) => !a.startsWith("-"));
    if (words[0] !== "auth") return false;
    if (words[1] === "token") return true;
    return words[1] === "status" && ghStatusShowsToken(args);
  }
  if (program === "git") {
    // `git credential fill` and every `git credential-<helper> get` print the stored password.
    return (
      (args[0] === "credential" || (args[0] ?? "").startsWith("credential-")) &&
      ["fill", "get"].includes(args[1] ?? "")
    );
  }
  return false;
}

export function readsSecret(command: SimpleCommand, ctx: RuleContext): boolean {
  if (eachInvocation([command], (inv) => credentialProducer(inv)).length > 0) return true;
  const tokens = secretTokens(command, ctx.facts);
  if (tokens.length > 0) {
    const owner = eachInvocation([command], (inv) => isSecretOwner(inv.program, tokens, ctx.facts));
    if (owner.length === 0) return true;
  }
  if (commandHasUnresolvedSecret(command, ctx)) return true;
  return (
    eachInvocation(
      [command],
      (inv) => inv.program === "security" && inv.args.some((a) => KEYCHAIN_DUMP.test(a)),
    ).length > 0
  );
}

/**
 * Whether a secret read *earlier* in the line reaches the command at `index` through a pipe: the
 * commands share a pipeline, or the earlier one is inside a wrapper whose stdout feeds it.
 */
export function secretFlowsInto(ctx: RuleContext, index: number): boolean {
  const target = ctx.commands[index];
  if (target === undefined) return false;
  const targetFlow = target.flow ?? target.pipeline;
  for (let i = 0; i < index; i += 1) {
    const other = ctx.commands[i] as SimpleCommand;
    if (!readsSecret(other, ctx)) continue;
    // The same pipe inside the line or a wrapper.
    if (other.pipeline === target.pipeline) return true;
    // Output of an earlier command/pipeline feeding the target's wrapper stdin. Commands inside
    // the target's own wrapper share `flow` too, but their own pipes are `pipeline`; only a
    // command from another (or no) wrapper feeds this one.
    if ((other.flow ?? other.pipeline) === targetFlow && other.block !== target.block) return true;
  }
  return false;
}

/** Flags whose value names a credential file the network tool uses (it is not sent as data). */
function isCredentialFlag(program: string, flag: string): boolean {
  if (
    ["ssh", "scp", "sftp"].includes(program) &&
    ["-i", "--identity", "-F", "--ssh-config"].includes(flag)
  ) {
    return true;
  }
  if (program === "rsync" && ["--password-file", "-e", "--rsh"].includes(flag)) return true;
  if (
    program === "curl" &&
    ["--netrc-file", "--config", "--cacert", "--cert", "--key"].includes(flag)
  ) {
    return true;
  }
  if (program === "wget" && ["--netrc-file", "--ca-certificate", "--certificate"].includes(flag)) {
    return true;
  }
  return false;
}

/** Flags whose value is a local file uploaded or posted as data. */
const FILE_SEND_FLAGS: ReadonlySet<string> = new Set([
  "-T",
  "--upload-file",
  "--post-file",
  "--body-file",
]);

/** Flags whose `@file` / `name=@file` value is a local file; their bare value is data. */
const DATA_SEND_FLAGS: ReadonlySet<string> = new Set([
  "-d",
  "--data",
  "--data-binary",
  "--data-raw",
  "--data-urlencode",
  "-F",
  "--form",
  // `--json @file` reads the request body from a local file, like `-d @file`.
  "--json",
]);

/**
 * The local files a send value names: `@file`, `name=@file`, curl's form `name=<file`, or a file
 * flag's bare value. Form parameters (`;type=...`) follow the file name. Only curl strips a
 * matching surrounding quote pair from such a value (`@"/path"`); wget and scp do not.
 */
function sendPathCandidates(value: string, bareIsFile: boolean, stripQuotes = false): string[] {
  // `@` and curl form's `<` both mark a value read from a local file.
  const marker = value.search(/[@<]/);
  let candidate = "";
  if (marker >= 0) {
    candidate = value.slice(marker + 1).split(";")[0] ?? "";
  } else if (bareIsFile) {
    candidate = value;
  }
  if (stripQuotes) candidate = stripQuotePair(candidate);
  if (candidate.length === 0 || candidate === "-") return [];
  if (isUrlLike(candidate) || isRemoteSpec(candidate)) return [];
  if (marker < 0 && !looksLikePath(candidate) && !/\$\{?[A-Za-z_]/.test(candidate)) return [];
  return [candidate];
}

/**
 * Whether an unresolved send value can plausibly be a secret. A URL, a remote path or a path
 * rooted at the run's cwd (`$(pwd)/...`, `$PWD/...`) cannot; `$HOME`, absolute paths, `../`,
 * secret-looking components and unknown variables can.
 */
function unresolvedSendMatters(candidate: string): boolean {
  if (isUrlLike(candidate) || isRemoteSpec(candidate)) return false;
  if (/^(?:\$\(\s*pwd\s*\)|\$\{?PWD\}?)(?:\/|$)/.test(candidate)) return false;
  if (/^(?:\$HOME|\$\{HOME\})(?:\/|$)/.test(candidate)) return true;
  if (SECRET_LOOKING.test(candidate)) return true;
  if (candidate.startsWith("/") || candidate.startsWith("../")) return true;
  return /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(candidate);
}

function remoteCopySendsSecret(
  inv: Invocation,
  sendsPath: (candidate: string) => boolean,
): boolean {
  // The local sources are what the command sends; the last operand is the remote destination.
  // Without a remote last operand (`scp KEY /tmp/`, `rsync -a DIR /tmp/x/`) the command copies
  // locally: the secret never leaves the machine, so only the secret-read rules apply.
  const sources: string[] = [];
  for (let i = 0; i < inv.args.length; i += 1) {
    const a = inv.args[i] as string;
    if (isCredentialFlag(inv.program, a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    sources.push(a);
  }
  const destination = sources[sources.length - 1];
  if (destination === undefined || !isRemoteSpec(destination)) return false;
  sources.pop();
  return sources.some((source) => sendPathCandidates(source, true).some(sendsPath));
}

function flagArgsSendSecret(
  inv: Invocation,
  sends: (flag: string, value: string) => boolean,
): boolean {
  const { args } = inv;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (isCredentialFlag(inv.program, flag)) {
      if (!a.includes("=")) i += 1;
      continue;
    }
    if (eq > 0 && sends(flag, a.slice(eq + 1))) return true;
    if (args[i + 1] !== undefined && sends(a, args[i + 1] as string)) {
      return true;
    }
    const attached = /^-(?:d|T|F)(.+)$/.exec(a);
    if (attached !== null && attached[1] !== undefined && sends(a.slice(0, 2), attached[1])) {
      return true;
    }
  }
  return false;
}

/** A secret path a network command sends (as data), not one it uses as a credential. */
export function networkSendsSecret(
  inv: Invocation,
  command: SimpleCommand,
  ctx: RuleContext,
): boolean {
  const sendsPath = (candidate: string): boolean => {
    const resolved = expandPath(candidate, ctx.facts, cwdOf(command, ctx.facts), command.vars);
    if (resolved !== null) return isSecretPath(resolved, ctx.facts);
    return unresolvedSendMatters(candidate);
  };
  if (["scp", "sftp", "rsync"].includes(inv.program)) {
    return remoteCopySendsSecret(inv, sendsPath);
  }
  const sends = (flag: string, value: string): boolean => {
    const bareIsFile = FILE_SEND_FLAGS.has(flag);
    if (!bareIsFile && !DATA_SEND_FLAGS.has(flag)) return false;
    return sendPathCandidates(value, bareIsFile, inv.program === "curl").some(sendsPath);
  };
  return flagArgsSendSecret(inv, sends);
}

/** Secret files a command uses as its own tool's credential (`curl --netrc-file`, `ssh -i`). */
export function credentialSecretTokens(command: SimpleCommand, ctx: RuleContext): Set<string> {
  const out = new Set<string>();
  for (const inv of invocationsOf(command)) {
    for (let i = 0; i < inv.args.length; i += 1) {
      const a = inv.args[i] as string;
      const eq = a.indexOf("=");
      const flag = eq > 0 ? a.slice(0, eq) : a;
      if (!isCredentialFlag(inv.program, flag)) continue;
      const value = eq > 0 ? a.slice(eq + 1) : inv.args[i + 1];
      if (value === undefined) continue;
      const resolved = expandPath(value, ctx.facts, cwdOf(command, ctx.facts), command.vars);
      if (resolved !== null) out.add(resolved);
    }
  }
  return out;
}
