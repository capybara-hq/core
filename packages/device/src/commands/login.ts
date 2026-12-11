import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceNetworkMode,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { ApiError, authorize, type FetchFn, programVersion, token } from "../api.js";
import type { Command, DeviceMode } from "../args.js";
import {
  connectionDir,
  connectionLine,
  connectionsDir,
  DEVICE_ID_PATTERN,
  ensureMachineFile,
  listConnections,
  unreadableConnections,
} from "../connections.js";
import { ConsentStore } from "../consent/consent-store.js";
import {
  CONSENT_TEXT,
  type ConsentLanguage,
  consentLanguage,
  LOGIN_QUESTION,
} from "../consent/texts.js";
import { dockerHostProblem, type HostProbes } from "../docker-host.js";
import { withCanonicalForms, within } from "../exec/operation-types.js";
import type { ProjectReach } from "../exec/read-model.js";
import { SANDBOX_INSTALL_HINT } from "../exec/sandbox-messages.js";
import { prepareDeviceDir } from "../exec/shared.js";
import { resetOwnerReport } from "../owner-report.js";
import { hasLoginService } from "../service/installed.js";
import {
  type Credential,
  credentialPath,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_POLICY,
  defaultWorkDir,
  type OwnerCeilingPolicy,
  policyPath,
  readCredential,
  readPolicy,
  withPolicyLock,
  writeCredential,
  writePolicy,
} from "../state.js";

/**
 * Shown once at login when the owner ceiling allows running outside the sandbox in an organization
 * that allows it: an escalated call's trust model is its approval and the command review, not the
 * OS sandbox.
 */
export function outsideSandboxRiskText(deviceId: string): string {
  return (
    "A call approved to run outside the sandbox runs on this computer as you: it can read and " +
    "write all your files, use your credentials (SSH keys, cloud accounts, keychain), Docker and " +
    "any network. The person, the review model or a Full access auto-grant approves each such " +
    "call, and the deployment reviews every command before it runs. Prompt injection can make an " +
    "agent try to delete files or send your credentials away; the review blocks or asks about the " +
    "dangerous ones. Such commands can also read this program's own credential: if you suspect " +
    `misuse, log this connection out (capybara-device logout -c ${deviceId}) and log in again.`
  );
}

/** The OS sandbox check `login` uses (default: the runtime's, loaded on demand). */
export type SandboxCheck = () => { ok: true } | { ok: false; reason: string };

async function checkSandbox(
  check: SandboxCheck | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (check !== undefined) return check();
  const { sandboxAvailability } = await import("../exec/sandbox-check.js");
  return sandboxAvailability();
}

/** How the owner widens the ceiling, on this machine only (the deployment may only narrow it). */
export const widenCeilingHint = (deviceId: string): string =>
  "Only you can widen it, on this machine: " +
  `\`capybara-device ceiling set --outside-sandbox on -c ${deviceId}\` ` +
  `(see \`capybara-device ceiling show -c ${deviceId}\`).`;

/** The sandbox network line of the login output. */
export function networkLoginLine(network: DeviceNetworkMode, deviceId: string): string {
  return network === "open"
    ? "Sandboxed commands reach the public internet (private, local and metadata addresses stay " +
        `closed); \`capybara-device ceiling set --network allowlist -c ${deviceId}\` limits them to ` +
        "allowedDomains."
    : "Sandboxed commands reach only allowedDomains; open the network with " +
        `\`capybara-device ceiling set --network open -c ${deviceId}\`.`;
}

/**
 * The project reach line `login` prints: the reach as `capybara-device ceiling show` names it,
 * with what sandboxed work reads under it and how to change it.
 */
export function projectReachLoginLine(
  reach: ProjectReach,
  listed: number,
  deviceId: string,
): string {
  if (reach === "machine")
    return (
      "Project reach: machine (sandboxed work may read the whole machine except secrets, this " +
      "program's state and other connections; " +
      `\`capybara-device ceiling set --project-reach workspace -c ${deviceId}\` narrows it).`
    );
  if (reach === "paths")
    return (
      `Project reach: paths (${listed} listed; sandboxed work reads them and the device's ` +
      "workspace; " +
      `\`capybara-device policy add projectPaths <dir> -c ${deviceId}\` lists more).`
    );
  return (
    "Project reach: workspace (sandboxed work reads only the device's workspace; " +
    `\`capybara-device ceiling set --project-reach paths|machine -c ${deviceId}\` widens it).`
  );
}

/**
 * The line `login` prints when the owner ceiling keeps every call in the sandbox (the owner turned
 * it off): commands run in the sandbox under every profile, Full access included.
 */
export const sandboxOnlyLoginLine = (deviceId: string): string =>
  "This machine's owner ceiling keeps every command in the sandbox, Full access included: no " +
  `call runs outside it. ${widenCeilingHint(deviceId)}`;

/**
 * The line `login` prints when the owner ceiling allows running outside the sandbox (the default of
 * a new setup): commands run in the sandbox, and a call that asks to run outside it runs only when
 * the conversation's permission profile approves it.
 */
export const outsideSandboxLoginLine = (deviceId: string): string =>
  "This machine's owner ceiling allows running outside the sandbox: commands still run in the " +
  "sandbox, and a call that asks to run outside it runs as you only as the conversation's " +
  "permission profile decides (the person approves it, the review model does, or the Auto " +
  "profile grants it). " +
  `Turn it off with \`capybara-device ceiling set --outside-sandbox off -c ${deviceId}\`.`;

/** Added when the organization does not allow running outside the sandbox while the owner does. */
export const OUTSIDE_SANDBOX_NOT_ALLOWED_LOGIN_LINE =
  "This organization does not allow running outside the sandbox, so every call stays in the " +
  "sandbox here.";

/**
 * The line `login` prints when sandboxed work cannot run here (no OS sandbox); with the ceiling
 * still keeping every call in the sandbox (`outsideOn` false), how the owner widens it.
 */
export function restrictedUnavailableLoginLine(
  reason: string,
  deviceId: string,
  outsideOn: boolean,
): string {
  return (
    `The OS sandbox is unavailable on this machine (${reason}), so sandboxed work cannot run ` +
    `here yet: ${SANDBOX_INSTALL_HINT}; or log in again with --mode docker.` +
    (outsideOn ? "" : ` ${widenCeilingHint(deviceId)}`)
  );
}

export interface LoginDeps {
  /** `$XDG_CONFIG_HOME/capybara-device`: the login goes into `connections/<deviceId>/` under it. */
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
  /** Whether a path is an executable file (default: the file system); for the docker-mode check. */
  hostProbes?: HostProbes;
  /** Asks one question on the terminal; absent when standard input is not one. */
  ask?: (question: string) => Promise<string>;
  /** Reads one line of standard input, undefined at its end: the `--json` answer. */
  readLine?: () => Promise<string | undefined>;
  /** The language of the consent text and the question (default: the environment's). */
  lang?: ConsentLanguage;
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
 * A new setup writes the default policy: running outside the sandbox per approved call, the open
 * network, and project-path reach with an empty list. The policy lock protects creation and
 * preserves the owner's existing file. Returns whether this call created the file.
 */
function persistDefaultPolicy(stateDir: string): boolean {
  const file = policyPath(stateDir);
  if (existsSync(file)) return false;
  return withPolicyLock(stateDir, () => {
    if (existsSync(file)) return false;
    writePolicy(stateDir, { ...DEFAULT_POLICY, ownerCeiling: { ...DEFAULT_POLICY.ownerCeiling } });
    return true;
  });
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
        "use a directory of your own (XDG_CONFIG_HOME)",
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

/** Whether two paths overlap: one contains the other (or they are the same), in any canonical form. */
function overlaps(a: string, b: string): boolean {
  const as = withCanonicalForms([a]);
  const bs = withCanonicalForms([b]);
  return as.some((x) => bs.some((y) => within(x, y) || within(y, x)));
}

/**
 * Why a new connection's working directory cannot be `dir`: it contains, or lies inside, another
 * connection's working directory or the machine directory. Each connection's files are denied to
 * the others, so a shared or nested directory would break both. Undefined when it is free.
 */
function workDirOverlap(machineDir: string, deviceId: string, dir: string): string | undefined {
  for (const c of listConnections(machineDir)) {
    if (c.deviceId === deviceId || !overlaps(dir, c.workDir)) continue;
    return (
      `The working directory ${dir} overlaps the working directory ${c.workDir} of the ` +
      `connection ${connectionLine(c)}`
    );
  }
  if (overlaps(dir, machineDir)) {
    return `The working directory ${dir} overlaps this program's state directory ${machineDir}`;
  }
  return undefined;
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
      "capybara-device runs on macOS and Linux. On Windows use WSL or Docker.",
      1,
    );
  }
  // Docker mode needs a pinned image platform for this architecture: refused before anything is
  // requested or stored.
  // (only when this machine has no connection yet: then the device is certainly a new one; with
  // others, an existing device keeps its mode and --mode is ignored, so it is checked below)
  if (
    cmd.mode === "docker" &&
    listConnections(deps.machineDir).length === 0 &&
    unreadableConnections(deps.machineDir).length === 0
  ) {
    const problem = dockerHostProblem(platform, deps.hostProbes);
    if (problem !== undefined)
      return fail(problem.code, `${problem.message} Nothing was stored.`, 1);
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

  try {
    const auth = await authorize(fetchFn, baseUrl, {
      name: (deps.hostname ?? hostname()).slice(0, 64) || "device",
      os: platform,
      arch,
      programVersion: programVersion(),
      protocol: DEVICE_DIAL_IN_PROTOCOL,
    });
    out(`Open ${auth.verificationUriComplete} and confirm the code ${auth.userCode}`);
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
        const connDir = connectionDir(deps.machineDir, deviceId);
        // lstat before any mkdir: a symlinked connections/ or connection directory is refused
        // (the listing never follows one) and nothing is created at its target
        for (const d of [connectionsDir(deps.machineDir), connDir]) {
          const problem = ensurePrivateDir(d);
          if (problem !== undefined) return fail("machine_dir_unusable", problem, 1);
        }
        chmodSync(connDir, 0o700);
        // A device this machine already serves: the kernel has just replaced its credential, so
        // the new one goes into the same connection, keeping its directory, mode and policy.
        const served = servedCredential(connDir, deviceId, err);
        // Only the same device of the same deployment and org is replaced in place: another
        // deployment (a restored dump, a moved or hostile one) handing out this id never takes
        // over the connection, its directory, mode or owner ceiling.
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
        const asked = cmd.dir === undefined ? undefined : resolve(cmd.dir);
        let dir: string;
        let mode: DeviceMode;
        if (served !== undefined) {
          dir = served.dir;
          mode = served.mode;
          if (
            (asked !== undefined && asked !== dir) ||
            (cmd.mode !== undefined && cmd.mode !== mode)
          ) {
            out(
              `This machine already serves device ${deviceId} (${servedLine(deps.machineDir, deviceId)}): ` +
                `it keeps its directory ${dir} and mode ${mode}. Log out of it first to change them.`,
            );
          }
        } else {
          dir = asked ?? defaultWorkDir(deviceId, deps.home);
          mode = cmd.mode ?? "os";
          let overlap: string | undefined;
          try {
            overlap = workDirOverlap(deps.machineDir, deviceId, dir);
          } catch (e) {
            return fail("machine_dir_unusable", (e as Error).message, 1);
          }
          if (overlap !== undefined) {
            // the connection directory made above, while still empty, goes again
            try {
              rmdirSync(connDir);
            } catch {
              // not empty (a logged-out connection's kept files) or already gone
            }
            return fail(
              "work_dir_overlap",
              `${overlap}; nothing was stored. Log in again with another --dir, one that neither ` +
                "contains nor lies inside another connection's directory.",
              1,
            );
          }
        }
        if (served === undefined && mode === "docker") {
          const problem = dockerHostProblem(platform, deps.hostProbes);
          if (problem !== undefined) {
            try {
              rmdirSync(connDir);
            } catch {
              // not empty or already gone
            }
            return fail(problem.code, `${problem.message} Nothing was stored.`, 1);
          }
        }
        // Recreates a lost directory, marker or root: the device starts afresh.
        prepareDeviceDir(dir);
        // A new connection gets the default written before the credential makes the login final
        // (an existing policy is kept); the printed lines follow the policy it actually has.
        let ceiling: OwnerCeilingPolicy = { ...DEFAULT_POLICY.ownerCeiling };
        let listedProjectPaths = 0;
        try {
          persistDefaultPolicy(connDir);
        } catch (e) {
          err(`Cannot set the local policy in ${connDir}: ${(e as Error).message}`);
        }
        try {
          const policy = readPolicy(connDir);
          ceiling = policy.ownerCeiling;
          listedProjectPaths = policy.projectPaths.length;
        } catch (e) {
          err(`Cannot read the local policy in ${connDir}: ${(e as Error).message}`);
        }
        // an existing docker device keeps its mode: the requirement applies to it, but the new
        // credential is still written (start refuses until that is resolved)
        const dockerProblem =
          served !== undefined && mode === "docker"
            ? dockerHostProblem(platform, deps.hostProbes)?.message
            : undefined;
        /** Why sandboxed work cannot run here: the OS sandbox is missing (OS mode only). */
        let noSandbox: string | undefined;
        if (mode !== "docker") {
          const available = await checkSandbox(deps.sandboxAvailable);
          if (!available.ok) noSandbox = available.reason;
        }
        // a new credential is a new machine at the deployment: its owner reports start a new
        // sequence (also repairs a lost or corrupt sidecar)
        // A failure (the policy lock held) never fails the login: the old sequence then continues
        // under the new credential, which the deployment accepts as a new machine's first report
        // (it keeps reports per machine credential); a corrupt sidecar still issues no report
        // until a later login resets it
        try {
          resetOwnerReport(connDir);
        } catch (e) {
          err(
            `Cannot reset the owner report sequence in ${connDir}: ${(e as Error).message}; ` +
              `run capybara-device login again once no capybara-device of ${deviceId} runs`,
          );
        }
        // the consent text says what the deployment can do here; the question is asked once per
        // connection (a connection that already has its consent keeps it)
        const lang = deps.lang ?? consentLanguage({ platform });
        out(CONSENT_TEXT[lang]);
        const consent = new ConsentStore(connDir);
        let consentKnown = false;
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
            yes
              ? "Trusted platform plugins may run programs on this computer as you; each service still asks in a dialog the first time. `capybara-device services revoke --all` takes it back."
              : "Trusted platform plugins do not run programs here: the first request asks in a dialog on this computer, or `capybara-device services enable` turns it on.",
          );
        }
        writeCredential(connDir, {
          url: baseUrl,
          connectUrl: granted.connectUrl,
          credential: granted.credential,
          orgId: granted.orgId,
          deviceId,
          dir,
          mode,
          reconnectGraceSeconds: granted.reconnectGraceSeconds,
          maxFrameBytes: granted.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
          // names only when they say something: an empty one shows as the id instead
          ...(nonEmpty(granted.deviceName) && { deviceName: granted.deviceName }),
          ...(nonEmpty(granted.orgName) && { orgName: granted.orgName }),
        });
        const replaced = served !== undefined;
        emit({ event: "done", deviceId, orgId: granted.orgId, dir, replaced });
        out(
          replaced
            ? `Logged in again. Device ${deviceId} keeps its connection, working directory ${dir}`
            : `Logged in. Device ${deviceId}, working directory ${dir}`,
        );
        if (ceiling.outsideSandbox) {
          out(outsideSandboxLoginLine(deviceId));
          // the token's `outsideSandbox` is the platform and organization outside-sandbox setting
          if (granted.outsideSandbox === "off") out(OUTSIDE_SANDBOX_NOT_ALLOWED_LOGIN_LINE);
          // the risk text is shown once at login, and only when an escalated call runs as the
          // owner on this machine (outside Docker)
          else if (mode !== "docker") out(outsideSandboxRiskText(deviceId));
        } else {
          out(sandboxOnlyLoginLine(deviceId));
        }
        out(networkLoginLine(ceiling.network, deviceId));
        out(projectReachLoginLine(ceiling.projectReach, listedProjectPaths, deviceId));
        if (noSandbox !== undefined)
          out(restrictedUnavailableLoginLine(noSandbox, deviceId, ceiling.outsideSandbox));
        if (dockerProblem !== undefined)
          out(`Warning: ${dockerProblem} capybara-device start refuses to run this device here.`);
        // An installed service stays stopped after a deliberate exit (not logged in, logged out):
        // it needs starting again, not a second program.
        out(
          hasLoginService(deps.home, platform, deviceId)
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
