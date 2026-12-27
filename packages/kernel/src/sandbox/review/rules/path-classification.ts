import { baseName, hasPattern, isDeviceIdentifier } from "./cli-args.js";
import type { ConfigClass, ResolvedFacts } from "./constants.js";
import {
  foldCase,
  foldedForms,
  homeForms,
  inside,
  isAncestor,
  patternFitsDotfile,
  segmentMatches,
} from "./paths.js";

const DEVICE_DIRS = [
  // capybara-device's state and per-device directories (never the whole ~/.capybara: a
  // conversation without a project writes in ~/.capybara/workspace/<deviceId>)
  "~/.capybara/device",
  "~/.capybara/devices",
  "~/.config/capybara-device",
  "~/.capybara-device",
  "~/.local/share/capybara-device",
  "~/Library/Application Support/capybara-device",
  "/etc/capybara-device",
  "/var/lib/capybara-device",
].map(foldCase);

const SECRET_HOME_PATHS = [
  ...DEVICE_DIRS.filter((dir) => dir.startsWith("~/")),
  "~/library/keychains",
  "~/.ssh",
  "~/.aws",
  "~/.config/gcloud",
  "~/.azure",
  "~/.kube/config",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.git-credentials",
  "~/.config/gh",
  "~/.npmrc",
  "~/.pypirc",
  "~/.vault-token",
  "~/.terraform.d/credentials.tfrc.json",
  "~/.config/op",
  "~/.gnupg",
  "~/.bash_history",
  "~/.zsh_history",
  "~/.sh_history",
  "~/.history",
  "~/.python_history",
  "~/.node_repl_history",
  "~/.psql_history",
  "~/.mysql_history",
  "~/.local/share/fish/fish_history",
];

/**
 * Home directories that hold credential material. A shell pattern that can expand inside one is a
 * secret read even when it does not spell a secret name (`~/.ssh` followed by a wildcard, or
 * `~/.config/gc*`), and `~/.docker` is included because `config.json` is its credential file.
 */
const SECRET_HOME_DIRS = [
  ...DEVICE_DIRS.filter((dir) => dir.startsWith("~/")),
  "~/library/keychains",
  "~/.ssh",
  "~/.aws",
  "~/.azure",
  "~/.kube",
  "~/.docker",
  "~/.config/gh",
  "~/.config/gcloud",
];

/**
 * A path naming a process's environment (and its glob form): a secret dump. Unanchored on purpose:
 * `/proc/<pid>/root` is a symlink to `/`, so `/proc/self/root/proc/self/environ` names the same
 * file. Any path whose tail is a `/proc/.../environ` component is treated as that file (an ordinary
 * directory named `proc` is unlikely enough to over-ask harmlessly).
 */
const PROC_ENVIRON = /\/proc\/(?:self|thread-self|[^/]+)(?:\/task\/[^/]+)?\/environ[^/]*$/i;

/**
 * Home roots whose next segment names a user's home directory (`/home/<user>`, `/Users/<user>`).
 * A shell pattern there (`/home/*`, `/home/{dev,other}`) expands to a real home directory.
 */
const HOME_ROOTS = ["home", "Users"];

const SYSTEM_SECRETS = [
  "/etc/shadow",
  "/etc/shadow-",
  "/etc/gshadow",
  "/etc/gshadow-",
  "/etc/master.passwd",
  "/etc/pki/tls/private",
  "/etc/krb5.keytab",
  "/library/keychains",
  "/var/db/dslocal/nodes/*/users",
  "/etc/security/passwd",
  "/etc/ssl/private",
  "/dev/tcp",
  "/dev/udp",
  ...DEVICE_DIRS.filter((dir) => dir.startsWith("/")),
].map((path) => path.split("/"));

const HOME_SECRETS = [...new Set([...SECRET_HOME_PATHS, ...SECRET_HOME_DIRS])].map((path) =>
  path.split("/"),
);

/**
 * PATH shims, desktop autostart entries (XDG and KDE), the X session files, the session environment
 * (`environment.d`, KDE's `plasma-workspace/env`) and user systemd data in the home (case-folded):
 * the persistence vectors the sandbox write denies name (`SANDBOX_MANDATORY_WRITE_DENIES`).
 */
const RUN_LATER_HOME_DIRS = [
  "~/.local/bin",
  "~/bin",
  "~/.cargo/bin",
  "~/.config/autostart",
  "~/.config/autostart-scripts",
  "~/.config/plasma-workspace/env",
  "~/.config/environment.d",
  "~/.local/share/systemd",
  "~/.xprofile",
  "~/.xsessionrc",
];

const SYSTEM_RC_FILES = [
  "/etc/profile",
  "/etc/bashrc",
  "/etc/bash.bashrc",
  "/etc/bash.bash_logout",
  "/etc/zshrc",
  "/etc/zshenv",
  "/etc/zprofile",
  "/etc/zlogin",
  "/etc/zlogout",
  "/etc/paths",
];

export const CONFIG_REASONS: Record<ConfigClass, string> = {
  "ask.shell-config":
    "Changes a shell rc file or the global git configuration; this needs approval.",
  "ask.persistence":
    "Installs something that runs later (crontab, a launch agent, a systemd unit or a git hook); this needs approval.",
  "ask.ssh": "Changes or prints SSH keys or configuration; this needs approval.",
  "ask.secret-file": "Prints, copies or changes a credential file; this needs approval each time.",
};

/**
 * Whether a home-relative path (the part after `~/`) can name secret material. A segment may itself
 * carry a shell pattern, which is judged by where it can expand: inside a home secret directory
 * (`.ssh`, `.aws`, `.config/gh`, …), or a dotfile directly in the home directory (`.netr?`). A
 * single literal dotfile also counts, so the suffix of a home-directory glob is judged the same way
 * as the `~/…` path it stands for (`/home/<user>/.netrc` is `~/.netrc`, and so is `/Users/<user>`).
 */
function isSecretHomePath(segments: string[]): boolean {
  for (const dir of SECRET_HOME_DIRS) {
    const secret = dir.slice(2).split("/");
    if (
      segments.length >= secret.length &&
      secret.every((part, i) => segmentMatches(segments[i] as string, part))
    ) {
      return true;
    }
  }
  const basename = segments[0] as string;
  return segments.length === 1 && patternFitsDotfile(basename);
}

/** Check `/proc/<pid>[/task/<tid>]` patterns and patterns standing in for the root `/proc` segment. */
function isProcSecretPattern(absolute: string[]): boolean {
  for (let i = 0; i < absolute.length; i += 1) {
    const segment = absolute[i] as string;
    if (foldCase(segment) === "proc") {
      if (absolute.length > i + 2 && absolute.slice(i + 1).some(hasPattern)) return true;
      continue;
    }
    // A pattern standing in for the root segment itself (`/pr*c/self/environ`): only the root can
    // be the real `/proc`, and it is a process environment only when the tail names `environ`.
    if (i !== 0 || !hasPattern(segment) || !segmentMatches(segment, "proc")) continue;
    const tail = absolute.slice(i + 1);
    const last = tail[tail.length - 1];
    if (tail.length >= 2 && last !== undefined && segmentMatches(last, "environ")) return true;
  }
  return false;
}

/** Check patterns in `/home/<user>`, `/Users/<user>`, or home-root segments (`/ho*`, `/roo?`). */
function isHomeRootSecretPattern(absolute: string[], facts: ResolvedFacts): boolean {
  const [root, user, ...suffix] = absolute;
  if (root === undefined || user === undefined) return false;
  const matchesHomeRoot = HOME_ROOTS.some((literal) => segmentMatches(root, literal));
  // `/home/<pattern>/…` never becomes `~/…`: the user segment is the pattern, so judge only the
  // literal suffix behind it.
  if (matchesHomeRoot && hasPattern(user) && suffix.length > 0) {
    return isSecretHomePath(suffix);
  }
  if (!hasPattern(root)) return false;
  // A root pattern can expand to several home roots at once (`/*` matches `home`, `Users` and
  // `root`), so each interpretation is judged: a false result in one must not hide a hit in the
  // other. `/ho*/…` and `/*/…` are a hit when the user position and suffix are a secret path.
  const homeHit = matchesHomeRoot && suffix.length > 0 && isSecretHomePath(suffix);
  // `/root` is a home directory with no user segment under it: the remainder is the path itself,
  // so `/roo?/.netrc` is `~/.netrc` when root is the owner. The system list independently
  // protects known secret paths under /root for every owner.
  const rootHit =
    (facts.homes.length === 0 || facts.homes.includes("/root")) &&
    segmentMatches(root, "root") &&
    isSecretHomePath([user, ...suffix]);
  return homeHit || rootHit;
}

/**
 * Whether a shell path *pattern* can name a secret. The shell expands a pattern before the command
 * runs, so the value is unknown; it is judged by where it can expand, never by what it spells.
 */
function isSecretPattern(path: string, facts: ResolvedFacts): boolean {
  const absolute = path.split("/").filter((segment) => segment.length > 0);
  if (isProcSecretPattern(absolute)) return true;
  // every home the path lies in is tried; none matching falls through to the checks below
  for (const t of homeForms(path, facts)) {
    if (t.startsWith("~/") && isSecretHomePath(t.slice(2).split("/"))) return true;
  }
  return isHomeRootSecretPattern(absolute, facts);
}

/** A stored * stands for one account or node. A recursive root may end above the secret. */
function reachesSecret(parts: string[], secret: string[], recursive: boolean): boolean {
  return secret.every((part, i) => {
    const segment = parts[i];
    if (segment === undefined) return recursive;
    return part === "*" || segmentMatches(segment, part);
  });
}

function systemSecret(path: string, recursive: boolean): boolean {
  if (!path.startsWith("/")) return false;
  const absolute = foldCase(path).replace(/^\/private\/(etc|var)(?=\/|$)/, "/$1");
  if (/^\/etc\/ssh\/ssh_host_[^/]+_key$/.test(absolute)) return true;
  if (recursive && inside("/etc/ssh", absolute)) return true;
  const parts = absolute === "/" ? [""] : absolute.split("/");
  // A glob can match both /root and /home or /Users. Check both possible home depths.
  const root = parts[1];
  if (root !== undefined) {
    const matchesHome = (suffix: string[]) => {
      const home = ["~", ...suffix];
      return HOME_SECRETS.some((secret) => reachesSecret(home, secret, recursive));
    };
    if (segmentMatches(root, "root") && matchesHome(parts.slice(2))) return true;
    if (HOME_ROOTS.some((name) => segmentMatches(root, name)) && matchesHome(parts.slice(3)))
      return true;
  }
  return SYSTEM_SECRETS.some((secret) => reachesSecret(parts, secret, recursive));
}

/** {@link isSecretPath} without `.env*`: the secrets judged wherever they lie. */
export function isHomeSecretPath(path: string, facts: ResolvedFacts): boolean {
  if (PROC_ENVIRON.test(path) || systemSecret(path, false)) return true;
  // A glob or brace is what the shell expands before the command runs: the path is a secret when
  // it can expand to one, so `cat ~/.netr?` is the same read as `cat ~/.netrc`.
  if (hasPattern(path) && isSecretPattern(path, facts)) return true;
  return foldedForms(path, facts).some((t) =>
    SECRET_HOME_PATHS.some((secret) => t === secret || t.startsWith(`${secret}/`)),
  );
}

export function isSecretPath(path: string, facts: ResolvedFacts): boolean {
  if (isHomeSecretPath(path, facts)) return true;
  const base = baseName(path).toLowerCase();
  return base.startsWith(".env") && !inside(path, facts.workspace);
}

export function containsSecret(path: string, facts: ResolvedFacts): boolean {
  if (systemSecret(path, true)) return true;
  if (facts.homes.some((home) => isAncestor(foldCase(path), foldCase(home)))) return true;
  return foldedForms(path, facts).some((form) => {
    if (!form.startsWith("~")) return false;
    const parts = form.split("/");
    return HOME_SECRETS.some((secret) => reachesSecret(parts, secret, true));
  });
}

/**
 * A home-level sensitive path (shell rc files, `~/.ssh`, `~/.gitconfig`, launch agents, crontab
 * and the secret paths), judged by its absolute path against the owner's home. These rules apply
 * whether or not the path is inside the workspace fact: the workspace's exemption covers ordinary
 * files only, so a project at the owner's home (project root spec §4.3) never makes `~/.bashrc` an
 * ordinary write. (`.env*` stays a secret only outside the workspace: {@link isSecretPath}.)
 */
export function isHomeLevelSensitive(path: string, facts: ResolvedFacts): boolean {
  return isHomeSecretPath(path, facts) || isPersistencePath(path, facts);
}

/** The global git configuration: `~/.gitconfig` (and its lock / backups) or `~/.config/git/config`. */
const isGitConfigForm = (t: string): boolean =>
  t === "~/.gitconfig" || t.startsWith("~/.gitconfig.") || t === "~/.config/git/config";

/** A launch agent or daemon, the owner's or the machine's. */
const isLaunchForm = (t: string): boolean => /^(~|)\/library\/launch(agents|daemons)/.test(t);

/** Logout and editor rc files: read by a program the person starts later, like a shell rc file. */
function isEditorOrLogoutRc(t: string): boolean {
  if (/^~\/\.(bash_logout|zlogout|logout|vimrc|gvimrc|exrc|nanorc|emacs)$/.test(t)) return true;
  return t.startsWith("~/.vim/") || t.startsWith("~/.config/nvim/") || t.startsWith("~/.emacs.d/");
}

/**
 * Home locations whose files run later without the person asking: PATH shims (`~/.local/bin`,
 * `~/bin`, `~/.cargo/bin`), desktop autostart entries, and the work directory of earlier
 * capybara-device releases, `~/capybara-device` (a machine still on one keeps other
 * conversations' background task scripts there). That directory counts only when the workspace is
 * not inside it (on such a release a free conversation's workspace is a directory of it). The
 * current program's tree, `~/.capybara`, needs no rule here: the machine never lets sandboxed work
 * write it beyond the connection's own workspace (`machineWriteRootRefusal`).
 */
function isRunLaterHomePath(t: string, facts: ResolvedFacts): boolean {
  const under = (dir: string) => t === dir || t.startsWith(`${dir}/`);
  if (RUN_LATER_HOME_DIRS.some(under)) return true;
  return (
    under("~/capybara-device") &&
    !foldedForms(facts.workspace, facts).some((w) => w.startsWith("~/capybara-device/"))
  );
}

/** One case-folded {@link homeForms} spelling of a persistence path (patterns in lowercase). */
function isPersistenceForm(t: string, facts: ResolvedFacts): boolean {
  if (isGitConfigForm(t)) return true;
  if (
    /^~\/\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|tcshrc|cshrc|kshrc)$/.test(
      t,
    )
  ) {
    return true;
  }
  if (t === "~/.config/fish/config.fish" || t.startsWith("~/.config/fish/conf.d/")) return true;
  if (isEditorOrLogoutRc(t) || isRunLaterHomePath(t, facts)) return true;
  if (t === "~/.ssh" || t.startsWith("~/.ssh/")) return true;
  if (isLaunchForm(t)) return true;
  if (SYSTEM_RC_FILES.includes(t) || t.startsWith("/etc/profile.d/") || t.startsWith("/etc/zsh/")) {
    return true;
  }
  if (t === "/etc/crontab" || t.startsWith("/var/spool/cron") || t.startsWith("/etc/cron."))
    return true;
  return t.startsWith("~/.config/systemd");
}

export function isPersistencePath(path: string, facts: ResolvedFacts): boolean {
  return foldedForms(path, facts).some((t) => isPersistenceForm(t, facts)) || isGitHook(path);
}

export function isDevicePath(path: string, facts: ResolvedFacts): boolean {
  if (
    foldedForms(path, facts).some((t) => DEVICE_DIRS.some((d) => t === d || t.startsWith(`${d}/`)))
  ) {
    return true;
  }
  // The device binary, its unit file and its launch agent anywhere on disk.
  return isDeviceIdentifier(baseName(path));
}

/** A git hook, in any letter case (a case-insensitive file system names the same directory). */
export const isGitHook = (path: string): boolean => {
  const p = foldCase(path);
  return p.includes("/.git/hooks/") || p.endsWith("/.git/hooks");
};

/** The grant class of a secret or persistence path (judged on every case-folded home spelling). */
export function configClassOf(path: string, facts: ResolvedFacts): ConfigClass {
  const forms = foldedForms(path, facts);
  if (forms.some((t) => t === "~/.ssh" || t.startsWith("~/.ssh/"))) return "ask.ssh";
  if (
    isGitHook(path) ||
    forms.some(
      (t) =>
        isLaunchForm(t) ||
        t === "/etc/crontab" ||
        t.startsWith("/var/spool/cron") ||
        t.startsWith("/etc/cron.") ||
        t.startsWith("~/.config/systemd") ||
        isRunLaterHomePath(t, facts),
    )
  ) {
    return "ask.persistence";
  }
  return isPersistencePath(path, facts) ? "ask.shell-config" : "ask.secret-file";
}
