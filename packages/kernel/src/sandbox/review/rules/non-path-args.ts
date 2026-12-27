import type { SimpleCommand } from "../types.js";
import { operands } from "./cli-args.js";
import type { Invocation } from "./constants.js";
import { invocationsOf } from "./invocations.js";

/** docker options that take a value, so its positional operands can be found. */
const DOCKER_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-a",
  "--attach",
  "-c",
  "--cpu-shares",
  "--cidfile",
  "--cpuset-cpus",
  "--device",
  "-e",
  "--env",
  "--env-file",
  "--entrypoint",
  "-f",
  "--file",
  "-h",
  "--hostname",
  "-l",
  "--label",
  "--label-file",
  "--log-driver",
  "--log-opt",
  "-m",
  "--memory",
  "--mount",
  "--name",
  "--net",
  "--net-alias",
  "--network",
  "-p",
  "--publish",
  "--platform",
  "--restart",
  "--runtime",
  "--security-opt",
  "--stop-signal",
  "--stop-timeout",
  "--target",
  "-t",
  "--tag",
  "--tmpfs",
  "-u",
  "--user",
  "-v",
  "--volume",
  "--volumes-from",
  "-w",
  "--workdir",
]);

/** sed options that take a value (so its script operand can be found). */
const SED_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-e", "--expression", "-f", "--file"]);

/** awk options that take a value (so its program operand can be found). */
const AWK_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-f", "--file", "-v", "-F"]);

/** grep options that take a value (so its pattern operand can be found). */
const GREP_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "-d",
  "--directories",
  "-D",
  "--devices",
  "--include",
  "--exclude",
  "--exclude-dir",
]);

const GIT_REF_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "checkout",
  "switch",
  "branch",
  "push",
  "pull",
  "fetch",
  "merge",
  "rebase",
  "tag",
  "remote",
  "cherry-pick",
  "revert",
  "reset",
]);

interface Collector {
  add: (value: string | undefined) => void;
  values: (flags: readonly string[]) => void;
  positional: () => string[];
  hasAttachedFile: (letter: string) => boolean;
}

function createCollector(args: string[], out: Map<string, number>): Collector {
  const add = (value: string | undefined): void => {
    if (value === undefined) return;
    if (value.includes("@") || value.includes("<")) return;
    out.set(value, (out.get(value) ?? 0) + 1);
  };
  // `-x VALUE`, `-xVALUE`, `--long VALUE`, `--long=VALUE`.
  const values = (flags: readonly string[]): void => {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] as string;
      for (const flag of flags) {
        if (a === flag) {
          add(args[i + 1]);
        } else if (flag.startsWith("--") && a.startsWith(`${flag}=`)) {
          add(a.slice(flag.length + 1));
        } else if (!flag.startsWith("--") && a.startsWith(flag) && a.length > flag.length) {
          add(a.slice(flag.length));
        }
      }
    }
  };
  const positional = (): string[] => args.filter((a) => !a.startsWith("-"));
  // An attached short `-fVALUE` (sed/awk/grep read a file) is not a script/pattern operand.
  const hasAttachedFile = (letter: string): boolean =>
    args.some((a) => a.startsWith(`-${letter}`) && !a.startsWith("--") && a.length > 2);
  return { add, values, positional, hasAttachedFile };
}

function addGitNonPathArgs(inv: Invocation, c: Collector): void {
  c.values(["-m", "--message", "-b", "--branch", "--author"]);
  // `-c NAME=VALUE` / `--config NAME=VALUE`: a config value, not a local file path.
  for (let i = 0; i < inv.argv.length; i += 1) {
    const a = inv.argv[i] as string;
    if ((a === "-c" || a === "--config") && inv.argv[i + 1] !== undefined) c.add(inv.argv[i + 1]);
    else if (a.startsWith("--config=")) c.add(a.slice("--config=".length));
    else if (a.startsWith("-c") && a.length > 2) c.add(a.slice(2));
  }
  const pos = c.positional();
  const sub = pos[0];
  // Refs and remotes of these subcommands are not local file paths.
  if (GIT_REF_SUBCOMMANDS.has(sub ?? "")) {
    for (const p of pos.slice(1)) c.add(p);
  }
  // `git clone <repo> [dir]`: the repository is a URL or a remote spec.
  if (sub === "clone") c.add(operands(inv.args.slice(1))[0]);
}

function addGrepNonPathArgs(args: string[], c: Collector): void {
  const explicit = args.some(
    (a) =>
      ["-e", "--regexp", "-f", "--file"].includes(a) ||
      a.startsWith("--regexp=") ||
      a.startsWith("--file="),
  );
  c.values(["-e", "--regexp"]);
  if (!explicit && !c.hasAttachedFile("f")) c.add(operands(args, GREP_VALUE_OPTIONS)[0]);
}

function addSedNonPathArgs(args: string[], c: Collector): void {
  const explicit = args.some(
    (a) =>
      a === "-e" ||
      a === "--expression" ||
      a === "-f" ||
      a === "--file" ||
      a.startsWith("--expression=") ||
      a.startsWith("--file="),
  );
  c.values(["-e", "--expression"]);
  if (!explicit && !c.hasAttachedFile("f")) c.add(operands(args, SED_VALUE_OPTIONS)[0]);
}

function addHttpNonPathArgs(c: Collector): void {
  // The last operand is the URL; an earlier one is an option value (`-o FILE`, `-T FILE`).
  const pos = c.positional();
  c.add(pos[pos.length - 1]);
  c.values([
    "-H",
    "--header",
    "-X",
    "--request",
    "-A",
    "--user-agent",
    "-e",
    "--referer",
    "-u",
    "--user",
    "-b",
    "--cookie",
    "--url",
    "-w",
    "--write-out",
    "--post-data",
    "--body-data",
    "--method",
  ]);
  c.values([
    "-d",
    "--data",
    "--data-binary",
    "--data-raw",
    "--data-urlencode",
    "-F",
    "--form",
    "--json",
  ]);
}

function addGhNonPathArgs(c: Collector): void {
  // `--body-file` and other file flags are not listed: they name a file gh reads.
  c.values([
    "-t",
    "--title",
    "-b",
    "--body",
    "-H",
    "--head",
    "-B",
    "--base",
    "-R",
    "--repo",
    "-l",
    "--label",
    "-a",
    "--assignee",
    "--reviewer",
    "-m",
    "--milestone",
  ]);
}

function addDockerNonPathArgs(args: string[], c: Collector): void {
  // docker's positional operands are images, container commands and arguments, not local paths.
  for (const p of operands(args, DOCKER_VALUE_OPTIONS)) c.add(p);
  c.values([
    "-t",
    "--tag",
    "--name",
    "-e",
    "--env",
    "-l",
    "--label",
    "-p",
    "--publish",
    "-u",
    "--user",
    "-w",
    "--workdir",
    "--network",
    "--net",
    "--platform",
    "--entrypoint",
    "--restart",
  ]);
}

/**
 * Raw argument values in a clearly non-path position of a known program: a commit message, a
 * branch/ref name, a script name, a search pattern, a header, a data payload or a URL. An
 * unresolved variable there is ordinary text, so it must not turn a routine command into ask or
 * unsure. A value that names a file (`@file`, `<file`, sed/awk `-f FILE`) is never listed. Values
 * are counted, so the same word in a file position (`git commit -m $X -F $X`) is still checked.
 */
export function nonPathArguments(inv: Invocation): Map<string, number> {
  const out = new Map<string, number>();
  const { program, args } = inv;
  const c = createCollector(args, out);

  if (program === "git") {
    addGitNonPathArgs(inv, c);
  } else if (["npm", "pnpm", "yarn", "bun"].includes(program)) {
    const pos = c.positional();
    const run = pos.indexOf("run") >= 0 ? pos.indexOf("run") : pos.indexOf("run-script");
    if (run >= 0) c.add(pos[run + 1]);
  } else if (["grep", "egrep", "fgrep", "rg", "ag", "ack"].includes(program)) {
    addGrepNonPathArgs(args, c);
  } else if (program === "sed") {
    addSedNonPathArgs(args, c);
  } else if (program === "awk" || program === "gawk") {
    const explicit = args.some((a) => a === "-f" || a === "--file" || a.startsWith("--file="));
    if (!explicit && !c.hasAttachedFile("f")) c.add(operands(args, AWK_VALUE_OPTIONS)[0]);
  } else if (program === "curl" || program === "wget") {
    addHttpNonPathArgs(c);
  } else if (program === "gh") {
    addGhNonPathArgs(c);
  } else if (program === "docker") {
    addDockerNonPathArgs(args, c);
  } else if (program === "echo" || program === "printf") {
    for (const a of args) c.add(a);
  }
  return out;
}

/** Every non-path argument value of a command, with how many times it may be subtracted. */
export function nonPathTokens(command: SimpleCommand): Map<string, number> {
  const out = new Map<string, number>();
  for (const inv of invocationsOf(command)) {
    for (const [value, count] of nonPathArguments(inv)) {
      out.set(value, (out.get(value) ?? 0) + count);
    }
  }
  return out;
}

/** Subtract one allowlisted occurrence of `token`; false when it has none left. */
export function consumeNonPath(allowed: Map<string, number>, token: string): boolean {
  const count = allowed.get(token) ?? 0;
  if (count <= 0) return false;
  allowed.set(token, count - 1);
  return true;
}
