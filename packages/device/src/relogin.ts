import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ApiError,
  type FetchFn,
  finishReplacement,
  type ReplacementDecision,
  type ReplacementToken,
} from "./api.js";
import { connectionDir } from "./connections.js";
import { CONSENT_FILE, ConsentStore } from "./consent/consent-store.js";
import { operationOpen, readConfirmation } from "./logout-confirmation.js";
import { inspectStores } from "./logout-evidence.js";
import type { LogoutOwner } from "./logout-ownership.js";
import { type OperationRecord, type ReloginRecord, readOperations } from "./operations.js";
import {
  type Credential,
  type CredentialPin,
  digestNoFollow,
  generationPath,
  isCurrentCredential,
  mkdirDurable,
  publishGeneration,
  readGeneration,
  samePin,
  selectPinned,
  syncDir,
  writeCredential,
} from "./state.js";

/**
 * Why a re-login cannot go on (yet): nothing was sent, or what may have been sent is kept for a
 * later `login --url` to resolve. The message is for the owner; it carries no secret.
 */
export class ReloginBlocked extends Error {
  override name = "ReloginBlocked";
}

/** A test seam: called after each durable step; a throw is a crash there. */
export type CrashAt = (label: string) => void;

/** The message when the outcome cannot be proven: nothing is switched or discarded. */
const unverifiable = (deviceId: string, why: string) =>
  new ReloginBlocked(
    `The replacement of device ${deviceId} cannot be verified (${why}). Both logins were kept and ` +
      "nothing new runs on this connection; the old login may have ended. Check the device in " +
      "Devices, then reconcile this connection with the deployment's administrator.",
  );

/**
 * Everything that must hold before the original login is staged over and again right before the
 * commit is sent: the pinned original unchanged, its last run confirmed stopped with nothing owed
 * or unjudgeable (pending stops, debt, a known or possible /8 dependency), and no consent
 * reduction waiting for its acknowledgement.
 */
export function checkOriginal(owner: LogoutOwner, pin: CredentialPin): void {
  const { machineDir, deviceId } = owner.target;
  const dir = connectionDir(machineDir, deviceId);
  const problems: string[] = [];
  const now = selectPinned(dir);
  if ("refused" in now || !samePin(now.pin, pin))
    problems.push("the original login changed on this computer");
  if (readConfirmation(owner) === undefined) problems.push("its last run is not confirmed stopped");
  const found = inspectStores(machineDir, deviceId, readOperations(machineDir, deviceId));
  for (const o of found.outstanding) problems.push(o.item);
  problems.push(...found.indeterminate);
  try {
    if (new ConsentStore(dir).pendingReductions())
      problems.push("a consent reduction has not been acknowledged by the deployment");
  } catch (e) {
    problems.push((e as Error).message);
  }
  if (problems.length > 0)
    throw new ReloginBlocked(
      `Device ${deviceId} cannot be replaced yet; nothing was sent:\n` +
        problems.map((p) => `  ${p}`).join("\n") +
        `\nStart it once to report what it owes (capybara-device start -c ${deviceId}), stop it, ` +
        "then log in again.",
    );
}

/** The original login a replacement starts from: same deployment, org, device and protocol. */
export function originalFor(
  owner: LogoutOwner,
  baseUrl: string,
  grant: ReplacementToken,
): { cred: Credential; pin: CredentialPin } {
  const { machineDir, deviceId } = owner.target;
  const selected = selectPinned(connectionDir(machineDir, deviceId));
  const refuse = (why: string) =>
    new ReloginBlocked(
      `Device ${deviceId} can be replaced only from the computer that holds its login (${why}); ` +
        "nothing was changed at the deployment and the proposal expires. To use this computer, " +
        "log in again and choose a new device.",
    );
  if ("refused" in selected) throw refuse(selected.reason);
  const { cred } = selected;
  if (cred.deviceId !== deviceId || cred.url !== baseUrl || cred.orgId !== grant.orgId)
    throw refuse("this computer's login of it belongs to another deployment or organization");
  if (!isCurrentCredential(cred))
    throw refuse(
      `its login is of device protocol ${cred.protocol ?? "unknown"}; an older login goes through ` +
        "the supervised cutover, never this replacement",
    );
  return selected;
}

/**
 * Stages the replacement under the connection's mutation and runtime locks, the runtime lock
 * proving no program runs: reserves the attempt (`preparing`), writes the candidate generation
 * (credential and a fresh consent with only the new answers) privately and synced, verifies it,
 * checks the original once more and records the send intent (`sent`) with both digests. Only then
 * may the commit leave.
 */
export function stageReplacement(
  owner: LogoutOwner,
  input: {
    baseUrl: string;
    grant: ReplacementToken;
    original: { cred: Credential; pin: CredentialPin };
    consent: { outsideSandbox: boolean; hostServices: boolean };
    crash: CrashAt;
  },
): ReloginRecord {
  const { machineDir, deviceId } = owner.target;
  const dir = connectionDir(machineDir, deviceId);
  const { grant, original } = input;
  checkOriginal(owner, original.pin);
  const current = readGeneration(dir);
  if (current !== null && typeof current === "object") throw new ReloginBlocked(current.refused);
  const attempt = randomUUID();
  const reserved: ReloginRecord = {
    attempt,
    phase: "preparing",
    deployment: input.baseUrl,
    orgId: grant.orgId,
    deviceId,
    predecessorId: grant.expectedMachineId,
    original: { generation: current, pin: original.pin },
    candidate: { generation: attempt },
  };
  owner.update((r) => {
    const base = r ?? { revision: 0 };
    if (operationOpen(base))
      throw new ReloginBlocked(`Another logout or re-login of ${deviceId} is open`);
    return { ...base, relogin: reserved };
  });
  input.crash("after reserve");
  const staged = generationPath(dir, attempt);
  mkdirDurable(staged);
  const candidate: Credential = {
    url: input.baseUrl,
    connectUrl: grant.connectUrl,
    credential: grant.candidate,
    orgId: grant.orgId,
    deviceId,
    dir: original.cred.dir,
    protocol: original.cred.protocol as number,
    reconnectGraceSeconds: grant.reconnectGraceSeconds,
    maxFrameBytes: grant.maxFrameBytes ?? original.cred.maxFrameBytes,
    ...(typeof grant.deviceName === "string" &&
      grant.deviceName !== "" && { deviceName: grant.deviceName }),
    ...(typeof grant.orgName === "string" && grant.orgName !== "" && { orgName: grant.orgName }),
  };
  writeCredential(staged, candidate);
  new ConsentStore(staged).initialize(
    input.consent.outsideSandbox,
    input.consent.hostServices,
    grant.candidate,
  );
  const digests = verifyStaged(dir, attempt, grant.candidate);
  if (digests === undefined)
    throw new ReloginBlocked(`The staged login of ${deviceId} could not be verified`);
  input.crash("after staging");
  // immediately before the send: nothing may have opened or changed meanwhile
  checkOriginal(owner, original.pin);
  const sent: ReloginRecord = {
    ...reserved,
    phase: "sent",
    candidate: { ...digests, generation: attempt },
  };
  owner.update((r) => {
    const base = r ?? { revision: 0 };
    if (base.relogin?.attempt !== attempt)
      throw new ReloginBlocked("The re-login changed meanwhile");
    return { ...base, relogin: sent };
  });
  input.crash("after sent");
  return sent;
}

/** The digests of a staged generation whose credential holds `secret`, or undefined. */
function verifyStaged(
  dir: string,
  generation: string,
  secret?: string,
): { credential: string; consent: string } | undefined {
  const staged = generationPath(dir, generation);
  const read = selectPinned(staged);
  if ("refused" in read || (secret !== undefined && read.cred.credential !== secret))
    return undefined;
  try {
    new ConsentStore(staged, read.cred.credential).readFile();
    return { credential: read.pin.sha256, consent: digestNoFollow(join(staged, CONSENT_FILE)) };
  } catch {
    return undefined;
  }
}

/** The staged candidate of a sent attempt, verified against the record's digests. */
function stagedCandidate(dir: string, rec: ReloginRecord): Credential {
  const staged = generationPath(dir, rec.candidate.generation);
  const read = selectPinned(staged);
  const digests = verifyStaged(dir, rec.candidate.generation);
  if (
    "refused" in read ||
    digests === undefined ||
    digests.credential !== rec.candidate.credential ||
    digests.consent !== rec.candidate.consent ||
    read.cred.deviceId !== rec.deviceId ||
    read.cred.orgId !== rec.orgId ||
    read.cred.url !== rec.deployment
  )
    throw unverifiable(rec.deviceId, "the staged login is missing or changed");
  return read.cred;
}

/**
 * Sends the commit once. A lost or refused reply is followed by one `resolve` (which cancels a
 * proposal still pending or reads its winner), never by another commit. Throws
 * {@link ReloginBlocked} when neither answered: the outcome is unknown and the record stays `sent`.
 */
export async function commitOnce(
  fetchFn: FetchFn,
  rec: ReloginRecord,
  original: Credential,
  candidate: string,
): Promise<ReplacementDecision> {
  const target = { orgId: rec.orgId, deviceId: rec.deviceId, candidate };
  try {
    return await finishReplacement(fetchFn, rec.deployment, {
      mode: "commit",
      ...target,
      original: original.credential,
    });
  } catch {
    // lost, refused or unreadable: only resolve may follow
  }
  return resolveOnce(fetchFn, rec, candidate);
}

async function resolveOnce(
  fetchFn: FetchFn,
  rec: ReloginRecord,
  candidate: string,
): Promise<ReplacementDecision> {
  try {
    return await finishReplacement(fetchFn, rec.deployment, {
      mode: "resolve",
      orgId: rec.orgId,
      deviceId: rec.deviceId,
      candidate,
    });
  } catch (e) {
    // only the deployment's own refusal of the attempt is an answer; a rate limit, an error or
    // an unreadable reply leaves the outcome unknown
    if (
      e instanceof ApiError &&
      e.status >= 400 &&
      e.status < 500 &&
      e.code === "device_sign_in.code_invalid"
    )
      throw unverifiable(rec.deviceId, "the deployment no longer knows this attempt");
    throw new ReloginBlocked(
      `The outcome of the replacement of device ${rec.deviceId} is not known yet ` +
        `(${(e as Error).message}). Nothing new runs on this connection until it is: run ` +
        `\`capybara-device login --url ${rec.deployment}\` again once the deployment is reachable.`,
    );
  }
}

/** What a finished attempt left: the successor published, or the original kept. */
export type ReloginOutcome = "replaced" | "cancelled";

const clearRelogin = (owner: LogoutOwner, attempt: string): void => {
  owner.update((r) => {
    const base = r ?? { revision: 0 };
    if (base.relogin?.attempt !== attempt)
      throw new ReloginBlocked("The re-login changed meanwhile");
    const { relogin: _closed, ...rest } = base;
    return rest as OperationRecord;
  });
};

/**
 * Applies the deployment's decision, the same way for a commit's own answer and for a recovery:
 * only an exactly matching decision whose winner is still current is applied. Committed: the
 * staged pair is verified against the record, the pointer switched (or found switched), synced
 * and verified again, then the operation closes. Cancelled: the unchanged original is verified,
 * the operation closes, and only then the candidate is discarded. Anything else keeps both
 * generations and the operation open.
 */
export function recoverLogin(
  owner: LogoutOwner,
  rec: ReloginRecord,
  decision: ReplacementDecision,
  crash: CrashAt,
): ReloginOutcome {
  const { machineDir, deviceId } = owner.target;
  const dir = connectionDir(machineDir, deviceId);
  if (decision.deviceId !== rec.deviceId || decision.predecessorId !== rec.predecessorId)
    throw unverifiable(deviceId, "the deployment answered for another device or machine");
  if (!decision.current)
    throw unverifiable(deviceId, `the ${decision.outcome} outcome is no longer current`);
  if (decision.outcome === "committed") {
    const successor = decision.successorId;
    if (successor === null || successor === rec.predecessorId)
      throw unverifiable(deviceId, "the deployment named no new machine");
    if (rec.successorId !== undefined && rec.successorId !== successor)
      throw unverifiable(deviceId, "the deployment named another new machine");
    stagedCandidate(dir, rec);
    if (rec.phase !== "publishing") {
      const publishing: ReloginRecord = { ...rec, phase: "publishing", successorId: successor };
      owner.update((r) => {
        const base = r ?? { revision: 0 };
        if (base.relogin?.attempt !== rec.attempt)
          throw new ReloginBlocked("The re-login changed meanwhile");
        return { ...base, relogin: publishing };
      });
      crash("after publishing");
    }
    publishGeneration(dir, rec.candidate.generation);
    crash("after pointer");
    syncDir(dir);
    const now = selectPinned(dir);
    if (
      readGeneration(dir) !== rec.candidate.generation ||
      "refused" in now ||
      now.pin.sha256 !== rec.candidate.credential
    )
      throw unverifiable(deviceId, "the published login does not read back");
    clearRelogin(owner, rec.attempt);
    return "replaced";
  }
  // a decision never changes: cancelled after a recorded commit contradicts it
  if (rec.phase === "publishing" || rec.successorId !== undefined)
    throw unverifiable(deviceId, "the deployment answered cancelled after it committed");
  // cancelled, with A still current: the original must be exactly what was pinned
  const now = selectPinned(dir);
  if (
    "refused" in now ||
    !samePin(now.pin, rec.original.pin) ||
    readGeneration(dir) !== rec.original.generation
  )
    throw unverifiable(deviceId, "the original login changed on this computer");
  clearRelogin(owner, rec.attempt);
  discardStaged(dir, rec.candidate.generation);
  return "cancelled";
}

/** Removes one attempt's staged generation (never the selected one), then syncs its parent. */
function discardStaged(dir: string, generation: string): void {
  if (readGeneration(dir) === generation) return;
  const staged = generationPath(dir, generation);
  rmSync(staged, { recursive: true, force: true });
  try {
    syncDir(dirname(staged));
  } catch {
    // the generation is no longer referenced: a leftover directory selects nothing
  }
}

/**
 * Recovers the connection's open attempt under its locks. `preparing` proves nothing was sent:
 * with the original intact, only this attempt's staging is discarded, with no request. A `sent`
 * or `publishing` attempt may have reached the deployment: only `resolve` with the staged secret,
 * then {@link recoverLogin}. Returns undefined when no attempt is open.
 */
export async function resumeRelogin(
  owner: LogoutOwner,
  fetchFn: FetchFn,
  crash: CrashAt,
): Promise<ReloginOutcome | "discarded" | undefined> {
  const rec = owner.record()?.relogin;
  if (rec === undefined) return undefined;
  const { machineDir, deviceId } = owner.target;
  const dir = connectionDir(machineDir, deviceId);
  if (rec.phase === "preparing") {
    const now = selectPinned(dir);
    if (
      "refused" in now ||
      !samePin(now.pin, rec.original.pin) ||
      readGeneration(dir) !== rec.original.generation
    )
      throw unverifiable(deviceId, "the original login changed while the attempt was prepared");
    clearRelogin(owner, rec.attempt);
    discardStaged(dir, rec.candidate.generation);
    return "discarded";
  }
  const candidate = stagedCandidate(dir, rec);
  const decision = await resolveOnce(fetchFn, rec, candidate.credential);
  return recoverLogin(owner, rec, decision, crash);
}
