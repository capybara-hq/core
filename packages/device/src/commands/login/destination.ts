import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connectionDir } from "../../connections.js";
import { CONSENT_FILE, ConsentStore } from "../../consent/consent-store.js";
import { hasStores, inspectStores } from "../../logout-evidence.js";
import { type OperationRecord, readOperations } from "../../operations.js";
import { isAlive, parsePidFile, pidPath } from "../../pid.js";
import { GENERATION_POINTER, readGeneration, selectCredential } from "../../state.js";
import { normalizeUrl } from "./helpers.js";

/** Whether two deployment URLs name the same deployment once normalized; unparsable: no. */
function sameDeployment(a: string, b: string): boolean {
  try {
    return normalizeUrl(a) === normalizeUrl(b);
  } catch {
    return false;
  }
}

function existingConnectionDirProblem(dir: string): string | undefined {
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
  return undefined;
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
    const problem = existingConnectionDirProblem(dir);
    if (problem !== undefined) return problem;
  }
  const found = inspectStores(machineDir, deviceId, record);
  const owed = [...found.outstanding.map((o) => o.item), ...found.indeterminate];
  if (owed.length > 0) return `it still owes: ${owed.join("; ")}`;
  return undefined;
}

/**
 * Why the connection directory of an issued device cannot take its login, or undefined. An unused
 * destination takes it: no credential of any generation, no generation pointer, no consent, no
 * operation record and no stores a run left. So does a connection of the same device this program
 * logged out of completely ({@link loggedOutProblem}): the device keeps its directory, consent
 * history and workspace. Anything else refuses, failing closed.
 */
export function destinationInUse(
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
