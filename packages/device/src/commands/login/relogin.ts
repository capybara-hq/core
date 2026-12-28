import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { FetchFn, ReplacementToken } from "../../api.js";
import { DEVICE_ID_PATTERN } from "../../connections.js";
import type { ConsentLanguage } from "../../consent/texts.js";
import { prepareDeviceDir } from "../../exec/shared.js";
import { ConnectionBusy, withLogoutOwner } from "../../logout-ownership.js";
import { readOperations } from "../../operations.js";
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
} from "../../relogin.js";
import { hasLoginService } from "../../service/installed.js";
import { deviceDir, deviceWorkspace } from "../../state.js";
import { type LoginDeps, loggedInLines, type Say } from "./helpers.js";

const recoveredLine = (deviceId: string, outcome: ReloginOutcome): string =>
  outcome === "replaced"
    ? `Finished the re-login of device ${deviceId}: the new login is in use. Restart it to connect.`
    : `The re-login of device ${deviceId} was cancelled; its original login stays.`;

/**
 * Recovers the open re-logins of `baseUrl` on this computer, each under its connection's locks:
 * counts the attempts that ended (published or cancelled) and those that stay blocked. An unsent
 * attempt that was discarded counts as neither: the login goes on.
 */
export async function recoverOpenRelogins(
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

/**
 * The replacement of an existing device of this computer: under the connection's mutation lock
 * and its runtime lock (no program runs; a running one is refused, never stopped), the original
 * login must be here and settled; then a fresh generation is staged, the commit sent once and the
 * decision applied ({@link recoverLogin}). Nothing is sent on any veto.
 */
export async function replaceDevice(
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
