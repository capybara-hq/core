import type { SimpleCommand } from "../types.js";
import { baseName } from "./cli-args.js";
import {
  ASSIGNMENT,
  ENV_ASSIGNMENT,
  type Invocation,
  KNOWN_PROGRAMS,
  SHELL_PROGRAMS,
} from "./constants.js";

const XARGS_OPTIONS_WITH_VALUE = new Set([
  "-n",
  "--max-args",
  "-I",
  "--replace",
  "-P",
  "--max-procs",
  "-L",
  "--max-lines",
  "-s",
  "--max-chars",
  "-d",
  "--delimiter",
  "-E",
  "--eof",
  "-a",
  "--arg-file",
  "-e",
  "--eof-str",
]);

/** Neutral prefixes that run another command: they are stripped to find the real program. */
export function stripNeutral(argv: string[]): Invocation | null {
  let rest = argv.slice();
  for (;;) {
    while (rest.length > 0 && ENV_ASSIGNMENT.test(rest[0] as string)) rest = rest.slice(1);
    const head = rest[0];
    if (head === undefined) return null;
    const program = baseName(head);
    if (program === "env") {
      const after = skipEnv(rest.slice(1));
      if (after.length === 0) return { program: "env", raw: "env", args: [], argv: ["env"] };
      rest = after;
      continue;
    }
    if (["nohup", "command", "builtin", "noglob"].includes(program)) {
      rest = rest.slice(1);
      continue;
    }
    if (program === "nice" || program === "stdbuf") {
      rest = skipLeadingOptions(rest.slice(1), [
        "-n",
        "-t",
        "-s",
        "-o",
        "-e",
        "-d",
        "-q",
        "-i",
        "-p",
        "-c",
      ]);
      continue;
    }
    if (program === "timeout") {
      rest = skipTimeout(rest.slice(1));
      continue;
    }
    if (program === "xargs") {
      rest = skipXargs(rest.slice(1));
      continue;
    }
    // `git -C dir clone ...`: the subcommand follows the global options.
    if (program === "git") {
      const git = gitSubcommandArgs(rest.slice(1));
      return git.dir === undefined
        ? { program, raw: head, args: git.args, argv: rest }
        : { program, raw: head, args: git.args, argv: rest, dir: git.dir };
    }
    return { program, raw: head, args: rest.slice(1), argv: rest };
  }
}

/** Git's global options before the subcommand, with their values removed. */
function gitSubcommandArgs(args: string[]): { args: string[]; dir?: string } {
  let i = 0;
  let dir: string | undefined;
  const chdir = (value: string): void => {
    dir = dir === undefined || value.startsWith("/") ? value : `${dir}/${value}`;
  };
  while (i < args.length) {
    const a = args[i] as string;
    if (a === "-C") {
      const value = args[i + 1];
      if (value === undefined) return { args: [] };
      chdir(value);
      i += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      chdir(a.slice(2));
      i += 1;
      continue;
    }
    if (
      ["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"].includes(a)
    ) {
      i += 2;
      continue;
    }
    if (
      a.startsWith("--git-dir=") ||
      a.startsWith("--work-tree=") ||
      a.startsWith("--namespace=") ||
      a.startsWith("--exec-path=") ||
      a.startsWith("--config-env=") ||
      (a.startsWith("-c") && a.length > 2)
    ) {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  const rest = args.slice(i);
  return dir === undefined ? { args: rest } : { args: rest, dir };
}

function skipEnv(args: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (
      ENV_ASSIGNMENT.test(a) ||
      a === "-i" ||
      a === "--ignore-environment" ||
      a === "-0" ||
      a === "--null"
    ) {
      i += 1;
      continue;
    }
    if (a === "-u" || a === "--unset") {
      i += 2;
      continue;
    }
    if (a.startsWith("--unset=") || (a.startsWith("-u") && a.length > 2)) {
      i += 1;
      continue;
    }
    if (a === "--") i += 1;
    break;
  }
  return args.slice(i);
}

function skipLeadingOptions(args: string[], optionsWithValue: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === "--") {
      i += 1;
      break;
    }
    if (!a.startsWith("-")) break;
    if (optionsWithValue.includes(a)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return args.slice(i);
}

function skipTimeout(args: string[]): string[] {
  const rest = skipLeadingOptions(args, ["-s", "--signal", "-k", "--kill-after"]);
  return rest.length > 0 ? rest.slice(1) : [];
}

function skipXargs(args: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === "--") {
      i += 1;
      break;
    }
    if (!a.startsWith("-")) break;
    i += XARGS_OPTIONS_WITH_VALUE.has(a) ? 2 : 1;
  }
  return args.slice(i);
}

export function skipSudoOptions(args: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === "--") {
      i += 1;
      break;
    }
    if (!a.startsWith("-")) break;
    if (
      [
        "-u",
        "--user",
        "-g",
        "--group",
        "-p",
        "--prompt",
        "-c",
        "--close-from",
        "-r",
        "-t",
        "--other-user",
        "-U",
        "-h",
      ].includes(a)
    ) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return args.slice(i);
}

/** Every command an invocation runs: the outer program plus the one behind `sudo` / `doas`. */
export function invocationsOf(command: SimpleCommand): Invocation[] {
  const stripped = stripNeutral(command.argv);
  if (stripped === null) return [];
  const out: Invocation[] = [stripped];
  if (["sudo", "doas", "pkexec"].includes(stripped.program)) {
    const inner = stripNeutral(skipSudoOptions(stripped.args));
    if (inner !== null) out.push(inner);
  }
  return out;
}

export interface WrapperScript {
  kind: "shell" | "eval" | "su";
  script: string;
}

/** The wrapper command's script (`bash -c ...`), or null when the command is not a wrapper. */
export function wrapperScript(inv: Invocation): WrapperScript | null {
  if (inv.program === "eval") return { kind: "eval", script: inv.args.join(" ") };
  if (inv.program === "su") {
    const c = inv.args.indexOf("-c");
    if (c >= 0 && inv.args[c + 1] !== undefined)
      return { kind: "su", script: inv.args[c + 1] as string };
    return null;
  }
  if (!SHELL_PROGRAMS.has(inv.program)) return null;
  for (let i = 0; i < inv.args.length; i += 1) {
    const a = inv.args[i] as string;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a) && inv.args[i + 1] !== undefined) {
      return { kind: "shell", script: inv.args[i + 1] as string };
    }
    if (a === "--command" && inv.args[i + 1] !== undefined) {
      return { kind: "shell", script: inv.args[i + 1] as string };
    }
  }
  return null;
}

/** Every command an invocation of which satisfies `visit`; used to mark commands as covered. */
export function eachInvocation(
  commands: SimpleCommand[],
  visit: (inv: Invocation, command: SimpleCommand) => boolean,
): SimpleCommand[] {
  const matched: SimpleCommand[] = [];
  for (const command of commands) {
    for (const inv of invocationsOf(command)) {
      if (visit(inv, command)) {
        matched.push(command);
        break;
      }
    }
  }
  return matched;
}

export function isKnownCommand(command: SimpleCommand): boolean {
  return eachInvocation([command], (inv) => KNOWN_PROGRAMS.has(inv.program)).length > 0;
}

export function commandLineActivatesVenv(commands: SimpleCommand[]): boolean {
  return commands.some((command) =>
    command.argv.some(
      (token) => /(^|\/)\.?venv\/bin\/activate$/.test(token) || /\/bin\/activate$/.test(token),
    ),
  );
}

/** Whether a line assigns `pattern`'s names: a standalone, prefix or `export` assignment. */
export function assignsName(commands: SimpleCommand[], pattern: RegExp): boolean {
  return commands.some((command) =>
    command.argv.some((word) => pattern.test(ASSIGNMENT.exec(word)?.[1] ?? "")),
  );
}

/** Whether `command` reads the output of an earlier command of the same pipeline (`a | b`). */
export function pipedInto(command: SimpleCommand, commands: readonly SimpleCommand[]): boolean {
  const index = commands.indexOf(command);
  return commands
    .slice(0, Math.max(index, 0))
    .some((c) => c.pipeline === command.pipeline && c.block === command.block);
}
