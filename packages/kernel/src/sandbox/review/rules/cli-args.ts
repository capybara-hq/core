import { BARE_VARIABLE, DEVICE_IDENTIFIER, SECRET_LOOKING, SHELL_PATTERN } from "./constants.js";

export function baseName(token: string): string {
  const slash = token.lastIndexOf("/");
  return slash < 0 ? token : token.slice(slash + 1);
}

export const hasPattern = (segment: string): boolean => SHELL_PATTERN.test(segment);

export const isDeviceIdentifier = (value: string): boolean => DEVICE_IDENTIFIER.test(value);

export const isUrlLike = (value: string): boolean =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^https?:/i.test(value);

export function hasArg(args: string[], ...values: string[]): boolean {
  return args.some((a) => values.includes(a) || values.some((v) => a.startsWith(`${v}=`)));
}

export function hasInPlace(args: string[]): boolean {
  return args.some(
    (a) =>
      a === "--in-place" ||
      a.startsWith("--in-place=") ||
      a === "-i" ||
      (a.startsWith("-i") && !a.startsWith("--")),
  );
}

export function nonOptionArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

/** Options of cp/mv/install/ln/git-clone that consume the next word as their value. */
export const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-t",
  "--target-directory",
  "-S",
  "--suffix",
  "-m",
  "--mode",
  "-o",
  "--owner",
  "-g",
  "--group",
  "--depth",
  "--branch",
  "-b",
  "--origin",
  "--upload-pack",
  "-u",
  "--reference",
  "--separate-git-dir",
  "--config",
  "-c",
  "--filter",
  "--jobs",
  "--template",
  "--shallow-since",
  "--shallow-exclude",
  "--revision",
]);

/**
 * The positional operands of an argument list, skipping options and the values of
 * {@link VALUE_OPTIONS} (`cp -t /etc/profile.d evil.sh` has one operand, `evil.sh`).
 */
export function operands(
  args: string[],
  valueOptions: ReadonlySet<string> = VALUE_OPTIONS,
): string[] {
  const out: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (afterDashDash) {
      out.push(a);
      continue;
    }
    if (a === "--") {
      afterDashDash = true;
      continue;
    }
    if (a.startsWith("--")) {
      // `--target-directory=/etc` carries its value inline; `--depth 1` does not.
      if (!a.includes("=") && valueOptions.has(a)) i += 1;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      // GNU clustering: in `-rt DIR` / `-Dt DIR` the value-taking letter is last and the next word
      // is its value; `-tDIR` carries the value inline.
      const letters = a.slice(1);
      const index = [...letters].findIndex((letter) => valueOptions.has(`-${letter}`));
      if (index >= 0 && index === letters.length - 1) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** `cp -t DIR` / `cp -rt DIR` / `cp --target-directory=DIR`: a copy-like command's destination. */
export function targetDirectory(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "--target-directory" && args[i + 1] !== undefined) return args[i + 1] as string;
    if (a.startsWith("--target-directory=")) return a.slice("--target-directory=".length);
    // `-t DIR`, `-rt DIR`, `-Dt DIR` (GNU clustering: the value-taking `t` is last).
    if (/^-[A-Za-z]*t$/.test(a) && args[i + 1] !== undefined) return args[i + 1] as string;
    // `-tDIR`, `-rtDIR`: the value is attached.
    const attached = /^-[A-Za-z]*t(.+)$/.exec(a);
    if (attached !== null) return attached[1] as string;
  }
  return null;
}

/** Whether a short-option argument (`-pe`, `-x`) carries the letter `letter`. */
export function shortOptionHas(args: string[], letter: string): boolean {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
}

/** Whether `arg` is `--NAME` or `--NAME=…` with NAME an abbreviation (>= `min` letters) of `long`. */
export function longOption(arg: string, long: string, min = 1): boolean {
  if (!arg.startsWith("--")) return false;
  const name = arg.slice(2).split("=")[0] as string;
  return name.length >= min && long.startsWith(name);
}

/** A short option cluster (`-fo`) carrying one of `letters`. */
export function shortCluster(arg: string, letters: string): boolean {
  if (!/^-[^-]/.test(arg)) return false;
  return [...arg.slice(1)].some((letter) => letters.includes(letter));
}

export function venvBinary(raw: string): boolean {
  return /(^|\/)\.?venv\/bin\//.test(raw) || /(^|\/)env\/bin\//.test(raw);
}

export function isIgnoredDevice(path: string): boolean {
  return (
    path === "-" ||
    ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero", "/dev/random"].includes(
      path,
    )
  );
}

/** `host:path`, `user@host:path` or a URL: scp/sftp/rsync write to the remote, not locally. */
export function isRemoteSpec(path: string): boolean {
  if (
    path.startsWith("/") ||
    path.startsWith("./") ||
    path.startsWith("../") ||
    path.startsWith("~")
  )
    return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return true;
  return /^[^/]*:/.test(path);
}

/** The directory `git clone <url>` creates by default (`https://host/x/y.git` -> `y`). */
export function repoName(url: string): string | undefined {
  const cleaned = url.replace(/\/+$/, "");
  const tail = cleaned.slice(cleaned.lastIndexOf("/") + 1);
  const name = tail.slice(tail.lastIndexOf(":") + 1).replace(/\.git$/, "");
  return name.length > 0 ? name : undefined;
}

/** The last path segment of a URL's path (`https://h/a/x.sh?q` -> `x.sh`), or null. */
export function urlBaseName(url: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/]+(\/[^?#]*)/i.exec(url);
  const name = match?.[1]?.split("/").pop();
  return name === undefined || name === "" ? null : name;
}

export function looksLikePath(token: string): boolean {
  if (token.length === 0 || token === "-" || token.startsWith("-")) return false;
  return (
    token.startsWith("/") ||
    token.startsWith("~") ||
    token.startsWith(".") ||
    token.startsWith("$HOME") ||
    token.includes("/")
  );
}

/** Curl strips one matching surrounding `"…"` pair from an `@file` / `<file` / upload value. */
export function stripQuotePair(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

/** A path argument as written: plain, `@file` (curl), `file=@path`, or `--flag=value`. */
export function pathCandidates(token: string): string[] {
  const out: string[] = [];
  const add = (value: string): void => {
    const fromAt = value.startsWith("@") || value.includes("@");
    let candidate = value.startsWith("@") ? value.slice(1) : value;
    // `-F file=@path`, `-d@path`: the file is after the first `@`.
    const at = candidate.indexOf("@");
    if (at >= 0) candidate = candidate.slice(at + 1);
    // A nested pair of quotes around the value (`@"/home/dev/.ssh/id_rsa"`) is not part of the
    // path: curl strips it, and a quoted path is what a reviewer must treat as the file it names.
    candidate = stripQuotePair(candidate);
    // An `@file` is a file even without a slash (`@$FILE` names one just as `@./file` does).
    if (
      (fromAt || looksLikePath(candidate)) &&
      candidate.length > 0 &&
      candidate !== "-" &&
      !out.includes(candidate)
    ) {
      out.push(candidate);
    }
  };
  if (token.startsWith("@") && token.length > 1) add(token.slice(1));
  // Attached short-option values that name files: `-d@file`, `-Tfile`, `-Ffile=@path`, `-ofile`,
  // `awk -fprog`, `sed -fscript`.
  const attached = /^-(?:d|f|T|F|o|D|O)(.+)$/.exec(token);
  if (attached !== null && attached[1] !== undefined) add(attached[1]);
  const eq = token.indexOf("=");
  if (eq > 0) add(token.slice(eq + 1));
  const literal = stripQuotePair(token);
  if (looksLikePath(literal)) out.push(literal);
  // A whole-word variable names whatever path it holds (`cat $KUBECONFIG`): dynamic, not a literal
  // word. It is carried as a candidate so the rules can treat an unresolved value as uncertain.
  if (BARE_VARIABLE.test(token) && !out.includes(token)) out.push(token);
  return out;
}

/**
 * Whether a word is a concrete file path worth resolving statically for a read. Ordinary shell
 * patterns (`grep "src/.*$" src/`), command substitutions (`cat $(pwd)/package.json`) and URLs are
 * not: their unresolved text must not turn routine reads into `unsure`. A `$HOME`-leading word or
 * one that names a secret component still is.
 */
export function isConcretePathWord(candidate: string): boolean {
  // A URL is not a local file path; `rg "http://$host/api"` stays a read.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) || /^https?:/i.test(candidate)) return false;
  if (candidate.startsWith("/") || candidate.startsWith("~")) return true;
  if (candidate.startsWith("./") || candidate.startsWith("../")) return true;
  if (/^\$(?:\{HOME\}|HOME)(?=\/|$)/.test(candidate)) return true;
  // A whole-word variable is a path word whose value is dynamic (`cat $KUBECONFIG`); when it cannot
  // be resolved the read is uncertain, never a confident allow.
  if (BARE_VARIABLE.test(candidate)) return true;
  if (SECRET_LOOKING.test(candidate)) return true;
  // A path-like word with a simple variable is concrete: if the variable is unresolved, the read
  // falls to `unsure` rather than `allow` (`cat $X/config`).
  if (
    /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(candidate) &&
    (candidate.includes("/") || candidate.startsWith("."))
  ) {
    return true;
  }
  if (/[*?[\]{}|&;<>()$`\\'"\s]/.test(candidate)) return false;
  return candidate.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(candidate);
}

export function isUnresolvedDynamic(token: string): boolean {
  if (token.includes("{}")) return true; // xargs' placeholder: the real path comes from stdin
  const withoutHome = token
    .replace(/\$\{HOME\}/g, "")
    .replace(/\$HOME/g, "")
    .replace(/~/g, "");
  return /[$`]/.test(withoutHome);
}

/** The part of a path before its first glob segment: `rm -rf /home/*` deletes `/home`. */
export function globBase(path: string): string {
  const parts = path.split("/");
  const index = parts.findIndex((part) => part.includes("*") || part.includes("?"));
  if (index < 0) return path;
  return parts.slice(0, index).join("/") || "/";
}

/** A shell glob as an anchored regular expression over a full path. */
export function globRegex(pattern: string): RegExp {
  let source = "";
  for (const ch of pattern) {
    if (ch === "*") source += "[^/]*";
    else if (ch === "?") source += "[^/]";
    else source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i");
}
