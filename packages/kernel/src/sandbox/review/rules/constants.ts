import type { RuleOutcome, SimpleCommand } from "../types.js";

/* -------------------------------------------------------------------------------------------- *
 * Shared internal types
 * -------------------------------------------------------------------------------------------- */

export type ParseSuccess<T> = { ok: true; value: T };
export type ParseFailure = { ok: false; unsure: string };
export type DetailedParse = ParseSuccess<SimpleCommand[]> | ParseFailure;

export interface Invocation {
  /** The program's basename, e.g. `rm` for `/bin/rm`. */
  program: string;
  /** The program's token as written (to spot `./scripts/run`). */
  raw: string;
  args: string[];
  argv: string[];
  /** A `git -C DIR` directory the subcommand runs in. */
  dir?: string;
}

export interface ResolvedFacts {
  workspace: string;
  cwd: string;
  /** The home `~` and `$HOME` expand to: the reported one, else the workspace's, else the device's. */
  home: string | null;
  /**
   * Every home the home-level rules are judged against: the reported home, the workspace's
   * `/home/<u>`, `/Users/<u>` or `/root` prefix and the device workspace's, all that differ
   * (project root fix round 2: a reported home never replaces a derived one).
   */
  homes: readonly string[];
  /** Absolute paths this conversation's tool calls wrote before this line (hardening spec R1). */
  written: ReadonlySet<string>;
  /** The entry of a device service launch ({@link ReviewFacts.serviceEntry}), or null. */
  serviceEntry: string | null;
  /** The enforced scope's other write roots ({@link ReviewFacts.writeRoots}), normalized. */
  writeRoots: readonly string[];
}

export interface RuleContext {
  /** Present only on the one exact, kernel-built local service invocation. */
  localEntry?: number | null | undefined;
  facts: ResolvedFacts;
  commands: SimpleCommand[];
  unsure: string | null;
  venv: boolean;
  /** The paths each command's earlier commands in the line write (`printf … > x.py && …`). */
  writtenBefore: ReadonlyMap<SimpleCommand, ReadonlySet<string>>;
}

/** A rule's verdict plus the commands it covered (a command no rule covers makes the line unsure). */
export interface RuleMatch {
  reason: string;
  commands: SimpleCommand[];
  /** The subset whose command itself the rule certifies (a redirect alone certifies only the write). */
  covered?: SimpleCommand[];
}

export type RuleCheck = (ctx: RuleContext) => RuleMatch | null;

export interface Rule {
  id: string;
  outcome: RuleOutcome;
  check: RuleCheck;
}

/**
 * The grant classes of the old `ask.rc-files` (hardening spec R5), so that "allow similar in this
 * session" names something the person can reason about: shell rc files and the global git
 * configuration, things that run later (crontab, launch agents, systemd units, git hooks), SSH keys
 * and configuration, and credential files (asked every time).
 */
export type ConfigClass = "ask.shell-config" | "ask.persistence" | "ask.ssh" | "ask.secret-file";

/* -------------------------------------------------------------------------------------------- *
 * Shared patterns and program catalogs
 * -------------------------------------------------------------------------------------------- */

export const NO_VARS: ReadonlyMap<string, string | null> = new Map();

/** Shell reserved words: a command line with one is a control structure the parser does not model. */
export const RESERVED_WORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "{",
  "}",
  "[[",
  "]]",
  "!",
]);

export const SHELL_PROGRAMS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "fish",
]);

export const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** Prefixes that are never stripped: the command behind them is not trusted by prefix. */
export const NEVER_PREFIX: ReadonlySet<string> = new Set(["watch", "setsid", "flock", "ionice"]);

/** Shell pathname metacharacters: a segment carrying one is a pattern the shell expands first. */
export const SHELL_PATTERN = /[*?[\]{}]/;

/** A whole-word variable reference (`$KUBECONFIG`, `${AWS_CONFIG_FILE}`): a dynamic path value. */
export const BARE_VARIABLE = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;

/** Secret-looking path components: a dynamic word containing one is never a confident read. */
export const SECRET_LOOKING =
  /(^|\/)(\.ssh|\.aws|\.config\/gcloud|\.azure|\.kube|\.docker|\.netrc|\.git-credentials|\.env)/;

/** Environment names that make a program load code or run another program. */
export const CODE_LOADING_ENV =
  /^(LD_[A-Z_]*|DYLD_[A-Z_]*|PATH|PAGER|[A-Z_]*_PAGER|GCONV_PATH|BAT_CONFIG_PATH|RIPGREP_CONFIG_PATH|BASH_ENV|ENV)$/;

export const KEYCHAIN_DUMP = /^(find-.*password|dump-keychain)$/;

export const LAUNCHCTL_CHANGES: readonly string[] = [
  "load",
  "unload",
  "submit",
  "bootstrap",
  "bootout",
  "enable",
  "disable",
  "kickstart",
  "start",
  "stop",
  "remove",
];

/** The device's own program, unit and launch-agent names. */
export const DEVICE_IDENTIFIER =
  /(^|\/)(capybara-device(\.service|\.plist)?|top\.capybara\.device(\.service|\.plist)?)$/;

/** Service subcommands that change state; status/show/list/is-active are reads. */
export const SERVICE_EDIT_ACTIONS: ReadonlySet<string> = new Set([
  "stop",
  "start",
  "restart",
  "reload",
  "daemon-reload",
  "enable",
  "disable",
  "mask",
  "unmask",
  "kill",
  "load",
  "unload",
  "bootstrap",
  "bootout",
  "submit",
  "kickstart",
  // `systemctl edit UNIT` writes a drop-in; `launchctl remove LABEL` (deprecated) unloads it.
  "edit",
  "remove",
]);

export const READ_PROGRAMS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "sed",
  "awk",
  "gawk",
  "ls",
  "ll",
  "tree",
  "find",
  "stat",
  "file",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
  "strings",
  "od",
  "xxd",
  "hexdump",
  "jq",
  "yq",
  "column",
  "nl",
  "pwd",
  "printenv",
  "which",
  "whereis",
  "type",
  "date",
  "echo",
  "printf",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "du",
  "df",
  "id",
  "whoami",
  "uname",
  "hostname",
  "env",
  "ps",
  "lsof",
  "netstat",
  "ss",
  "free",
  "uptime",
  "top",
  "htop",
  "kill",
  "pgrep",
  "pidof",
  "launchctl",
  "crontab",
]);

/**
 * The read programs a line may run after a `cd` out of the write roots: those whose words never
 * name a file they write or a program they run, except through the options `writesByOption`
 * refuses. The interactive and system-changing ones (`less`, `top`, `kill`, `crontab`, `date`,
 * `hostname`, `launchctl`) are left out.
 */
export const AWAY_READS: ReadonlySet<string> = new Set(
  [...READ_PROGRAMS].filter(
    (program) =>
      ![
        "less",
        "more",
        "top",
        "htop",
        "kill",
        "crontab",
        "launchctl",
        "date",
        "hostname",
        "file",
      ].includes(program),
  ),
);

export const DEV_PROGRAMS: ReadonlySet<string> = new Set([
  "node",
  "tsx",
  "ts-node",
  "nodejs",
  "deno",
  "bun",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "pipenv",
  "cargo",
  "rustc",
  "rustup",
  "go",
  "gofmt",
  "make",
  "cmake",
  "ninja",
  "bazel",
  "gradle",
  "gradlew",
  "mvn",
  "mvnw",
  "tsc",
  "vitest",
  "jest",
  "mocha",
  "biome",
  "eslint",
  "prettier",
  "ruff",
  "black",
  "isort",
  "mypy",
  "pyright",
  "pylint",
  "pytest",
  "tox",
  "nox",
  "python",
  "python3",
  "ruby",
  "bundle",
  "rake",
  "composer",
  "php",
  "dotnet",
  "swift",
  "swiftc",
  "clang",
  "clang++",
  "gcc",
  "g++",
  "cc",
  "javac",
  "java",
  "kotlin",
  "kotlinc",
  "scala",
  "sbt",
  "mix",
  "elixir",
  "erl",
  "Rscript",
  "julia",
  "perl",
  "lua",
  "base64",
  "basenc",
  "source",
  ".",
  "next",
  "vite",
  "nuxt",
  "ng",
  "flask",
  "rails",
  "cd",
  "pushd",
  "popd",
  "export",
  "set",
  "unset",
  "alias",
  "unalias",
  "umask",
  "wait",
  "true",
  "false",
  "test",
  "[",
  ":",
  "sleep",
  "seq",
]);

export const SAFE_SERVE_PROGRAMS: ReadonlySet<string> = new Set([
  "open",
  "xdg-open",
  "sensible-browser",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "firefox",
  "safari",
  "http-server",
  "serve",
  "nodemon",
  "uvicorn",
  "gunicorn",
  "hypercorn",
  "daphne",
]);

export const NETWORK_PROGRAMS: ReadonlySet<string> = new Set([
  "curl",
  "wget",
  "nc",
  "netcat",
  "ncat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "lftp",
  "telnet",
  "socat",
  "openssl",
  "dig",
  "nslookup",
  "host",
  "ping",
  "ping6",
  "traceroute",
  "tracepath",
]);

export const INSTALLERS: ReadonlySet<string> = new Set([
  "brew",
  "port",
  "snap",
  "flatpak",
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "zypper",
  "apk",
  "pacman",
]);

export const WRITE_PROGRAMS: ReadonlySet<string> = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "mkdir",
  "touch",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "mv",
  "cp",
  "install",
  "ln",
  "dd",
  "sed",
  "perl",
]);

/** The programs some rule understands; an unknown program is never certified by a redirect alone. */
export const KNOWN_PROGRAMS: ReadonlySet<string> = new Set([
  ...READ_PROGRAMS,
  ...DEV_PROGRAMS,
  ...SHELL_PROGRAMS,
  ...NETWORK_PROGRAMS,
  ...SAFE_SERVE_PROGRAMS,
  ...WRITE_PROGRAMS,
  "git",
  "gh",
  "docker",
  "kill",
  "pkill",
  "killall",
  "launchctl",
  "crontab",
  "security",
  "find",
  "tar",
  "unzip",
  "zip",
  "gzip",
  "gunzip",
  "vim",
  "nano",
]);

/** Programs whose non-option arguments name files (so a dynamic value there is a path). */
export const FILE_READERS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "sed",
  "awk",
  "gawk",
  "find",
  "stat",
  "file",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "md5",
  "md5sum",
  "shasum",
  "sha256sum",
  "strings",
  "od",
  "xxd",
  "hexdump",
  "jq",
  "yq",
  "column",
  "nl",
  "realpath",
  "readlink",
  "du",
  "ls",
  "tree",
  "unzip",
  "zip",
  "gzip",
  "gunzip",
  "tar",
]);

export const FILE_ARGUMENT_PROGRAMS: ReadonlySet<string> = new Set([
  ...FILE_READERS,
  ...WRITE_PROGRAMS,
]);

/** Long options whose `--name=VALUE` value names a local file to read or write. */
export const FILE_LONG_OPTIONS: ReadonlySet<string> = new Set([
  "--file",
  "--output",
  "--upload-file",
  "--post-file",
  "--body-file",
  "--directory",
  "--input",
]);
