import { chmodSync } from "node:fs";
import { hostname } from "node:os";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  DEVICE_PROTOCOL_VERSION,
} from "@capybara-hq/plugin-sdk/device-protocol";
import {
  ApiError,
  authorizeLocal,
  type FetchFn,
  giveUpAtDeployment,
  type IssuedToken,
  programVersion,
  token,
} from "../api.js";
import type { Command } from "../args.js";
import { connectionDir, connectionsDir, DEVICE_ID_PATTERN } from "../connections.js";
import { ConsentStore } from "../consent/consent-store.js";
import { type ConsentLanguage, consentLanguage } from "../consent/texts.js";
import { overlayUpperProblem } from "../exec/overlay-fs.js";
import { prepareDeviceDir } from "../exec/shared.js";
import { acquireMutation, ConnectionBusy, type MutationHandle } from "../logout-ownership.js";
import { hasLoginService } from "../service/installed.js";
import { DEFAULT_MAX_FRAME_BYTES, deviceDir, deviceWorkspace, writeCredential } from "../state.js";
import { destinationInUse } from "./login/destination.js";
import {
  askConsentPrompt,
  checkSandbox,
  defaultOpen,
  ensurePrivateDir,
  issuedButUnstored,
  type LoginDeps,
  loggedInLines,
  machineDirProblem,
  nonEmpty,
  normalizeUrl,
  prepareMachineDir,
  restrictedUnavailableLoginLine,
  type SandboxCheck,
  type SandboxResult,
  servedLine,
} from "./login/helpers.js";
import {
  cleanupConnectionOldFormat,
  cleanupOldStateDirs,
  isOldStateDir,
  removeOldState,
} from "./login/old-state.js";
import { recoverOpenRelogins, replaceDevice } from "./login/relogin.js";

export {
  isOldStateDir,
  type LoginDeps,
  normalizeUrl,
  removeOldState,
  restrictedUnavailableLoginLine,
  type SandboxCheck,
};

const SLOW_DOWN_STEP_SECONDS = 5;

interface IssuedLoginContext {
  deps: LoginDeps;
  baseUrl: string;
  fetchFn: FetchFn;
  platform: NodeJS.Platform;
  lang: ConsentLanguage;
  available: SandboxResult;
  out: (line: string) => void;
  err: (line: string) => void;
  emit: (event: Record<string, unknown>) => void;
  fail: (code: string, message: string, exit: number) => number;
  askConsent: () => Promise<{ outsideSandbox: boolean; hostServices: boolean }>;
  setMutation: (handle: MutationHandle) => void;
}

async function completeIssuedLogin(granted: IssuedToken, ctx: IssuedLoginContext): Promise<number> {
  const { deps, baseUrl, fetchFn, platform, lang, available, out, err, emit, fail } = ctx;
  const deviceId = granted.deviceId;
  // the connection's writes wait for no logout and race none
  try {
    ctx.setMutation(await acquireMutation({ machineDir: deps.machineDir, deviceId }));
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
  cleanupConnectionOldFormat(connDir, deps.machineDir, lang, out, err);
  /** Why sandboxed work cannot run here: the OS sandbox is missing. */
  const noSandbox = available.ok ? undefined : available.reason;
  const { outsideSandbox: outside, hostServices: host } = await ctx.askConsent();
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
  cleanupOldStateDirs(deps.home, deps.machineDir, deps.env ?? process.env, lang, out, err);
  emit({ event: "done", deviceId, orgId: granted.orgId, dir, workspace, replaced: false });
  loggedInLines(out, lang, {
    deviceId,
    workspace,
    replaced: false,
    noSandbox,
    installed: hasLoginService(deps.home, platform, deviceId),
  });
  return 0;
}

type PollErrorAction =
  | { kind: "continue"; nextInterval: number }
  | { kind: "fail"; code: string; message: string };

function classifyPollError(
  error: unknown,
  interval: number,
  waited: number,
  expiresIn: number,
): PollErrorAction {
  if (!(error instanceof ApiError)) throw error;
  let nextInterval = interval;
  if (error.code === "device_sign_in.slow_down") {
    nextInterval += SLOW_DOWN_STEP_SECONDS;
  } else if (
    error.code === "device_sign_in.authorization_pending" ||
    error.status === 0 ||
    error.status >= 500
  ) {
    // Keep polling at the normal interval: pending, a network blip or a server error.
  } else if (error.code === "device_sign_in.expired") {
    return {
      kind: "fail",
      code: "device_sign_in.expired",
      message: "The code expired before it was approved. Run `capybara-device login` again.",
    };
  } else if (error.code === "device_sign_in.denied") {
    return {
      kind: "fail",
      code: "device_sign_in.denied",
      message: "The login was denied in the browser.",
    };
  } else {
    throw error;
  }
  if (waited >= expiresIn) {
    return {
      kind: "fail",
      code: "device_sign_in.expired",
      message: "The code expired before it was approved. Run `capybara-device login` again.",
    };
  }
  return { kind: "continue", nextInterval };
}

type PreflightResult =
  | { ok: true; baseUrl: string; available: SandboxResult; os: "darwin" | "linux" }
  | { ok: false; exit: number };

async function preflightLogin(
  cmd: Extract<Command, { command: "login" }>,
  deps: LoginDeps,
  platform: NodeJS.Platform,
  fail: (code: string, message: string, exit: number) => number,
): Promise<PreflightResult> {
  let baseUrl: string;
  try {
    baseUrl = normalizeUrl(cmd.url);
  } catch (e) {
    return { ok: false, exit: fail("invalid_url", (e as Error).message, 2) };
  }
  if (platform !== "darwin" && platform !== "linux") {
    return {
      ok: false,
      exit: fail(
        "unsupported_platform",
        "capybara-device runs on macOS and Linux. On Windows run it inside WSL2.",
        1,
      ),
    };
  }
  // Before the person approves anything: a credential the kernel issues must have a place here.
  try {
    prepareMachineDir(deps.machineDir);
  } catch (e) {
    return {
      ok: false,
      exit: fail(
        "machine_dir_unusable",
        `Cannot use ${deps.machineDir}: ${(e as Error).message}`,
        1,
      ),
    };
  }
  const dirProblem = machineDirProblem(
    deps.machineDir,
    platform,
    deps.filesystemProblem ?? overlayUpperProblem,
  );
  if (dirProblem !== undefined) {
    return {
      ok: false,
      exit: fail("machine_dir_unusable", `Cannot use ${deps.machineDir}: ${dirProblem}.`, 1),
    };
  }
  // also before the person approves anything: one command run as every sandboxed command runs
  const available = await checkSandbox(
    deps.sandboxAvailable,
    deps.machineDir,
    deps.home,
    platform,
    deps.sysctl,
  );
  if (!available.ok && available.broken) {
    return {
      ok: false,
      exit: fail(
        "sandbox_broken",
        `Sandboxed commands fail on this machine: ${available.reason}. Fix this, then log in again.`,
        1,
      ),
    };
  }
  return { ok: true, baseUrl, available, os: platform };
}

async function pollForGrant(
  auth: { deviceCode: string; interval: number; expiresIn: number },
  sleep: (ms: number) => Promise<void>,
  ctx: IssuedLoginContext & { crash: NonNullable<LoginDeps["crashAt"]> },
): Promise<number> {
  let interval = Number.isFinite(auth.interval) && auth.interval >= 1 ? auth.interval : 5;
  const expiresIn = Number.isFinite(auth.expiresIn) && auth.expiresIn > 0 ? auth.expiresIn : 600;
  let waited = 0;
  for (;;) {
    await sleep(interval * 1000);
    waited += interval;
    try {
      const granted = await token(ctx.fetchFn, ctx.baseUrl, auth.deviceCode);
      // The deployment names the device: it becomes a directory name only once it is safe.
      if (typeof granted.deviceId !== "string" || !DEVICE_ID_PATTERN.test(granted.deviceId)) {
        return ctx.fail(
          "invalid_device_id",
          `The deployment returned the device id ${JSON.stringify(granted.deviceId)}, which ` +
            'is not 1 to 128 letters, digits, "_" or "-"; nothing was stored. Report this to ' +
            "the deployment's administrator.",
          1,
        );
      }
      if (granted.kind === "replacement")
        return await replaceDevice(granted, {
          ...ctx.deps,
          baseUrl: ctx.baseUrl,
          fetchFn: ctx.fetchFn,
          crash: ctx.crash,
          out: ctx.out,
          err: ctx.err,
          emit: ctx.emit,
          fail: ctx.fail,
          askConsent: ctx.askConsent,
          lang: ctx.lang,
          platform: ctx.platform,
        });
      if (granted.kind !== "issued")
        return ctx.fail(
          "invalid_grant",
          "The deployment answered with a login this program does not know; nothing was stored. " +
            "Update capybara-device, or report this to the deployment's administrator.",
          1,
        );
      return await completeIssuedLogin(granted, ctx);
    } catch (e) {
      const action = classifyPollError(e, interval, waited, expiresIn);
      if (action.kind === "fail") return ctx.fail(action.code, action.message, 1);
      interval = action.nextInterval;
    }
  }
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

  const preflight = await preflightLogin(cmd, deps, platform, fail);
  if (!preflight.ok) return preflight.exit;
  const { baseUrl, available, os } = preflight;

  const crash = deps.crashAt ?? (() => {});
  // Interrupted re-logins of this deployment first, before any code: an unsent one is discarded,
  // one that may have been sent is resolved (never committed again). A finished recovery ends
  // the login; one that stays blocked leaves the other connections usable.
  const recovered = await recoverOpenRelogins(deps.machineDir, baseUrl, fetchFn, crash, {
    out,
    err,
    emit,
  });
  if (recovered.finished > 0) return recovered.blocked > 0 ? 1 : 0;

  let mutation: MutationHandle | undefined;
  const askConsent = () =>
    askConsentPrompt({
      json,
      lang,
      out,
      emit,
      ask: deps.ask,
      readLine: deps.readLine,
    });
  try {
    const auth = await authorizeLocal(fetchFn, baseUrl, {
      name: (deps.hostname ?? hostname()).slice(0, 64) || "device",
      os,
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

    return await pollForGrant(auth, sleep, {
      deps,
      baseUrl,
      fetchFn,
      crash,
      platform,
      lang,
      available,
      out,
      err,
      emit,
      fail,
      askConsent,
      setMutation: (handle) => {
        mutation = handle;
      },
    });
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
