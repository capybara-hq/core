import type { SimpleCommand } from "../types.js";
import { baseName, globRegex } from "./cli-args.js";
import {
  DEV_PROGRAMS,
  type Invocation,
  type RuleContext,
  SHELL_PATTERN,
  SHELL_PROGRAMS,
} from "./constants.js";
import { pipedInto, wrapperScript } from "./invocations.js";
import { cwdOf, expandPath } from "./paths.js";

/**
 * Interpreters and the options that make them run code written on the command line (hardening
 * spec R1): `python3 -c`, `node -e`, `perl -e` … run whatever the line says, which no rule can read,
 * so they are not development commands. A short option counts when its cluster carries the letter
 * (`python3 -Ic`, `perl -ne`).
 */
const INLINE_CODE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  python: ["-c"],
  python2: ["-c"],
  python3: ["-c"],
  pypy: ["-c"],
  pypy3: ["-c"],
  node: ["-e", "--eval", "-p", "--print"],
  nodejs: ["-e", "--eval", "-p", "--print"],
  bun: ["-e", "--eval", "-p", "--print"],
  tsx: ["-e", "--eval", "-p", "--print"],
  "ts-node": ["-e", "--eval", "-p", "--print"],
  ruby: ["-e"],
  perl: ["-e", "-E"],
  php: ["-r"],
  lua: ["-e"],
  Rscript: ["-e"],
  julia: ["-e", "-E", "--eval"],
  elixir: ["-e", "--eval"],
  osascript: ["-e"],
  swift: ["-e"],
  scala: ["-e"],
};

/** Programs that run a script file named as their first operand (or read one from stdin). */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set([
  ...Object.keys(INLINE_CODE_OPTIONS),
  "deno",
  "source",
  ".",
  ...SHELL_PROGRAMS,
]);

/** The script-runner families whose option tables {@link RUNNER_OPTIONS} keys by. */
function runnerFamily(program: string): string {
  if (/^(python[0-9.]*|pypy3?)$/.test(program)) return "python";
  if (["node", "nodejs", "bun", "tsx", "ts-node"].includes(program)) return "node";
  if (SHELL_PROGRAMS.has(program)) return "shell";
  return program;
}

/**
 * Per family: the options that take the next word as their value (so it is not the script), and
 * the ones whose value is itself code the runner loads first (`node -r ./x.js`, `ruby -r`).
 */
const RUNNER_OPTIONS: Readonly<
  Record<string, { value: readonly string[]; preload: readonly string[] }>
> = {
  python: { value: ["-W", "-X", "--check-hash-based-pycs"], preload: [] },
  node: {
    value: [
      "-r",
      "--require",
      "--import",
      "--loader",
      "--experimental-loader",
      "--env-file",
      "--conditions",
      "-C",
      "--title",
      "--tsconfig",
      "-P",
      "--project",
      "-O",
      "--compiler-options",
      "--cwd",
      "--config",
      "--preload",
    ],
    preload: ["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"],
  },
  deno: {
    value: [
      "--config",
      "-c",
      "--import-map",
      "--lock",
      "--cert",
      "--location",
      "--seed",
      "--env-file",
    ],
    preload: [],
  },
  shell: { value: ["-o", "+o", "-O", "+O", "--rcfile", "--init-file"], preload: [] },
  ruby: { value: ["-r", "-I", "-C"], preload: ["-r"] },
  perl: { value: ["-I", "-M"], preload: [] },
  php: { value: ["-c", "-d", "-f"], preload: [] },
  lua: { value: ["-l"], preload: [] },
};

const NO_OPTIONS: { value: readonly string[]; preload: readonly string[] } = {
  value: [],
  preload: [],
};

/** The subcommands of a script runner that run no script file (`tsx watch` runs the next one). */
const RUNNER_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  tsx: ["watch"],
};

/**
 * Packages a package runner may fetch and run as development tools without the review reading
 * them: the development programs this table already allows, plus the usual locally installed
 * project tools. Matched by exact bare name only (no scope, no `npm:` alias, no tag other than a
 * version), so `npx @evil/tsc` or `npx tsc@npm:evil` is not this list.
 */
const RUNNER_TOOLS: ReadonlySet<string> = new Set([
  "playwright",
  "prisma",
  "turbo",
  "changeset",
  "husky",
  "lint-staged",
  "tailwindcss",
  "nx",
  "wrangler",
  "drizzle-kit",
  "astro",
  "storybook",
  "rollup",
  "webpack",
  "esbuild",
  "nodemon",
  "concurrently",
  "typescript",
  "vite-node",
]);

/** Scoped packages matched exactly by {@link RUNNER_TOOLS}' rule. */
const RUNNER_SCOPED_TOOLS: ReadonlySet<string> = new Set([
  "@biomejs/biome",
  "@playwright/test",
  "@changesets/cli",
]);

/** Options of a package manager or runner that take the next word as their value. */
const PM_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--dir",
  "-C",
  "--filter",
  "-F",
  "--workspace",
  "-w",
  "--prefix",
  "--cwd",
  "--registry",
  "--userconfig",
  "--reporter",
  "--loglevel",
  "--python",
  "-p",
  "--with",
  "--from",
  "--project",
  "--directory",
  "--env-file",
  "--index-url",
  "--extra-index-url",
  "-n",
  "--name",
]);

/** Project-environment launchers whose `run` subcommand runs another program. */
const ENV_LAUNCHERS: ReadonlySet<string> = new Set([
  "uv",
  "poetry",
  "pipenv",
  "pdm",
  "hatch",
  "rye",
  "conda",
]);

/** The file extensions of scripts: a word with one names a file a runner or launcher would run. */
const SCRIPT_FILE =
  /\.(py|pyw|js|mjs|cjs|ts|mts|cts|tsx|jsx|sh|bash|zsh|fish|rb|pl|php|lua|[rR]|jl|exs?|swift|scala|go)$/;

const RISK_INLINE = "Runs code written inline for an interpreter; the review cannot read it.";
const RISK_FETCHED = "Runs a package or module it fetches; the review cannot read its code.";
const RISK_STDIN = "Feeds code to an interpreter on its standard input; the review cannot read it.";
const RISK_URL = "Runs code from a URL or package registry; the review cannot read it.";
const RISK_WROTE = "Runs a file this conversation wrote; the review cannot vouch for its code.";

/** The option table of a script runner. */
const optionsOf = (program: string) => RUNNER_OPTIONS[runnerFamily(program)] ?? NO_OPTIONS;

/** The first operand of `args` (skipping options and their values) and what follows it. */
function subcommandOf(args: string[]): {
  sub: string | undefined;
  rest: string[];
  options: string[];
} {
  const options: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "--") return { sub: args[i + 1], rest: args.slice(i + 2), options };
    if (a.startsWith("-")) {
      options.push(a);
      if (!a.includes("=") && PM_VALUE_OPTIONS.has(a)) {
        options.push(args[i + 1] ?? "");
        i += 1;
      }
      continue;
    }
    return { sub: a, rest: args.slice(i + 1), options };
  }
  return { sub: undefined, rest: [], options };
}

/**
 * Package runners: they fetch a package and run it (`npx rimraf`, `pnpm dlx`, `uvx`, `deno x`).
 * `name` is the package (null when an option chooses or relocates what is fetched, which the review
 * cannot vouch for: `--package`, `--registry`, `--from`, `--with`), `rest` its arguments.
 */
function runnerPackage(inv: Invocation): { name: string | null; rest: string[] } | undefined {
  const { program, args } = inv;
  let rest: string[] | null = null;
  let options: string[] = [];
  if (["npx", "pnpx", "bunx", "uvx"].includes(program)) rest = args;
  else if (["pnpm", "yarn", "npm", "bun", "pipx", "uv", "deno"].includes(program)) {
    const top = subcommandOf(args);
    options = top.options;
    if ((program === "pnpm" || program === "yarn") && top.sub === "dlx") rest = top.rest;
    else if (program === "npm" && (top.sub === "exec" || top.sub === "x")) rest = top.rest;
    else if (program === "bun" && top.sub === "x") rest = top.rest;
    else if (program === "pipx" && top.sub === "run") rest = top.rest;
    else if (program === "uv" && top.sub === "tool" && top.rest[0] === "run")
      rest = top.rest.slice(1);
    else if (program === "deno" && (top.sub === "x" || top.sub === "install")) rest = top.rest;
  }
  if (rest === null) return undefined;
  const relocated = (a: string): boolean =>
    /^(--package|--registry|--userconfig|--from|--with|--index-url|--extra-index-url)(=|$)/.test(
      a,
    ) ||
    a === "-p" ||
    a === "-c" ||
    a === "--call";
  if (options.some(relocated)) return { name: null, rest: [] };
  const inner = subcommandOf(rest);
  if (inner.options.some(relocated)) return { name: null, rest: [] };
  return { name: inner.sub ?? null, rest: inner.rest };
}

/**
 * The tool a runner package spec names when it is a known development tool: a bare name (or one
 * of {@link RUNNER_SCOPED_TOOLS}) with at most a version, never an alias (`npm:`, `jsr:`, a URL, a
 * git or file spec); otherwise null.
 */
function knownRunnerTool(spec: string): string | null {
  const scoped = /^(@[a-z0-9-]+\/[a-z0-9._-]+)(?:@[0-9][0-9A-Za-z.+-]*)?$/.exec(spec);
  if (scoped !== null)
    return RUNNER_SCOPED_TOOLS.has(scoped[1] as string) ? (scoped[1] as string) : null;
  const bare = /^([a-z0-9][a-z0-9._-]*)(?:@[0-9][0-9A-Za-z.+-]*)?$/.exec(spec);
  if (bare === null) return null;
  const name = bare[1] as string;
  return DEV_PROGRAMS.has(name) || RUNNER_TOOLS.has(name) ? name : null;
}

/**
 * Launchers that run another program in a project environment (`uv run`, `poetry run`, `pnpm
 * exec`, `yarn node`, `bundle exec`, `bun run`): the program they launch, judged as if it ran
 * directly; undefined when `inv` launches nothing.
 */
function launchedInvocation(inv: Invocation): Invocation | undefined {
  const { program, args } = inv;
  const top = subcommandOf(args);
  const after = (rest: string[]): string[] => {
    const inner = subcommandOf(rest);
    return inner.sub === undefined ? [] : [inner.sub, ...inner.rest];
  };
  let launched: string[] | undefined;
  if (ENV_LAUNCHERS.has(program) && top.sub === "run") launched = after(top.rest);
  else if (program === "bundle" && top.sub === "exec") launched = top.rest;
  else if (program === "pnpm" || program === "yarn" || program === "bun") {
    if (top.sub === "exec" || (program === "bun" && top.sub === "run")) launched = after(top.rest);
    else if (top.sub !== undefined && (top.sub in INLINE_CODE_OPTIONS || /[/.]/.test(top.sub))) {
      launched = [top.sub, ...top.rest];
    }
  }
  if (launched === undefined || launched.length === 0) return undefined;
  const raw = launched[0] as string;
  return { program: baseName(raw), raw, args: launched.slice(1), argv: launched };
}

/** Whether a short or long option of `inv` makes its interpreter run code given inline. */
function inlineCodeOption(inv: Invocation): boolean {
  if (inv.program === "deno") return inv.args[0] === "eval";
  const options = INLINE_CODE_OPTIONS[inv.program];
  if (options === undefined) return false;
  const values = optionsOf(inv.program).value;
  const letters = options.filter((o) => /^-[A-Za-z]$/.test(o)).map((o) => o.slice(1));
  const longs = options.filter((o) => o.startsWith("--"));
  for (let i = 0; i < inv.args.length; i += 1) {
    const a = inv.args[i] as string;
    if (a === "--") return false;
    if (longs.some((l) => a === l || a.startsWith(`${l}=`))) return true;
    if (/^-[A-Za-z]+$/.test(a)) {
      if ([...a.slice(1)].some((letter) => letters.includes(letter))) return true;
      // `python -m module`: what follows is the module's own arguments
      if (a === "-m") return false;
      if (values.includes(a)) i += 1;
      continue;
    }
    if (a.startsWith("-") || a.startsWith("+")) {
      if (values.includes(a)) i += 1;
      continue;
    }
    // the first operand is the script; what follows is the script's own arguments
    return false;
  }
  return false;
}

function resolveDenoScriptArgs(args: string[]): string[] | undefined {
  if (args[0] === "run" || args[0] === "serve") return args.slice(1);
  const first = subcommandOf(args).sub;
  if (first === undefined || !(first.includes("/") || SCRIPT_FILE.test(first))) return undefined;
  return args;
}

/**
 * The runner's operands after its options: the first is the script (or `-` for stdin); null when
 * there is none (it reads stdin or starts a REPL), undefined when the runner runs something else
 * (`python -m pytest`, `deno test`, `bun install`).
 */
function scriptOperand(inv: Invocation): string | null | undefined {
  const args = inv.program === "deno" ? resolveDenoScriptArgs(inv.args) : inv.args;
  if (args === undefined) return undefined;
  const subcommands = RUNNER_SUBCOMMANDS[inv.program] ?? [];
  const values = optionsOf(inv.program).value;
  const isShell = runnerFamily(inv.program) === "shell";
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "--") return args[i + 1] ?? null;
    if (a === "-") return "-";
    if (a === "-m") return undefined;
    if (a.startsWith("-") || (a.startsWith("+") && isShell)) {
      if (!a.includes("=") && values.includes(a)) i += 1;
      continue;
    }
    if (subcommands.includes(a)) continue;
    // `bun install`, `bun test`: a bun subcommand or package script, not a file
    if (inv.program === "bun" && !a.includes("/") && !SCRIPT_FILE.test(a)) return undefined;
    return a;
  }
  return null;
}

/** The module `python -m <module>` runs, as the files it may load (`a.b` -> `a/b.py`, `a/b/__main__.py`). */
function moduleFiles(inv: Invocation): string[] {
  if (runnerFamily(inv.program) !== "python") return [];
  const index = inv.args.indexOf("-m");
  const module = index < 0 ? undefined : inv.args[index + 1];
  if (module === undefined || !/^[A-Za-z_][\w.]*$/.test(module)) return [];
  const path = module.replaceAll(".", "/");
  return [`${path}.py`, `${path}/__main__.py`, `${path}/__init__.py`];
}

/** The values of a runner's preload options (`node -r ./x.js`, `--import`, `ruby -r`). */
function preloadValues(inv: Invocation): string[] {
  const preload = optionsOf(inv.program).preload;
  const out: string[] = [];
  for (let i = 0; i < inv.args.length; i += 1) {
    const a = inv.args[i] as string;
    const eq = a.indexOf("=");
    if (eq > 0 && preload.includes(a.slice(0, eq))) out.push(a.slice(eq + 1));
    else if (preload.includes(a) && inv.args[i + 1] !== undefined)
      out.push(inv.args[i + 1] as string);
  }
  return out;
}

/**
 * Whether a path word names something this conversation (or an earlier command of the line)
 * wrote: compared without case (macOS file systems ignore it), a glob matched against every
 * written path, and a cloned directory counting for everything under it.
 */
function writtenMatcher(command: SimpleCommand, ctx: RuleContext): (word: string) => boolean {
  const written = [...ctx.facts.written, ...(ctx.writtenBefore.get(command) ?? [])].map((p) =>
    p.toLowerCase(),
  );
  const cwd = cwdOf(command, ctx.facts);
  return (word) => {
    const resolved = expandPath(word, ctx.facts, cwd, command.vars);
    if (resolved === null) return false;
    const path = resolved.toLowerCase();
    if (SHELL_PATTERN.test(word)) {
      const re = globRegex(path);
      return written.some((w) => re.test(w.endsWith("/**") ? w.slice(0, -3) : w));
    }
    return written.some((w) => (w.endsWith("/**") ? path.startsWith(w.slice(0, -2)) : w === path));
  };
}

function toolSpecificInterpreterRisk(
  inv: Invocation,
  written: (word: string) => boolean,
): { handled: true; risk: string | null } | { handled: false } {
  if (inv.program === "go" && inv.args[0] === "run") {
    const target = subcommandOf(inv.args.slice(1)).sub;
    if (target === undefined) return { handled: true, risk: null };
    if (target.includes("@") || /^[a-z0-9-]+(\.[a-z0-9-]+)+\//i.test(target)) {
      return { handled: true, risk: RISK_FETCHED };
    }
    return { handled: true, risk: written(target) ? RISK_WROTE : null };
  }
  if (inv.program === "make" || inv.program === "gmake") {
    const file = inv.args.find((_, i) =>
      ["-f", "--file", "--makefile"].includes(inv.args[i - 1] ?? ""),
    );
    if (file === "-" || file === "/dev/stdin") return { handled: true, risk: RISK_STDIN };
    return { handled: true, risk: written(file ?? "Makefile") ? RISK_WROTE : null };
  }
  if (["awk", "gawk", "mawk", "nawk"].includes(inv.program)) {
    const program = inv.args.find((a) => !a.startsWith("-"));
    const runsCmd =
      program !== undefined && /\bsystem\s*\(|\|\s*getline|print[^;]*\|\s*"/.test(program);
    return { handled: true, risk: runsCmd ? RISK_INLINE : null };
  }
  if (inv.program === "sed") {
    const scripts = inv.args.filter((a, i) => !a.startsWith("-") || inv.args[i - 1] === "-e");
    const runsCmd = scripts.some((sc) =>
      /(^|[;\n])\s*e(\s|$)|\/[gpiImMw0-9]*e[gpiImMw0-9]*\s*$/.test(sc),
    );
    return { handled: true, risk: runsCmd ? RISK_INLINE : null };
  }
  return { handled: false };
}

function scriptRunnerRisk(
  inv: Invocation,
  command: SimpleCommand,
  ctx: RuleContext,
  written: (word: string) => boolean,
): string | null {
  if (inlineCodeOption(inv)) return RISK_INLINE;
  if (SHELL_PROGRAMS.has(inv.program) && wrapperScript(inv) !== null) return null;
  if (preloadValues(inv).some((value) => written(value))) return RISK_WROTE;
  if (moduleFiles(inv).some((file) => written(file))) return RISK_WROTE;
  const script = scriptOperand(inv);
  if (script === undefined) return null;
  if (script === null || script === "-") {
    const fed = command.redirects.some((r) => r.op === "<") || pipedInto(command, ctx.commands);
    return fed ? RISK_STDIN : null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(script) || /^(npm|jsr):/.test(script)) return RISK_URL;
  return written(script) ? RISK_WROTE : null;
}

/**
 * Why running `inv` is code the review cannot read (hardening spec R1), or null when it is an
 * ordinary development command: inline code (also through a launcher such as `uv run` or `pnpm
 * exec`), a fetched package or module, code fed on stdin or from a URL, a program whose own
 * script language runs commands (`awk` `system()`, `sed` `e`), or a file this conversation (or an
 * earlier command of the line) wrote — run directly, as a script, a preload or a module.
 */
export function interpreterRisk(
  inv: Invocation,
  command: SimpleCommand,
  ctx: RuleContext,
): string | null {
  const launched = launchedInvocation(inv);
  if (launched !== undefined) return interpreterRisk(launched, command, ctx);
  const written = writtenMatcher(command, ctx);
  const cwd = cwdOf(command, ctx.facts);
  const pkg = runnerPackage(inv);
  if (pkg !== undefined) {
    const tool = pkg.name === null ? null : knownRunnerTool(pkg.name);
    if (tool === null) return RISK_FETCHED;
    // a local bin the conversation replaced is not the tool any more
    if (written(`${cwd}/node_modules/.bin/${baseName(tool)}`)) return RISK_WROTE;
    return SCRIPT_RUNNERS.has(tool)
      ? interpreterRisk({ ...inv, program: tool, raw: tool, args: pkg.rest }, command, ctx)
      : null;
  }
  const toolRisk = toolSpecificInterpreterRisk(inv, written);
  if (toolRisk.handled) return toolRisk.risk;
  if (!SCRIPT_RUNNERS.has(inv.program)) {
    // a program run by its path (`./x.sh`, `bin/tool`) or by its script name
    return (inv.raw.includes("/") || SCRIPT_FILE.test(inv.raw)) && written(inv.raw)
      ? RISK_WROTE
      : null;
  }
  return scriptRunnerRisk(inv, command, ctx, written);
}
