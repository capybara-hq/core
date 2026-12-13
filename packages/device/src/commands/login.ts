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
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { ApiError, authorize, type FetchFn, programVersion, token } from "../api.js";
import type { Command } from "../args.js";
import { CommandLog } from "../command-log.js";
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
import { ConsentStore } from "../consent/consent-store.js";
import {
  CONSENT_TEXT,
  type ConsentLanguage,
  consentLanguage,
  LOGIN_QUESTION,
} from "../consent/texts.js";
import { linuxAppArmorRestriction } from "../exec/apparmor.js";
import { overlayUpperProblem } from "../exec/overlay-fs.js";
import { STAGED_RUNTIME_DIR } from "../exec/runtime-source.js";
import { SANDBOX_INSTALL_HINT } from "../exec/sandbox-messages.js";
import { prepareDeviceDir } from "../exec/shared.js";
import { checkedPinnedKey, KeyStore } from "../keys/key-store.js";
import { SignedStore } from "../keys/signed-store.js";
import { pidPath } from "../pid.js";
import { oldStateDirs } from "../rules/fixed.js";
import { hasLoginService } from "../service/installed.js";
import {
  type Credential,
  credentialPath,
  DEFAULT_MAX_FRAME_BYTES,
  deviceDir,
  deviceWorkspace,
  OLD_FORMAT_FILES,
  readCredential,
  removeOldFormatFiles,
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
  /** The clock of the enrollment time (default: `Date.now`). */
  now?: () => number;
  /**
   * `keys add` (§5.4 key loss and recovery): the link flow again for this connection's device,
   * without the sandbox probe, the consent text and the consent question; it replaces the pinned
   * keys like a login.
   */
  keysAdd?: { deviceId: string };
}

/**
 * Pins the link result's keys in `connDir` (a new enrollment: the keys pinned before are replaced,
 * ruling 1) and prints each client name and fingerprint. A key that is malformed or does not
 * import is left out and said; none at all leaves the machine without keys (every widening
 * approval refused until `keys add`).
 */
async function pinLinkedKeys(
  connDir: string,
  raw: unknown,
  enrolledAt: number,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<{ keyId: string; clientName: string; fingerprint: string }[]> {
  const { keyFingerprint } = await import("@capybara-hq/plugin-sdk");
  const listed = Array.isArray(raw) ? raw : [];
  if (raw !== undefined && !Array.isArray(raw))
    err("The deployment sent signing keys that are not a list; none was pinned.");
  const keys: import("@capybara-hq/plugin-sdk").PinnedKey[] = [];
  for (const k of listed.slice(0, 32)) {
    try {
      const key = await checkedPinnedKey(k);
      if (!keys.some((x) => x.keyId === key.keyId)) keys.push(key);
    } catch (e) {
      err(`Left out a signing key the deployment sent: ${(e as Error).message}`);
    }
  }
  const store = new KeyStore(connDir);
  store.enroll(keys, enrolledAt);
  // the clean slate (ruling 1): a new enrollment takes back every answer a signed statement gave
  // in the consent, even one the same key signed (it is pinned again, for a new epoch), and
  // forgets the remembered approvals; what the owner set on the machine stays
  try {
    new ConsentStore(connDir).clearSigned();
  } catch (e) {
    err(`Cannot take back the consent answered by signed statements: ${(e as Error).message}`);
  }
  try {
    new SignedStore(connDir).startEnrollment();
  } catch (e) {
    err(`Cannot forget the approvals remembered for the earlier keys: ${(e as Error).message}`);
  }
  const shown = await Promise.all(
    keys.map(async (k) => ({
      keyId: k.keyId,
      clientName: k.clientName,
      fingerprint: await keyFingerprint(k.publicKeySpki),
    })),
  );
  if (shown.length === 0)
    out(
      "No signing key is connected: approvals that widen what this device may do are refused until you run capybara-device keys add.",
    );
  else {
    out("Signing keys pinned on this computer (compare each fingerprint with your client):");
    for (const k of shown) out(`  ${k.clientName}  ${k.fingerprint}`);
  }
  new CommandLog(connDir).append({
    time: new Date(enrolledAt).toISOString(),
    op: "keys",
    tag: null,
    actor: null,
    exitCode: null,
    detail: `enrolled ${shown.length} key(s): ${shown.map((k) => `${k.keyId} ${k.fingerprint}`).join(", ") || "none"}`,
    signedBy: "machine",
  });
  return shown;
}

/** The login question without its terminal answer hint, for a client that draws its own. */
const questionText = (lang: ConsentLanguage) => LOGIN_QUESTION[lang].replace(/\s*\[y\/N\]$/, "");

/** Reads the first line of standard input (the `--json` answer). */
async function readStdinLine(): Promise<string | undefined> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of rl) return line;
    return undefined;
  } finally {
    rl.close();
  }
}

/**
 * The login question (device model spec §6.1), default No: whether trusted platform plugins may
 * run programs on this computer as the owner. With `--json` it is a `question` event answered by
 * one line `{ "answer": "yes" | "no" }`; without a terminal it is not asked (No).
 */
async function askHostServices(o: {
  json: boolean;
  lang: ConsentLanguage;
  emit: (event: Record<string, unknown>) => void;
  ask: ((question: string) => Promise<string>) | undefined;
  readLine: () => Promise<string | undefined>;
}): Promise<boolean> {
  if (o.json) {
    o.emit({
      event: "question",
      id: "host-services",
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
  const answer = (await o.ask(`${LOGIN_QUESTION[o.lang]} `)).trim().toLowerCase();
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
 * The connection this machine already serves for a device: its credential when it is readable and
 * names that device. An unusable file is reported and replaced like a new connection.
 */
function servedCredential(
  connDir: string,
  deviceId: string,
  err: (line: string) => void,
): Credential | undefined {
  let cred: Credential | undefined;
  try {
    // lstat like the listing: a symlinked credential.json is unusable, never followed
    if (lstatSync(credentialPath(connDir)).isSymbolicLink()) {
      err(`Replacing the unusable credential file: ${credentialPath(connDir)} is a symlink`);
      return undefined;
    }
  } catch {
    // missing (or not examinable): readCredential below reports what it finds
  }
  try {
    cred = readCredential(connDir);
  } catch (e) {
    err(`Replacing the unusable credential file: ${(e as Error).message}`);
    return undefined;
  }
  if (cred === undefined) return undefined;
  if (cred.deviceId !== deviceId) {
    err(`Replacing the credential in ${connDir}: it names device ${JSON.stringify(cred.deviceId)}`);
    return undefined;
  }
  return cred;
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
  // (`keys add` re-enrolls a connection that already passed it: no probe)
  const available: SandboxResult = deps.keysAdd
    ? { ok: true }
    : await checkSandbox(deps.sandboxAvailable, deps.machineDir, deps.home, platform, deps.sysctl);
  if (!available.ok && available.broken)
    return fail(
      "sandbox_broken",
      `Sandboxed commands fail on this machine: ${available.reason}. Fix this, then log in again.`,
      1,
    );

  try {
    const auth = await authorize(fetchFn, baseUrl, {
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
        if (deps.keysAdd && deviceId !== deps.keysAdd.deviceId)
          return fail(
            "device_mismatch",
            `The link was confirmed for device ${deviceId}, not ${deps.keysAdd.deviceId}; nothing was stored. Run keys add again and choose this device.`,
            1,
          );
        const connDir = connectionDir(deps.machineDir, deviceId);
        // lstat before any mkdir: a symlinked connections/ or connection directory is refused
        // (the listing never follows one) and nothing is created at its target
        for (const d of [connectionsDir(deps.machineDir), connDir]) {
          const problem = ensurePrivateDir(d);
          if (problem !== undefined) return fail("machine_dir_unusable", problem, 1);
        }
        chmodSync(connDir, 0o700);
        // A device this machine already serves: the kernel has just replaced its credential, so
        // the new one goes into the same connection, keeping its directories and its consent.
        const served = servedCredential(connDir, deviceId, err);
        // Only the same device of the same deployment and org is replaced in place: another
        // deployment (a restored dump, a moved or hostile one) handing out this id never takes
        // over the connection, its directories or its consent.
        if (served !== undefined && (served.url !== baseUrl || served.orgId !== granted.orgId)) {
          return fail(
            "device_id_in_use",
            `This machine already has a connection with device id ${deviceId} to another ` +
              `deployment or organization (${servedLine(deps.machineDir, deviceId)}); nothing ` +
              "was stored. To replace it, log it out first: " +
              `\`capybara-device logout -c ${deviceId}\`, then log in again.`,
            1,
          );
        }
        // the device's own directory and its workspace sit in ~/.capybara, beside the state
        const dir = deviceDir(deps.machineDir, deviceId);
        const workspace = deviceWorkspace(deps.machineDir, deviceId);
        // Recreates a lost directory, marker or root: the device starts afresh.
        prepareDeviceDir(dir, workspace);
        // the old format is never read: what it left in this connection or the state directory goes
        let connectionDirs: string[] = [];
        try {
          // a symlinked entry is not followed: only real directories are cleaned
          connectionDirs = readdirSync(connectionsDir(deps.machineDir))
            .map((id) => join(connectionsDir(deps.machineDir), id))
            .filter(isOwnDirectory);
        } catch {
          // none yet
        }
        for (const d of [...new Set([connDir, ...connectionDirs]), deps.machineDir])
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
        if (deps.keysAdd && served === undefined)
          return fail(
            "not_logged_in",
            `This machine has no connection to ${baseUrl} for device ${deviceId}; log in instead.`,
            1,
          );
        /** Why sandboxed work cannot run here: the OS sandbox is missing. */
        let noSandbox: string | undefined;
        if (!available.ok) noSandbox = available.reason;
        // the consent text says what the deployment can do here; the question is asked once per
        // connection (a connection that already has its consent keeps it; `keys add` asks nothing)
        if (!deps.keysAdd) out(CONSENT_TEXT[lang]);
        const consent = new ConsentStore(connDir);
        let consentKnown = deps.keysAdd !== undefined;
        if (!consentKnown)
          try {
            consent.readFile();
            consentKnown = existsSync(consent.file);
          } catch (e) {
            err(`Cannot read the consent in ${connDir}: ${(e as Error).message}`);
            consentKnown = true;
          }
        if (!consentKnown) {
          const yes = await askHostServices({
            json,
            lang,
            emit,
            ask: deps.ask,
            readLine: deps.readLine ?? readStdinLine,
          });
          try {
            consent.initialize(yes ? "on" : "off");
          } catch (e) {
            err(`Cannot store the consent in ${connDir}: ${(e as Error).message}`);
          }
          out(
            lang === "zh"
              ? yes
                ? "受平台信任的插件可以在这台电脑上以你的身份运行程序。每项服务首次启动时都会弹窗请求批准。运行 capybara-device services revoke --all 可撤回权限。"
                : "主机服务尚未开启。首次使用时可在电脑上允许，也可运行 capybara-device services enable。"
              : yes
                ? "Trusted platform plugins may run programs on this computer as you; each service still asks in a dialog the first time. `capybara-device services revoke --all` takes it back."
                : "Trusted platform plugins do not run programs here: the first request asks in a dialog on this computer, or `capybara-device services enable` turns it on.",
          );
        }
        // the keys the person chose on the link page replace any pinned before (ruling 1); the
        // enrollment time is the cutoff for every statement signed before it
        const pinned = await pinLinkedKeys(
          connDir,
          granted.keys,
          (deps.now ?? Date.now)(),
          out,
          err,
        );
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
        const replaced = served !== undefined;
        emit({
          event: "done",
          deviceId,
          orgId: granted.orgId,
          dir,
          workspace,
          replaced,
          keys: pinned,
        });
        const installed = hasLoginService(deps.home, platform, deviceId);
        if (lang === "zh" && !deps.keysAdd) {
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
          return 0;
        }
        if (deps.keysAdd) {
          out(
            `Signing keys of device ${deviceId} replaced. ${
              installed
                ? `Restart the login service to use the new credential: \`capybara-device service restart -c ${deviceId}\`.`
                : `A running capybara-device restarts with the new credential; otherwise run \`capybara-device start -c ${deviceId}\`.`
            }`,
          );
          return 0;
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
