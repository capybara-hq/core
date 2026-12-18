import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
} from "@capybara-hq/plugin-sdk/device-protocol";
import {
  ApiError,
  authorizeLocal,
  type FetchFn,
  giveUpAtDeployment,
  programVersion,
  type ReplacementToken,
  token,
} from "../api.js";
import type { Command } from "../args.js";
import {
  connectionDir,
  connectionLine,
  connectionsDir,
  DEVICE_ID_PATTERN,
  ensureMachineFile,
  listConnections,
  longestSocketPath,
  socketPathProblem,
} from "../connections.js";
import { CONSENT_FILE, ConsentStore } from "../consent/consent-store.js";
import {
  CONSENT_TEXT,
  type ConsentLanguage,
  consentLanguage,
  LOGIN_QUESTION,
  OUTSIDE_SANDBOX_QUESTION,
} from "../consent/texts.js";
import { linuxAppArmorRestriction } from "../exec/apparmor.js";
import { overlayUpperProblem } from "../exec/overlay-fs.js";
import { STAGED_RUNTIME_DIR } from "../exec/runtime-source.js";
import { SANDBOX_INSTALL_HINT } from "../exec/sandbox-messages.js";
import { prepareDeviceDir } from "../exec/shared.js";
import { hasStores, inspectStores } from "../logout-evidence.js";
import {
  acquireMutation,
  ConnectionBusy,
  type MutationHandle,
  withLogoutOwner,
} from "../logout-ownership.js";
import { type OperationRecord, readOperations } from "../operations.js";
import { isAlive, parsePidFile, pidPath } from "../pid.js";
import {
  type CrashAt,
  checkOriginal,
  commitOnce,
  originalFor,
  ReloginBlocked,
  type ReloginOutcome,
  recoverLogin,
  resumeRelogin,
  stageReplacement,
} from "../relogin.js";
import { oldStateDirs } from "../rules/fixed.js";
import { hasLoginService } from "../service/installed.js";
import {
  type Credential,
  DEFAULT_MAX_FRAME_BYTES,
  deviceDir,
  deviceWorkspace,
  GENERATION_POINTER,
  OLD_FORMAT_FILES,
  readGeneration,
  removeOldFormatFiles,
  selectCredential,
  syncDir,
  writeCredential,
} from "../state.js";

/**
 * `broken`: the sandbox's dependencies are here, but a command run the way every sandboxed
 * command runs failed (Linux): the install is defective, and `login` refuses rather than connect a
 * device whose every command would fail. Without `broken` the sandbox is only missing: `login`
 * connects and says what to install.
 */
type SandboxResult = { ok: true } | { ok: false; reason: string; broken?: true };

/**
 * The OS sandbox check `login` uses (default: the runtime's dependency check, then on Linux one
 * command run the way every sandboxed command runs, loaded on demand).
 */
export type SandboxCheck = () => SandboxResult | Promise<SandboxResult>;

async function checkSandbox(
  check: SandboxCheck | undefined,
  machineDir: string,
  home: string,
  platform: NodeJS.Platform,
  sysctl: ((path: string) => string | undefined) | undefined,
): Promise<SandboxResult> {
  // AppArmor's restriction stops every sandboxed command: refused with the fix, not connected
  // (light: no sandbox runtime is loaded for it)
  if (platform === "linux") {
    const appArmor = linuxAppArmorRestriction(sysctl);
    if (appArmor) return { ok: false, reason: appArmor, broken: true };
  }
  if (check !== undefined) return check();
  const { sandboxAvailability, linuxSandboxProbe } = await import("../exec/sandbox-check.js");
  const available = sandboxAvailability();
  if (!available.ok || platform !== "linux") return available;
  const probed = await linuxSandboxProbe({ stateDir: machineDir, home });
  return probed.ok ? probed : { ...probed, broken: true };
}

/**
 * What keeps this machine directory from serving at all, found before the person approves
 * anything: a socket path over the limit (there is no setting that moves `~/.capybara/device`),
 * and on Linux a file system that cannot hold the overlays of sandboxed commands.
 */
function machineDirProblem(
  machineDir: string,
  platform: NodeJS.Platform,
  filesystemProblem: (dir: string) => string | undefined,
): string | undefined {
  return (
    socketPathProblem(longestSocketPath(machineDir)) ??
    (platform === "linux" ? filesystemProblem(machineDir) : undefined)
  );
}

/** The line `login` prints when sandboxed work cannot run here (no OS sandbox). */
export function restrictedUnavailableLoginLine(reason: string): string {
  return (
    `The OS sandbox is unavailable on this machine (${reason}), so sandboxed work cannot run ` +
    `here yet: ${SANDBOX_INSTALL_HINT}.`
  );
}

export interface LoginDeps {
  /** `~/.capybara/device`: the login goes into `connections/<deviceId>/` under it. */
  machineDir: string;
  home: string;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  openBrowser?: (url: string) => void;
  out?: (line: string) => void;
  err?: (line: string) => void;
  platform?: NodeJS.Platform;
  arch?: string;
  hostname?: string;
  /** Whether the OS sandbox can run here (default: the runtime's check); injectable for tests. */
  sandboxAvailable?: SandboxCheck;
  /**
   * Linux: why the machine directory cannot hold the overlays of sandboxed commands (default:
   * its file system type, `overlayUpperProblem`); injectable for tests.
   */
  filesystemProblem?: (dir: string) => string | undefined;
  /** Linux: reads a `/proc/sys/...` value (default: the file); injectable for tests. */
  sysctl?: (path: string) => string | undefined;
  /** Asks one question on the terminal; absent when standard input is not one. */
  ask?: (question: string) => Promise<string>;
  /** Reads one line of standard input, undefined at its end: the `--json` answer. */
  readLine?: () => Promise<string | undefined>;
  /** The language of the consent text and the question (default: the environment's). */
  lang?: ConsentLanguage;
  /** The environment (default: this process's): where an earlier release kept its state. */
  env?: NodeJS.ProcessEnv;
  /** A test seam: called after each durable step of a re-login; a throw is a crash there. */
  crashAt?: CrashAt;
}

/**
 * The login question (device model spec §6.1), default No: whether trusted platform plugins may
 * run programs on this computer as the owner. With `--json` it is a `question` event answered by
 * one line `{ "answer": "yes" | "no" }`; without a terminal it is not asked (No).
 */
async function askMaximum(
  id: "host-services" | "outside-sandbox",
  o: {
    json: boolean;
    lang: ConsentLanguage;
    emit: (event: Record<string, unknown>) => void;
    ask: ((question: string) => Promise<string>) | undefined;
    readLine: () => Promise<string | undefined>;
  },
): Promise<boolean> {
  const question = id === "host-services" ? LOGIN_QUESTION : OUTSIDE_SANDBOX_QUESTION;
  const questionText = (lang: ConsentLanguage) => question[lang].replace(/\s*\[y\/N\]$/, "");
  if (o.json) {
    o.emit({
      event: "question",
      id,
      text: { zh: questionText("zh"), en: questionText("en") },
    });
    const line = await o.readLine();
    try {
      return (JSON.parse(line ?? "") as { answer?: unknown }).answer === "yes";
    } catch {
      return false;
    }
  }
  if (o.ask === undefined) return false;
  const answer = (await o.ask(`${question[o.lang]} `)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

const SLOW_DOWN_STEP_SECONDS = 5;

function defaultOpen(platform: NodeJS.Platform) {
  return (url: string): void => {
    const bin = platform === "darwin" ? "open" : "xdg-open";
    try {
      const child = spawn(bin, [url], { stdio: "ignore", detached: true });
      child.on("error", () => {});
      child.unref();
    } catch {
      // The URL is printed anyway.
    }
  };
}

/**
 * Prepares the machine directory before the person approves anything: `machine.json` of this
 * format, and the directory private. An existing directory other users can reach is tightened to
 * 0700 when it is this user's; one owned by another user is refused (it is not ours to change).
 */
function prepareMachineDir(machineDir: string): void {
  ensureMachineFile(machineDir);
  const st = statSync(machineDir);
  if ((st.mode & 0o077) === 0) return;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(
      `${machineDir} belongs to another user and others can open it; ` +
        "make it yours, or log in as the user who owns it",
    );
  }
  chmodSync(machineDir, 0o700);
}

/**
 * Creates `d` (0700) unless it exists; returns why it cannot be used: not a directory, a symlink
 * included. The check comes before the mkdir, so nothing is created through a symlink.
 */
function ensurePrivateDir(d: string): string | undefined {
  try {
    if (!lstatSync(d).isDirectory()) return `${d} is not a directory (a symlink?)`;
    return undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      return `${d} cannot be examined (${(e as Error).message})`;
    }
  }
  mkdirSync(d, { mode: 0o700 });
  syncDir(dirname(d));
  return undefined;
}

/** A string with at least one character. */
function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/** "host · org · device (id)" of a served connection, or its id when it cannot be listed. */
function servedLine(machineDir: string, deviceId: string): string {
  try {
    const c = listConnections(machineDir).find((x) => x.deviceId === deviceId);
    if (c !== undefined) return connectionLine(c);
  } catch {
    // only the message loses detail
  }
  return deviceId;
}

/** Normalises the deployment URL: http(s) origin plus optional path prefix, no trailing slash. */
export function normalizeUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`--url is not a valid URL: ${raw}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("--url must start with https:// or http://");
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** `login`: the device authorization flow. Returns the exit code. */
export async function login(
  cmd: Extract<Command, { command: "login" }>,
  deps: LoginDeps,
): Promise<number> {
  const stdout = deps.out ?? ((l) => console.log(l));
  const err = deps.err ?? ((l) => console.error(l));
  const json = cmd.json === true;
  // With --json stdout carries only JSON events; the human lines go to stderr.
  const out = json ? err : stdout;
  const emit = (event: Record<string, unknown>): void => {
    if (json) stdout(JSON.stringify(event));
  };
  /** A failed login: the human line, plus the JSON error event. */
  const fail = (code: string, message: string, exit: number): number => {
    err(message);
    emit({ event: "error", code, message });
    return exit;
  };
  const fetchFn = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const platform = deps.platform ?? process.platform;
  const lang = deps.lang ?? consentLanguage({ platform });
  const arch = deps.arch ?? process.arch;

  let baseUrl: string;
  try {
    baseUrl = normalizeUrl(cmd.url);
  } catch (e) {
    return fail("invalid_url", (e as Error).message, 2);
  }
  if (platform !== "darwin" && platform !== "linux") {
    return fail(
      "unsupported_platform",
      "capybara-device runs on macOS and Linux. On Windows run it inside WSL2.",
      1,
    );
  }
  // Before the person approves anything: a credential the kernel issues must have a place here.
  try {
    prepareMachineDir(deps.machineDir);
  } catch (e) {
    return fail(
      "machine_dir_unusable",
      `Cannot use ${deps.machineDir}: ${(e as Error).message}`,
      1,
    );
  }
  {
    const problem = machineDirProblem(
      deps.machineDir,
      platform,
      deps.filesystemProblem ?? overlayUpperProblem,
    );
    if (problem !== undefined)
      return fail("machine_dir_unusable", `Cannot use ${deps.machineDir}: ${problem}.`, 1);
  }
  // also before the person approves anything: one command run as every sandboxed command runs
  const available = await checkSandbox(
    deps.sandboxAvailable,
    deps.machineDir,
    deps.home,
    platform,
    deps.sysctl,
  );
  if (!available.ok && available.broken)
    return fail(
      "sandbox_broken",
      `Sandboxed commands fail on this machine: ${available.reason}. Fix this, then log in again.`,
      1,
    );

  const crash = deps.crashAt ?? (() => {});
  // Interrupted re-logins of this deployment first, before any code: an unsent one is discarded,
  // one that may have been sent is resolved (never committed again). A finished recovery ends
  // the login; one that stays blocked leaves the other connections usable.
  {
    const recovered = await recoverOpenRelogins(deps.machineDir, baseUrl, fetchFn, crash, {
      out,
      err,
      emit,
    });
    if (recovered.finished > 0) return recovered.blocked > 0 ? 1 : 0;
  }

  let mutation: MutationHandle | undefined;
  /** Asks the two consent questions after printing the consent text: a fresh consent. */
  const askConsent = async (): Promise<{ outsideSandbox: boolean; hostServices: boolean }> => {
    out(CONSENT_TEXT[lang]);
    // One iterator preserves both answers even when stdin receives them in one write.
    const input =
      json && !deps.readLine
        ? (await import("node:readline")).createInterface({
            input: process.stdin,
            terminal: false,
          })
        : undefined;
    const lines = input?.[Symbol.asyncIterator]();
    const choices = {
      json,
      lang,
      emit,
      ask: deps.ask,
      readLine: deps.readLine ?? (async () => (await lines?.next())?.value),
    };
    try {
      const hostServices = await askMaximum("host-services", choices);
      const outsideSandbox = await askMaximum("outside-sandbox", choices);
      return { outsideSandbox, hostServices };
    } finally {
      input?.close();
    }
  };
  try {
    const auth = await authorizeLocal(fetchFn, baseUrl, {
      name: (deps.hostname ?? hostname()).slice(0, 64) || "device",
      os: platform,
      arch,
      programVersion: programVersion(),
      protocol: DEVICE_DIAL_IN_PROTOCOL,
    });
    out(
      lang === "zh"
        ? `打开 ${auth.verificationUriComplete} 并确认验证码 ${auth.userCode}`
        : `Open ${auth.verificationUriComplete} and confirm the code ${auth.userCode}`,
    );
    emit({
      event: "verification",
      url: auth.verificationUriComplete,
      userCode: auth.userCode,
      expiresIn: auth.expiresIn,
    });
    if (cmd.browser && !json)
      (deps.openBrowser ?? defaultOpen(platform))(auth.verificationUriComplete);

    let interval = Number.isFinite(auth.interval) && auth.interval >= 1 ? auth.interval : 5;
    const expiresIn = Number.isFinite(auth.expiresIn) && auth.expiresIn > 0 ? auth.expiresIn : 600;
    let waited = 0;
    for (;;) {
      await sleep(interval * 1000);
      waited += interval;
      try {
        const granted = await token(fetchFn, baseUrl, auth.deviceCode);
        // The deployment names the device: it becomes a directory name only once it is safe.
        if (typeof granted.deviceId !== "string" || !DEVICE_ID_PATTERN.test(granted.deviceId)) {
          return fail(
            "invalid_device_id",
            `The deployment returned the device id ${JSON.stringify(granted.deviceId)}, which ` +
              'is not 1 to 128 letters, digits, "_" or "-"; nothing was stored. Report this to ' +
              "the deployment's administrator.",
            1,
          );
        }
        const deviceId = granted.deviceId;
        if (granted.kind === "replacement")
          return await replaceDevice(granted, {
            ...deps,
            baseUrl,
            fetchFn,
            crash,
            out,
            err,
            emit,
            fail,
            askConsent,
            lang,
            platform,
          });
        if (granted.kind !== "issued")
          return fail(
            "invalid_grant",
            "The deployment answered with a login this program does not know; nothing was stored. " +
              "Update capybara-device, or report this to the deployment's administrator.",
            1,
          );
        // the connection's writes wait for no logout and race none
        try {
          mutation = await acquireMutation({ machineDir: deps.machineDir, deviceId });
        } catch (e) {
          if (!(e instanceof ConnectionBusy)) throw e;
          return fail("connection_busy", e.message, 1);
        }
        const connDir = connectionDir(deps.machineDir, deviceId);
        // A new device goes only into a destination never used: never over another connection,
        // its record, its stores or a credential of any generation.
        const used = destinationInUse(deps.machineDir, deviceId, {
          deployment: baseUrl,
          orgId: granted.orgId,
        });
        if (used !== undefined) {
          // Nothing was written. The credential stays only in memory: give it up at once, so
          // the deployment does not keep a sign-in this computer will never use.
          const gaveUp = await giveUpAtDeployment(fetchFn, baseUrl, granted.credential);
          return fail(
            "device_id_in_use",
            `This computer already has a connection for device ${deviceId} ` +
              `(${servedLine(deps.machineDir, deviceId)}: ${used}); nothing was stored. ` +
              (gaveUp.result === "acknowledged"
                ? `The new sign-in was given up at ${baseUrl}, so the device shows as logged out ` +
                  "there; settle or log out this connection, then log in again."
                : issuedButUnstored(baseUrl, deviceId)),
            1,
          );
        }
        // lstat before any mkdir: a symlinked connections/ or connection directory is refused
        // (the listing never follows one) and nothing is created at its target
        for (const d of [connectionsDir(deps.machineDir), connDir]) {
          const problem = ensurePrivateDir(d);
          if (problem !== undefined) return fail("machine_dir_unusable", problem, 1);
        }
        chmodSync(connDir, 0o700);
        // the device's own directory and its workspace sit in ~/.capybara, beside the state
        const dir = deviceDir(deps.machineDir, deviceId);
        const workspace = deviceWorkspace(deps.machineDir, deviceId);
        // Recreates a lost directory, marker or root: the device starts afresh.
        prepareDeviceDir(dir, workspace);
        // the old format is never read: what it left in this connection or the state directory
        // goes; other connections are never swept
        for (const d of [connDir, deps.machineDir])
          try {
            const removed = removeOldFormatFiles(d);
            // the staged runtime of a connection whose program is not running is staged again
            // at its next start. Preserve it even if a PID file cannot be verified by ps.
            const staged = join(d, STAGED_RUNTIME_DIR);
            if (d !== deps.machineDir && existsSync(staged) && !existsSync(pidPath(d))) {
              rmSync(staged, { recursive: true, force: true });
              out(
                lang === "zh"
                  ? `已清理运行时缓存 ${staged}，下次启动时将重新生成。`
                  : `Cleared cached runtime at ${staged}. It will be staged again at the next start.`,
              );
            }
            if (removed.length > 0)
              out(
                lang === "zh"
                  ? `已删除 ${d} 中的旧格式文件：${removed.join("、")}`
                  : `Removed old-format files from ${d}: ${removed.join(", ")}`,
              );
          } catch (e) {
            err(
              lang === "zh"
                ? `无法清理 ${d} 中的旧格式文件或运行时缓存：${(e as Error).message}`
                : `Cannot remove old-format files or cached runtime from ${d}: ${(e as Error).message}`,
            );
          }
        /** Why sandboxed work cannot run here: the OS sandbox is missing. */
        let noSandbox: string | undefined;
        if (!available.ok) noSandbox = available.reason;
        const { outsideSandbox: outside, hostServices: host } = await askConsent();
        try {
          new ConsentStore(connDir).initialize(outside, host, granted.credential);
          writeCredential(connDir, {
            url: baseUrl,
            connectUrl: granted.connectUrl,
            credential: granted.credential,
            orgId: granted.orgId,
            deviceId,
            dir,
            protocol: DEVICE_PROTOCOL_VERSION,
            reconnectGraceSeconds: granted.reconnectGraceSeconds,
            maxFrameBytes: granted.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
            // names only when they say something: an empty one shows as the id instead
            ...(nonEmpty(granted.deviceName) && { deviceName: granted.deviceName }),
            ...(nonEmpty(granted.orgName) && { orgName: granted.orgName }),
          });
        } catch (e) {
          // issued at the deployment, not stored here: never retried, never cleaned up by itself
          return fail(
            "login_not_stored",
            `The login of the new device ${deviceId} could not be stored ` +
              `(${(e as Error).message}). ${issuedButUnstored(baseUrl, deviceId)}`,
            1,
          );
        }
        // the state directory of an earlier release goes once the new login is stored: it holds
        // credentials of devices this program no longer serves
        for (const old of oldStateDirs(deps.home, deps.env ?? process.env)) {
          if (old === deps.machineDir || !existsSync(old)) continue;
          // only what is certainly an old state directory goes: `XDG_CONFIG_HOME=$HOME` names
          // ~/capybara-device, which held people's working directories in old releases
          if (!isOldStateDir(old)) {
            out(
              lang === "zh"
                ? `已保留 ${old}，无法确认这是旧版本的状态目录。`
                : `Left ${old} in place: it does not look like the state directory of an earlier release`,
            );
            continue;
          }
          try {
            const left = removeOldState(old);
            out(
              lang === "zh"
                ? left.length === 0
                  ? `已删除旧版本的状态目录 ${old}。`
                  : `已清理旧版本的状态。${old} 中仍有其他文件，已保留：${left.join("、")}。`
                : left.length === 0
                  ? `Removed the state directory of an earlier release: ${old}`
                  : `Removed the state of an earlier release. Left ${old} (holds files that are not state: ${left.join(", ")})`,
            );
          } catch (e) {
            err(
              lang === "zh"
                ? `无法清理旧版本的状态目录 ${old}：${(e as Error).message}`
                : `Cannot remove the state directory of an earlier release ${old}: ${(e as Error).message}`,
            );
          }
        }
        emit({ event: "done", deviceId, orgId: granted.orgId, dir, workspace, replaced: false });
        loggedInLines(out, lang, {
          deviceId,
          workspace,
          replaced: false,
          noSandbox,
          installed: hasLoginService(deps.home, platform, deviceId),
        });
        return 0;
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        if (e.code === "device_sign_in.slow_down") interval += SLOW_DOWN_STEP_SECONDS;
        else if (
          e.code === "device_sign_in.authorization_pending" ||
          e.status === 0 ||
          e.status >= 500
        ) {
          // Keep polling at the normal interval: pending, a network blip or a server error.
        } else if (e.code === "device_sign_in.expired") {
          return fail(
            "device_sign_in.expired",
            "The code expired before it was approved. Run `capybara-device login` again.",
            1,
          );
        } else if (e.code === "device_sign_in.denied") {
          return fail("device_sign_in.denied", "The login was denied in the browser.", 1);
        } else throw e;
        if (waited >= expiresIn) {
          return fail(
            "device_sign_in.expired",
            "The code expired before it was approved. Run `capybara-device login` again.",
            1,
          );
        }
      }
    }
  } catch (e) {
    return fail(
      e instanceof ApiError ? e.code : "login_failed",
      `login failed: ${(e as Error).message}`,
      1,
    );
  } finally {
    mutation?.release();
  }
}

/** A real directory (not a symlink) owned by this user. */
function isOwnDirectory(path: string): boolean {
  try {
    const st = lstatSync(path);
    const uid = process.getuid?.();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

/** A regular file, not a symlink. */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * An earlier release's state directory: owned by this user, not a symlink, and holding its
 * markers (`machine.json`, or a `connections/<id>/credential.json` reached without following a
 * symlink).
 */
export function isOldStateDir(dir: string): boolean {
  if (!isOwnDirectory(dir)) return false;
  if (isRegularFile(join(dir, "machine.json"))) return true;
  const connections = join(dir, "connections");
  if (!isOwnDirectory(connections)) return false;
  try {
    return readdirSync(connections).some((id) => {
      const entry = join(connections, id);
      return isOwnDirectory(entry) && isRegularFile(join(entry, "credential.json"));
    });
  } catch {
    return false;
  }
}

/** The top-level entries an earlier release's state directory held: the only ones removed. */
const OLD_STATE_TOP_FILES: readonly string[] = ["machine.json"];
const OLD_STATE_TOP_DIRS: readonly string[] = ["run", ".install-cache", "operation-runtime"];
/** The files an earlier release kept in each `connections/<id>`: the only ones removed there. */
const OLD_STATE_CONNECTION_FILES: readonly string[] = [
  "credential.json",
  "state.lock",
  "pid",
  "commands.log",
  "service.log",
  "operation-files.lock",
  ...OLD_FORMAT_FILES,
];

/** `name`, or a leftover temporary copy of it (`<name>.<anything>.tmp`). */
function isOwnedName(name: string, owned: readonly string[]): boolean {
  return owned.some((o) => name === o || (name.startsWith(`${o}.`) && name.endsWith(".tmp")));
}

/** Removes `path` when it is an empty real directory; whether it is gone. */
function rmdirIfEmpty(path: string): boolean {
  try {
    if (!isOwnDirectory(path) || readdirSync(path).length > 0) return false;
    rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes an earlier release's state from `dir` ({@link isOldStateDir}) without ever deleting
 * recursively what the program did not own: only `machine.json`, the program's own trees (`run`,
 * `.install-cache`, `operation-runtime`) and each connection's own files go. Old releases could keep
 * working directories in the same place (`XDG_CONFIG_HOME=$HOME` names `~/capybara-device`, also
 * the old working-directory root): a path that equals or contains a working directory a stored
 * credential names is never removed, and neither is a symlink. The directory itself goes only once
 * empty. Returns the top-level names left behind (empty when `dir` is gone).
 */
export function removeOldState(dir: string): string[] {
  const connections = join(dir, "connections");
  const ids = isOwnDirectory(connections) ? readdirSync(connections) : [];
  // the working directories the stored credentials name (best effort)
  const workDirs: string[] = [];
  for (const id of ids) {
    const file = join(connections, id, "credential.json");
    if (!isOwnDirectory(join(connections, id)) || !isRegularFile(file)) continue;
    try {
      const stored = (JSON.parse(readFileSync(file, "utf8")) as { dir?: unknown }).dir;
      if (typeof stored === "string" && isAbsolute(stored)) workDirs.push(resolve(stored));
    } catch {
      // unreadable: it names no directory
    }
  }
  const holdsWork = (path: string): boolean => {
    const p = resolve(path);
    return workDirs.some((w) => w === p || w.startsWith(`${p}${sep}`));
  };
  const removeFile = (path: string): void => {
    if (isRegularFile(path) && !holdsWork(path)) rmSync(path, { force: true });
  };
  for (const id of ids) {
    const conn = join(connections, id);
    if (!isOwnDirectory(conn) || holdsWork(conn)) continue;
    for (const name of readdirSync(conn)) {
      if (isOwnedName(name, OLD_STATE_CONNECTION_FILES)) removeFile(join(conn, name));
    }
    rmdirIfEmpty(conn);
  }
  if (!holdsWork(connections)) rmdirIfEmpty(connections);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (isOwnedName(name, OLD_STATE_TOP_FILES)) removeFile(path);
    // the program's own trees: real directories only, never one holding a working directory
    else if (OLD_STATE_TOP_DIRS.includes(name) && isOwnDirectory(path) && !holdsWork(path)) {
      rmSync(path, { recursive: true, force: true });
    }
  }
  if (rmdirIfEmpty(dir)) return [];
  return readdirSync(dir).sort();
}

/** What `login` says once a login is stored: which device, and how to bring it online. */
function loggedInLines(
  out: (line: string) => void,
  lang: ConsentLanguage,
  o: {
    deviceId: string;
    workspace: string;
    replaced: boolean;
    noSandbox?: string | undefined;
    installed: boolean;
  },
): void {
  const { deviceId, workspace, replaced, noSandbox, installed } = o;
  if (lang === "zh") {
    out(
      replaced
        ? `已重新登录。设备 ${deviceId} 保留原连接，工作区为 ${workspace}。`
        : `已登录。设备 ${deviceId}，工作区为 ${workspace}。`,
    );
    if (noSandbox !== undefined)
      out(
        `系统沙箱不可用（${noSandbox}），暂时无法运行沙箱任务。请安装沙箱依赖（Linux 需要 bubblewrap 和 socat）并重启 capybara-device。`,
      );
    out(
      installed
        ? `请运行 capybara-device service restart -c ${deviceId} 重启登录服务以使用新凭据。`
        : `运行 capybara-device start -c ${deviceId} 连接设备，或运行 capybara-device service install -c ${deviceId} 在登录时自动连接。`,
    );
    return;
  }
  out(
    replaced
      ? `Logged in again. Device ${deviceId} keeps its connection, workspace ${workspace}`
      : `Logged in. Device ${deviceId}, workspace ${workspace}`,
  );
  if (noSandbox !== undefined) out(restrictedUnavailableLoginLine(noSandbox));
  // An installed service stays stopped after a deliberate exit (not logged in, logged out):
  // it needs starting again, not a second program.
  out(
    installed
      ? "The login service is installed: restart it to use the new credential: " +
          `\`capybara-device service restart -c ${deviceId}\`.`
      : `Run \`capybara-device start -c ${deviceId}\` to bring it online (or ` +
          `\`capybara-device service install -c ${deviceId}\` to connect at login).`,
  );
}

/**
 * Why the connection directory of an issued device cannot take its login, or undefined. An unused
 * destination takes it: no credential of any generation, no generation pointer, no consent, no
 * operation record and no stores a run left. So does a connection of the same device this program
 * logged out of completely ({@link loggedOutProblem}): the device keeps its directory, consent
 * history and workspace. Anything else refuses, failing closed.
 */
function destinationInUse(
  machineDir: string,
  deviceId: string,
  issued: { deployment: string; orgId: string },
): string | undefined {
  const dir = connectionDir(machineDir, deviceId);
  const record = readOperations(machineDir, deviceId);
  try {
    lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      return `it cannot be examined (${(e as Error).message})`;
    return record === "absent" ? undefined : loggedOutProblem(machineDir, deviceId, record, issued);
  }
  if (record !== "absent") return loggedOutProblem(machineDir, deviceId, record, issued);
  const selected = selectCredential(dir);
  if (!("refused" in selected) || selected.refused !== "absent") return "it holds a login";
  if (existsSync(join(dir, GENERATION_POINTER))) return "it holds a login generation";
  if (existsSync(join(dir, CONSENT_FILE))) return "it holds an earlier login and no logout record";
  if (hasStores(machineDir, deviceId)) return "it holds what an earlier run left";
  return undefined;
}

/** Whether two deployment URLs name the same deployment once normalized; unparsable: no. */
function sameDeployment(a: string, b: string): boolean {
  try {
    return normalizeUrl(a) === normalizeUrl(b);
  } catch {
    return false;
  }
}

/**
 * Why a used connection of `deviceId` cannot take a new login, or undefined when it was logged out
 * completely: a finished logout of this device, deployment and organization, no open re-login, no
 * credential, no program running, nothing owed in its stores (the cold reader logout uses) and no
 * unacknowledged consent reduction.
 */
function loggedOutProblem(
  machineDir: string,
  deviceId: string,
  record: OperationRecord | "unreadable",
  issued: { deployment: string; orgId: string },
): string | undefined {
  if (record === "unreadable") return "its operation record cannot be read";
  if (record.relogin !== undefined) return "a re-login of it is open";
  const logout = record.logout;
  if (logout === undefined) return "it has an operation record and no finished logout";
  if (logout.phase !== "done") return "a logout of it is open";
  if (logout.pin.deviceId !== deviceId) return "its logout names another device";
  if (!sameDeployment(logout.pin.deployment, issued.deployment))
    return `it was logged out of another deployment (${logout.pin.deployment})`;
  if (logout.pin.orgId !== issued.orgId)
    return `it was logged out of another organization (${logout.pin.orgId})`;
  const dir = connectionDir(machineDir, deviceId);
  if (existsSync(dir)) {
    const generation = readGeneration(dir);
    if (generation !== null && typeof generation === "object") return generation.refused;
    const selected = selectCredential(dir);
    if (!("refused" in selected) || selected.refused !== "absent") return "it holds a login";
    try {
      const pid = existsSync(pidPath(dir))
        ? parsePidFile(readFileSync(pidPath(dir), "utf8"))
        : undefined;
      if (pid !== undefined && isAlive(pid.pid)) return `its program may run (pid ${pid.pid})`;
    } catch (e) {
      return `its pid file cannot be read (${(e as Error).message})`;
    }
    try {
      if (new ConsentStore(dir).pendingReductionsOfAnyLogin())
        return "a consent reduction is not acknowledged";
    } catch (e) {
      return `its consent cannot be read (${(e as Error).message})`;
    }
  }
  const found = inspectStores(machineDir, deviceId, record);
  const owed = [...found.outstanding.map((o) => o.item), ...found.indeterminate];
  if (owed.length > 0) return `it still owes: ${owed.join("; ")}`;
  return undefined;
}

/** What to do about a machine the deployment issued that this computer did not store. */
function issuedButUnstored(baseUrl: string, deviceId: string): string {
  return (
    `The deployment may have issued a new machine for device ${deviceId} that is not in use. ` +
    `Open Devices on ${baseUrl}, find exactly the device and machine you just approved, sign ` +
    "that machine out only if it was never used, and check it shows as signed out. Until " +
    "then the device cannot be chosen again. Then log in again with a new code and attach to " +
    "the same device, or choose a new one. If anything is unclear, ask the deployment's " +
    "administrator; never remove another device or machine to make room."
  );
}

type Say = {
  out: (line: string) => void;
  err: (line: string) => void;
  emit: (event: Record<string, unknown>) => void;
};

/**
 * Recovers the open re-logins of `baseUrl` on this computer, each under its connection's locks:
 * counts the attempts that ended (published or cancelled) and those that stay blocked. An unsent
 * attempt that was discarded counts as neither: the login goes on.
 */
async function recoverOpenRelogins(
  machineDir: string,
  baseUrl: string,
  fetchFn: FetchFn,
  crash: CrashAt,
  say: Say,
): Promise<{ finished: number; blocked: number }> {
  let names: string[] = [];
  try {
    names = readdirSync(join(machineDir, "operations")).filter((n) => n.endsWith(".json"));
  } catch {
    // no records yet
  }
  let finished = 0;
  let blocked = 0;
  for (const name of names.sort()) {
    const deviceId = name.slice(0, -".json".length);
    if (!DEVICE_ID_PATTERN.test(deviceId)) continue;
    const record = readOperations(machineDir, deviceId);
    if (typeof record === "string" || record.relogin?.deployment !== baseUrl) continue;
    try {
      const outcome = await withLogoutOwner({ machineDir, deviceId }, async (owner) => {
        const runtime = await owner.acquireRuntime();
        try {
          return await resumeRelogin(owner, fetchFn, crash);
        } finally {
          runtime.release();
        }
      });
      if (outcome === "discarded") {
        say.out(`Discarded the unsent re-login of device ${deviceId}; its login is unchanged.`);
        continue;
      }
      if (outcome === undefined) continue;
      finished++;
      say.emit({ event: "recovered", deviceId, outcome });
      say.out(recoveredLine(deviceId, outcome));
    } catch (e) {
      if (!(e instanceof ReloginBlocked) && !(e instanceof ConnectionBusy)) throw e;
      blocked++;
      say.err(e.message);
      say.emit({ event: "error", code: "relogin_blocked", deviceId, message: e.message });
    }
  }
  return { finished, blocked };
}

const recoveredLine = (deviceId: string, outcome: ReloginOutcome): string =>
  outcome === "replaced"
    ? `Finished the re-login of device ${deviceId}: the new login is in use. Restart it to connect.`
    : `The re-login of device ${deviceId} was cancelled; its original login stays.`;

/**
 * The replacement of an existing device of this computer: under the connection's mutation lock
 * and its runtime lock (no program runs; a running one is refused, never stopped), the original
 * login must be here and settled; then a fresh generation is staged, the commit sent once and the
 * decision applied ({@link recoverLogin}). Nothing is sent on any veto.
 */
async function replaceDevice(
  grant: ReplacementToken,
  o: LoginDeps &
    Say & {
      baseUrl: string;
      fetchFn: FetchFn;
      crash: CrashAt;
      fail: (code: string, message: string, exit: number) => number;
      askConsent: () => Promise<{ outsideSandbox: boolean; hostServices: boolean }>;
      lang: ConsentLanguage;
      platform: NodeJS.Platform;
    },
): Promise<number> {
  const { deviceId } = grant;
  for (const key of ["orgId", "candidate", "expectedMachineId", "connectUrl"] as const)
    if (typeof grant[key] !== "string" || grant[key] === "")
      return o.fail(
        "invalid_grant",
        `The deployment's replacement has no ${key}; nothing was stored.`,
        1,
      );
  const target = { machineDir: o.machineDir, deviceId };
  try {
    return await withLogoutOwner(target, async (owner) => {
      const record = owner.record();
      if (record?.relogin !== undefined)
        throw new ReloginBlocked(
          `A re-login of device ${deviceId} is still open; nothing was sent. Run ` +
            `\`capybara-device login --url ${record.relogin.deployment}\` again once it can be resolved.`,
        );
      if (record?.logout !== undefined && record.logout.phase !== "done")
        throw new ReloginBlocked(
          `A logout of device ${deviceId} is open on this computer; nothing was sent. Finish it first: capybara-device logout -c ${deviceId}`,
        );
      const original = originalFor(owner, o.baseUrl, grant);
      // a running program holds the runtime lock: refused, never stopped from here
      let runtime: Awaited<ReturnType<typeof owner.acquireRuntime>>;
      try {
        runtime = await owner.acquireRuntime(0);
      } catch (e) {
        if (!(e instanceof ConnectionBusy)) throw e;
        throw new ReloginBlocked(
          `Device ${deviceId} is running on this computer; nothing was sent. Stop it first ` +
            `(capybara-device stop -c ${deviceId}, or capybara-device service stop -c ${deviceId}), then log in again.`,
        );
      }
      try {
        checkOriginal(owner, original.pin);
        const consent = await o.askConsent();
        const sent = stageReplacement(owner, {
          baseUrl: o.baseUrl,
          grant,
          original,
          consent,
          crash: o.crash,
        });
        const decision = await commitOnce(o.fetchFn, sent, original.cred, grant.candidate);
        const outcome = recoverLogin(owner, sent, decision, o.crash);
        if (outcome === "cancelled")
          return o.fail(
            "relogin_cancelled",
            `Device ${deviceId} was not replaced: the deployment cancelled the proposal. Its original login stays; log in again to retry.`,
            1,
          );
        const workspace = deviceWorkspace(o.machineDir, deviceId);
        // a lost device directory, marker or root is recreated, as at a first login; the
        // workspace and everything in it stay
        try {
          prepareDeviceDir(deviceDir(o.machineDir, deviceId), workspace);
        } catch (e) {
          o.err(`Cannot prepare the directories of device ${deviceId}: ${(e as Error).message}`);
        }
        o.emit({
          event: "done",
          deviceId,
          orgId: grant.orgId,
          dir: deviceDir(o.machineDir, deviceId),
          workspace,
          replaced: true,
        });
        loggedInLines(o.out, o.lang, {
          deviceId,
          workspace,
          replaced: true,
          installed: hasLoginService(o.home, o.platform, deviceId),
        });
        return 0;
      } finally {
        runtime.release();
      }
    });
  } catch (e) {
    if (e instanceof ReloginBlocked || e instanceof ConnectionBusy)
      return o.fail(
        e instanceof ConnectionBusy ? "connection_busy" : "relogin_blocked",
        e.message,
        1,
      );
    throw e;
  }
}
