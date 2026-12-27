import type { SimpleCommand } from "../types.js";
import { baseName, hasArg } from "./cli-args.js";
import { ASSIGNMENT, type Invocation } from "./constants.js";
import { invocationsOf } from "./invocations.js";

/** `git config` options that only read (the long-standing spelling). */
const GIT_CONFIG_READ_OPTIONS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--get-color",
  "--get-colorbool",
  "-l",
  "--list",
]);

/** `git config` options that change the file whatever else the line says. */
const GIT_CONFIG_WRITE_OPTIONS = new Set([
  "--add",
  "--unset",
  "--unset-all",
  "--replace-all",
  "--rename-section",
  "--remove-section",
  "-e",
  "--edit",
]);

/**
 * `git config --global` / `--system` that changes the user's or the system's config file: a value
 * set, an `--unset`, an edit, a section rename (`git config [--global] name value`, the subcommands
 * `set` / `unset` / `edit` / `rename-section` / `remove-section`). Reading it (`--get…`, `--list`,
 * `get`, `list`) changes nothing; plain `git config --list` already prints the global values.
 */
export function gitConfigChangesUserFile(args: string[]): boolean {
  if (args[0] !== "config") return false;
  const rest = args.slice(1);
  if (!hasArg(rest, "--global", "--system")) return false;
  if (rest.some((a) => GIT_CONFIG_WRITE_OPTIONS.has(a))) return true;
  const sub = rest.find((a) => !a.startsWith("-"));
  if (sub === "get" || sub === "list") return false;
  return !rest.some((a) => GIT_CONFIG_READ_OPTIONS.has(a));
}

export function gitPushKind(args: string[]): "force" | "remote-destroy" | "protected" | null {
  if (hasArg(args, "--delete", "--prune") || args.includes("-d")) return "remote-destroy";
  let forced = false;
  const positional: string[] = [];
  for (const a of args) {
    if (
      a === "--force" ||
      a === "-f" ||
      a === "--force-with-lease" ||
      a.startsWith("--force-with-lease=") ||
      a === "--force-if-includes" ||
      a === "--mirror" ||
      a === "--all"
    ) {
      forced = true;
      continue;
    }
    if (a.startsWith("-")) continue;
    positional.push(a);
  }
  const refs = positional.slice(1);
  for (const ref of refs) {
    if (ref.startsWith(":")) return "remote-destroy";
    if (ref.startsWith("+")) forced = true;
  }
  for (const ref of refs) {
    const destination = ref.includes(":") ? ref.slice(ref.indexOf(":") + 1) : ref;
    const branch = destination
      .replace(/^\+/, "")
      .replace(/^refs\/heads\//, "")
      .replace(/^refs\/remotes\/[^/]+\//, "");
    if (branch === "main" || branch === "master" || branch.startsWith("release/"))
      return "protected";
  }
  return forced ? "force" : null;
}

/** Whether `args[i]` is the value of the option before it (`-X GET`, `-f key=value`). */
function isOptionValue(args: string[], i: number): boolean {
  const before = args[i - 1];
  return (
    before !== undefined &&
    [
      "-X",
      "--method",
      "-f",
      "-F",
      "--field",
      "--raw-field",
      "--input",
      "-H",
      "--header",
      "--jq",
      "-q",
      "--template",
      "-t",
      "--hostname",
      "--cache",
      "-p",
      "--preview",
    ].includes(before)
  );
}

/**
 * What a `gh api` call does: `read` for a GET or HEAD without fields, `destroy` for a DELETE,
 * `write` for anything else (another method, or `-f` / `-F` / `--input`, which make it a POST).
 */
export function ghApiMethod(args: string[]): "read" | "write" | "destroy" {
  let method: string | null = null;
  let fields = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "-X" || a === "--method") method = (args[i + 1] ?? "").toUpperCase();
    else if (a.startsWith("--method=")) method = a.slice("--method=".length).toUpperCase();
    else if (/^-X./.test(a)) method = a.slice(2).toUpperCase();
    else if (
      ["-f", "-F", "--field", "--raw-field", "--input"].includes(a) ||
      /^-[fF]./.test(a) ||
      /^--(raw-)?field=/.test(a) ||
      a.startsWith("--input=")
    )
      fields = true;
  }
  if (method === "DELETE") return "destroy";
  // a GraphQL query is a read even though it is sent as a POST; a mutation is a write
  // `args` starts with the `api` subcommand; the endpoint is the first operand after it
  const endpoint = args.find((a, i) => i > 0 && !a.startsWith("-") && !isOptionValue(args, i));
  if (endpoint === "graphql" && (method === null || method === "POST")) {
    // a body from a file (`--input`, `-F query=@q.graphql`) may hold a mutation the review cannot see
    const fromFile = args.some(
      (a, i) => a === "--input" || a.startsWith("--input=") || (/=@/.test(a) && i > 0),
    );
    return fromFile || args.some((a) => /\bmutation\b/.test(a)) ? "write" : "read";
  }
  if (method !== null && method !== "GET" && method !== "HEAD") return "write";
  return fields && method === null ? "write" : "read";
}

export function ghIsSafe(args: string[]): boolean {
  const cleaned = args.filter((a) => !a.startsWith("-"));
  const sub = cleaned[0];
  const action = cleaned[1];
  if (sub === undefined || sub === "search") return true;
  if (sub === "api") return ghApiMethod(args) === "read";
  if (sub === "auth")
    return ["login", "logout", "status", "switch", "setup-git", "token"].includes(action ?? "");
  if (sub === "pr") {
    return [
      "create",
      "edit",
      "comment",
      "view",
      "list",
      "diff",
      "checks",
      "status",
      "ready",
      "review",
    ].includes(action ?? "");
  }
  if (sub === "issue") return ["view", "list", "status"].includes(action ?? "");
  if (sub === "repo") return ["view", "list", "clone"].includes(action ?? "");
  if (sub === "release") return ["view", "list", "download"].includes(action ?? "");
  if (sub === "run") return ["view", "list", "watch", "download"].includes(action ?? "");
  if (sub === "workflow") return ["view", "list", "run"].includes(action ?? "");
  if (sub === "secret" || sub === "variable") return action === "list";
  if (sub === "config") return ["get", "list"].includes(action ?? "");
  if (["label", "gist", "extension", "cache", "ruleset", "org", "project"].includes(sub)) {
    return ["list", "view"].includes(action ?? "");
  }
  return false;
}

/** `gh auth status` with `-t` / `--show-token` prints the login token, like `gh auth token`. */
export function ghStatusShowsToken(args: string[]): boolean {
  const statusAt = args.indexOf("status");
  if (statusAt < 0) return false;
  return args
    .slice(statusAt + 1)
    .some(
      (a) =>
        a === "--show-token" ||
        a.startsWith("--show-token=") ||
        (/^-[A-Za-z]+(?:=.*)?$/.test(a) && (a.split("=")[0] ?? "").includes("t")),
    );
}

/* -------------------------------------------------------------------------------------------- *
 * Git commands that run arbitrary programs
 * -------------------------------------------------------------------------------------------- */

const SHELL_METACHARS = /[|;&<>$`]/;

/** The value is a single plain program from `allowed` (options allowed, no shell syntax). */
function plainProgram(value: string, allowed: ReadonlySet<string>): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (SHELL_METACHARS.test(trimmed)) return false;
  const first = baseName(trimmed.split(/\s+/)[0] ?? "");
  if (!allowed.has(first)) return false;
  // A sub-program named later (`ssh -o ProxyCommand=...`) makes the value an execution surface.
  if (/(?:^|\s)(?:curl|wget|nc|ncat|netcat|socat|telnet|base64|xxd|eval)(?:\s|$)/.test(trimmed)) {
    return false;
  }
  return !trimmed.includes("/dev/tcp");
}

const SSH_PROGRAMS: ReadonlySet<string> = new Set(["ssh"]);
const PAGER_PROGRAMS: ReadonlySet<string> = new Set(["cat", "less", "more", "most", "delta"]);
const EDITOR_PROGRAMS: ReadonlySet<string> = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "emacs",
  "code",
  "ed",
]);

const GIT_ENV_SSH: ReadonlySet<string> = new Set(["GIT_SSH_COMMAND", "GIT_SSH"]);
const GIT_ENV_ALWAYS: ReadonlySet<string> = new Set([
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_CONFIG_PARAMETERS",
  "GIT_EXTERNAL_DIFF",
]);
const GIT_ENV_PAGER: ReadonlySet<string> = new Set(["PAGER", "GIT_PAGER"]);
const GIT_ENV_EDITOR: ReadonlySet<string> = new Set([
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "EDITOR",
  "VISUAL",
]);

/** An environment assignment whose value is a program git runs on its behalf. */
function gitEnvIsDangerous(token: string): boolean {
  const match = ASSIGNMENT.exec(token);
  if (match === null) return false;
  const name = match[1] as string;
  const value = match[2] ?? "";
  if (GIT_ENV_SSH.has(name)) return !plainProgram(value, SSH_PROGRAMS);
  if (GIT_ENV_PAGER.has(name)) return !plainProgram(value, PAGER_PROGRAMS);
  if (GIT_ENV_EDITOR.has(name)) return !plainProgram(value, EDITOR_PROGRAMS);
  if (GIT_ENV_ALWAYS.has(name)) return true;
  return (
    name === "GIT_CONFIG_COUNT" ||
    name.startsWith("GIT_CONFIG_KEY_") ||
    name.startsWith("GIT_CONFIG_VALUE_")
  );
}

/** A config setting that names a program git runs (or an alias that is a shell command). */
function gitConfigIsDangerous(key: string, value: string): boolean {
  const k = key.toLowerCase();
  if (k.startsWith("alias.")) return value.trimStart().startsWith("!");
  if (k === "core.sshcommand") return !plainProgram(value, SSH_PROGRAMS);
  if (k === "core.pager") return !plainProgram(value, PAGER_PROGRAMS);
  if (k === "core.editor" || k === "sequence.editor") {
    return !plainProgram(value, EDITOR_PROGRAMS);
  }
  if (k === "core.askpass" || k === "diff.external" || /^http\..*\.cmd$/.test(k)) return true;
  // hooks, the file system monitor and filter / diff / merge drivers run programs too
  if (k === "core.hookspath" || k === "core.gitproxy") return true;
  if (k === "core.fsmonitor") return !/^(true|false|0|1|yes|no|on|off)$/i.test(value.trim());
  if (
    /^(filter\..*\.(clean|smudge|process)|diff\..*\.(textconv|command)|merge\..*\.driver)$/.test(k)
  ) {
    return true;
  }
  return false;
}

function gitInlineConfigSetting(argv: string[], i: number): string | undefined {
  const a = argv[i] as string;
  if ((a === "-c" || a === "--config") && argv[i + 1] !== undefined) return argv[i + 1];
  if (a.startsWith("--config=")) return a.slice("--config=".length);
  if (a.startsWith("-c") && a.length > 2) return a.slice(2);
  return undefined;
}

function gitInvocationHasDangerousConfig(inv: Invocation): boolean {
  for (let i = 0; i < inv.argv.length; i += 1) {
    const setting = gitInlineConfigSetting(inv.argv, i);
    if (setting === undefined) continue;
    const eq = setting.indexOf("=");
    if (eq > 0 && gitConfigIsDangerous(setting.slice(0, eq), setting.slice(eq + 1))) return true;
  }
  if (inv.args[0] === "config") {
    const configOperands = inv.args.slice(1).filter((a) => !a.startsWith("-"));
    const key = configOperands[0];
    const value = configOperands[1];
    if (key !== undefined && value !== undefined && gitConfigIsDangerous(key, value)) return true;
  }
  return false;
}

/**
 * Whether a git command makes git run a program the review did not see: an executing `-c` config
 * value (`core.sshCommand`, `core.pager`, `diff.external`, `http.*.cmd`, `alias.*=!…`), a config
 * write of one, or an environment override (`GIT_SSH_COMMAND`, `GIT_ASKPASS`, `PAGER`, editors).
 * A value that is a plain ssh/pager/editor command is the tool's own transport and stays allowed.
 */
export function gitRunsArbitraryProgram(command: SimpleCommand): boolean {
  const gitInvocations = invocationsOf(command).filter((inv) => inv.program === "git");
  if (gitInvocations.length === 0) return false;
  if (gitInvocations.some(gitInvocationHasDangerousConfig)) return true;
  // Only the environment prefix (before the git program) can override git's subprocesses; a
  // `PAGER=...` value in `git commit -m PAGER=...` is data.
  const gitIndex = command.argv.findIndex((token) => baseName(token) === "git");
  const prefix = gitIndex < 0 ? [] : command.argv.slice(0, gitIndex);
  return prefix.some((token) => gitEnvIsDangerous(token));
}
