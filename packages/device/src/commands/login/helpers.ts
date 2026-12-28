import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { FetchFn } from "../../api.js";
import {
  connectionLine,
  ensureMachineFile,
  listConnections,
  longestSocketPath,
  socketPathProblem,
} from "../../connections.js";
import {
  CONSENT_TEXT,
  type ConsentLanguage,
  LOGIN_QUESTION,
  OUTSIDE_SANDBOX_QUESTION,
} from "../../consent/texts.js";
import { linuxAppArmorRestriction } from "../../exec/apparmor.js";
import { SANDBOX_INSTALL_HINT } from "../../exec/sandbox-messages.js";
import type { CrashAt } from "../../relogin.js";
import { syncDir } from "../../state.js";

/**
 * `broken`: the sandbox's dependencies are here, but a command run the way every sandboxed
 * command runs failed (Linux): the install is defective, and `login` refuses rather than connect a
 * device whose every command would fail. Without `broken` the sandbox is only missing: `login`
 * connects and says what to install.
 */
export type SandboxResult = { ok: true } | { ok: false; reason: string; broken?: true };

/**
 * The OS sandbox check `login` uses (default: the runtime's dependency check, then on Linux one
 * command run the way every sandboxed command runs, loaded on demand).
 */
export type SandboxCheck = () => SandboxResult | Promise<SandboxResult>;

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

export type Say = {
  out: (line: string) => void;
  err: (line: string) => void;
  emit: (event: Record<string, unknown>) => void;
};

export async function checkSandbox(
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
  const { sandboxAvailability, linuxSandboxProbe } = await import("../../exec/sandbox-check.js");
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
export function machineDirProblem(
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

/** Asks the two consent questions after printing the consent text: a fresh consent. */
export async function askConsentPrompt(o: {
  json: boolean;
  lang: ConsentLanguage;
  out: (line: string) => void;
  emit: (event: Record<string, unknown>) => void;
  ask: ((question: string) => Promise<string>) | undefined;
  readLine: (() => Promise<string | undefined>) | undefined;
}): Promise<{ outsideSandbox: boolean; hostServices: boolean }> {
  o.out(CONSENT_TEXT[o.lang]);
  // One iterator preserves both answers even when stdin receives them in one write.
  const input =
    o.json && !o.readLine
      ? (await import("node:readline")).createInterface({
          input: process.stdin,
          terminal: false,
        })
      : undefined;
  const lines = input?.[Symbol.asyncIterator]();
  const choices = {
    json: o.json,
    lang: o.lang,
    emit: o.emit,
    ask: o.ask,
    readLine: o.readLine ?? (async () => (await lines?.next())?.value),
  };
  try {
    const hostServices = await askMaximum("host-services", choices);
    const outsideSandbox = await askMaximum("outside-sandbox", choices);
    return { outsideSandbox, hostServices };
  } finally {
    input?.close();
  }
}

export function defaultOpen(platform: NodeJS.Platform) {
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
export function prepareMachineDir(machineDir: string): void {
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
export function ensurePrivateDir(d: string): string | undefined {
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
export function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/** "host · org · device (id)" of a served connection, or its id when it cannot be listed. */
export function servedLine(machineDir: string, deviceId: string): string {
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

/** What `login` says once a login is stored: which device, and how to bring it online. */
export function loggedInLines(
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

/** What to do about a machine the deployment issued that this computer did not store. */
export function issuedButUnstored(baseUrl: string, deviceId: string): string {
  return (
    `The deployment may have issued a new machine for device ${deviceId} that is not in use. ` +
    `Open Devices on ${baseUrl}, find exactly the device and machine you just approved, sign ` +
    "that machine out only if it was never used, and check it shows as signed out. Until " +
    "then the device cannot be chosen again. Then log in again with a new code and attach to " +
    "the same device, or choose a new one. If anything is unclear, ask the deployment's " +
    "administrator; never remove another device or machine to make room."
  );
}
