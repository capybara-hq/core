import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../boot-id.js";
import { DEVICE_ID_PATTERN, machineDirOfConnection } from "../connections.js";
import { HOST_RECORD_DIR_NAME } from "../logout-evidence.js";
import {
  type Credential,
  deviceDir,
  isCurrentCredential,
  selectPinned,
  syncDir,
  withStateLock,
  writePrivate,
} from "../state.js";
import { BOOT_UUID_RE } from "./host-launcher/records.js";
import type { Placements } from "./placements.js";
import {
  inspectRestartEvidence,
  inspectRestartExit,
  type RestartCandidate,
  type RestartWork,
  stagedIdentity,
  validateRestartCandidate,
  validateWork,
} from "./restart-evidence.js";

const fileName = "restart-journal.json";
const format = "local-restart-journal-v1";
const limit = 600_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const digest = /^[0-9a-f]{64}$/;

interface Connection {
  stateDir: string;
  cred: Credential;
  platform: NodeJS.Platform;
  now?: () => number;
  nonBlocking?: boolean;
  /** Only for probes, under the lock after the final sync and validation. */
  recorded?: () => void;
}

interface Source extends Connection {
  currentBootId: string | undefined;
}

/** Trusted platform projection. Sequence increases over this connection's lifetime.
 * scopeDigest commits to the sealed work, authority revisions and original verifier.
 * The authenticated caller validates those independently of this local observation.
 */
export interface RestartScope {
  sequence: number;
  snapshotId: string;
  orgId: string;
  deviceId: string;
  ownerId: string;
  epoch: string;
  scopeDigest: string;
  expiresAt: number;
}

interface Base {
  scope: RestartScope;
  enrollment: string;
}
type Journal = Base &
  (
    | { phase: "cancelled" }
    | { phase: "prepared"; candidate: RestartCandidate; preparedAt: number }
    | {
        phase: "captured";
        candidate: RestartCandidate;
        preparedAt: number;
        capturedAt: number;
        observedBootId: string;
        staged?: string;
        exitIdentity?: string;
        exitedAt?: number;
      }
  );

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unavailable restart journal");
}

function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

function scopeOf(s: RestartScope, cred: Credential): RestartScope {
  const { sequence, snapshotId, orgId, deviceId, ownerId, epoch, scopeDigest, expiresAt } = s;
  check(positive(sequence) && positive(expiresAt));
  for (const id of [snapshotId, orgId, deviceId, ownerId, epoch])
    check(typeof id === "string" && DEVICE_ID_PATTERN.test(id));
  check(
    orgId === cred.orgId &&
      deviceId === cred.deviceId &&
      typeof scopeDigest === "string" &&
      digest.test(scopeDigest),
  );
  return { sequence, snapshotId, orgId, deviceId, ownerId, epoch, scopeDigest, expiresAt };
}

function login({ stateDir, cred }: Connection) {
  const selected = selectPinned(stateDir);
  check("pin" in selected);
  const stored = selected.cred;
  check(
    isCurrentCredential(stored) &&
      isCurrentCredential(cred) &&
      stored.deviceId === cred.deviceId &&
      stored.orgId === cred.orgId,
  );
  check(
    stored.credential &&
      stored.credential === cred.credential &&
      stored.dir === cred.dir &&
      stored.url === cred.url &&
      stored.connectUrl === cred.connectUrl,
  );
  return hash([format, selected.pin]);
}

function encode(row: Journal) {
  // Canonical encoding catches duplicate members and accidental corruption.
  // The checksum provides no authority. The kernel must revalidate all projections.
  const text = JSON.stringify({ format, row, checksum: hash([format, row]) });
  check(Buffer.byteLength(text) <= limit);
  return text;
}

function decode(bytes: Buffer, cred: Credential): Journal {
  const text = bytes.toString("utf8");
  const { row } = JSON.parse(text) as { row: Journal };
  const base = { scope: scopeOf(row.scope, cred), enrollment: row.enrollment };
  check(typeof row.enrollment === "string" && digest.test(row.enrollment));
  let canonical: Journal;
  if (row.phase === "cancelled") canonical = { ...base, phase: "cancelled" };
  else {
    const { candidate, preparedAt } = row;
    check(positive(preparedAt) && preparedAt < base.scope.expiresAt);
    validateRestartCandidate(candidate);
    const prepared = { ...base, candidate, preparedAt };
    if (row.phase === "prepared") canonical = { ...prepared, phase: "prepared" };
    else {
      check(row.phase === "captured");
      const { observedBootId, capturedAt } = row;
      check(positive(capturedAt) && capturedAt >= preparedAt && capturedAt < base.scope.expiresAt);
      check(
        typeof observedBootId === "string" &&
          BOOT_UUID_RE.test(observedBootId) &&
          observedBootId === observedBootId.toLowerCase() &&
          observedBootId !== candidate.bootId,
      );
      canonical = { ...prepared, phase: "captured", observedBootId, capturedAt };
      if (row.staged !== undefined) {
        check(typeof row.staged === "string" && digest.test(row.staged));
        canonical = { ...canonical, staged: row.staged };
      }
      if (row.exitIdentity !== undefined) {
        check(row.staged);
        const { exitIdentity, exitedAt } = row;
        check(typeof exitIdentity === "string" && digest.test(exitIdentity));
        check(
          typeof exitedAt === "number" &&
            positive(exitedAt) &&
            exitedAt >= capturedAt &&
            exitedAt < base.scope.expiresAt,
        );
        canonical = { ...canonical, exitIdentity, exitedAt };
      }
    }
  }
  check(bytes.equals(Buffer.from(encode(canonical))));
  return canonical;
}

function read(file: string, cred: Credential): Journal | undefined {
  const st = lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!st) return;
  check(
    st.isFile() &&
      st.nlink === 1n &&
      Number(st.uid) === process.getuid?.() &&
      (st.mode & 0o7777n) === 0o600n,
  );
  const size = Number(st.size);
  check(size > 0 && size <= limit);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const verify = () => {
      const now = fstatSync(fd, { bigint: true });
      check(
        now.dev === st.dev &&
          now.ino === st.ino &&
          now.ctimeNs === st.ctimeNs &&
          now.size === st.size,
      );
    };
    verify();
    const bytes = Buffer.alloc(size + 1);
    check(readSync(fd, bytes, 0, size + 1, 0) === size);
    verify();
    return decode(bytes.subarray(0, size), cred);
  } finally {
    closeSync(fd);
  }
}

function checkRoot({ stateDir, cred, platform }: Connection) {
  check(
    platform === "darwin" &&
      basename(stateDir) === cred.deviceId &&
      realpathSync.native(stateDir) === stateDir,
  );
  check(cred.dir === deviceDir(machineDirOfConnection(stateDir), cred.deviceId));
  for (const path of [dirname(stateDir), stateDir]) {
    const st = lstatSync(path);
    check(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o022));
    if (path === stateDir) check((st.mode & 0o7777) === 0o700);
  }
}

interface Update {
  existing: Journal | undefined;
  enrollment: string;
  time: number;
}

function update(c: Connection, change: (u: Update) => Journal, passive = false): boolean {
  try {
    checkRoot(c);
    const file = join(c.stateDir, fileName);
    if (passive && !lstatSync(file, { throwIfNoEntry: false })) return false;
    return withStateLock(
      c.stateDir,
      () => {
        checkRoot(c);
        const existing = read(file, c.cred);
        if (passive && existing?.phase !== "prepared" && existing?.phase !== "captured")
          return false;
        const enrollment = login(c);
        const now = c.now ?? Date.now;
        const time = now();
        check(positive(time));
        const next = change({ existing, enrollment, time });
        const valid = () => {
          if (next.phase === "cancelled") return;
          const at = now();
          check(positive(at) && at >= time && at < next.scope.expiresAt);
        };
        valid();
        // Also sync on retry. A failed directory fsync can leave the rename visible.
        if (next === existing) syncDir(c.stateDir);
        else writePrivate(file, encode(next));
        valid();
        c.recorded?.();
        return true;
      },
      passive || c.nonBlocking ? { waitMs: 0 } : {},
    );
  } catch {
    // Never convey private file contents or obstruct ordinary launcher cleanup.
    return false;
  }
}

function same(a: Base, b: Base) {
  return a.enrollment === b.enrollment && JSON.stringify(a.scope) === JSON.stringify(b.scope);
}

function successor(old: Journal, next: Base, time: number) {
  check(old.phase === "cancelled" || old.scope.expiresAt <= time);
  check(old.scope.sequence < next.scope.sequence && old.scope.snapshotId !== next.scope.snapshotId);
}

/** Call only after checking the enrollment, launch history and closed admission
 * under service serialization. No control frame can prepare a journal yet.
 */
export function prepareRestartEvidence(
  input: Source & { scope: RestartScope; expected: RestartWork },
) {
  return update(input, ({ existing, enrollment, time }) => {
    const base = { scope: scopeOf(input.scope, input.cred), enrollment };
    check(time < base.scope.expiresAt);
    const candidate = inspectRestartEvidence({
      ...input,
      deviceDir: input.cred.dir,
      phase: "prepare",
    });
    check(candidate);
    if (existing && same(existing, base)) {
      check(
        existing.phase === "prepared" &&
          time >= existing.preparedAt &&
          JSON.stringify(candidate) === JSON.stringify(existing.candidate),
      );
      return existing;
    }
    if (existing) successor(existing, base, time);
    return { ...base, candidate, preparedAt: time, phase: "prepared" };
  });
}

/** Preserve the sequence fence even when cancellation beats preparation. */
export function cancelRestartEvidence(input: Connection & { scope: RestartScope }) {
  return update(input, ({ existing, enrollment, time }) => {
    const base = { scope: scopeOf(input.scope, input.cred), enrollment };
    if (existing && !same(existing, base)) successor(existing, base, time);
    return { ...base, phase: "cancelled" };
  });
}

/** Passive, immediately before ordinary reboot cleanup. No exit or stop decision. */
export function captureRestartEvidence(
  input: Source & { service: string; originalBootId: string | undefined },
) {
  return update(
    input,
    ({ existing, enrollment, time }) => {
      check(existing && existing.phase !== "cancelled" && enrollment === existing.enrollment);
      check(time >= existing.preparedAt && time < existing.scope.expiresAt);
      const prepared = existing.candidate;
      check(
        input.service === prepared.service &&
          input.originalBootId?.toLowerCase() === prepared.bootId,
      );
      const candidate = inspectRestartEvidence({
        ...input,
        deviceDir: input.cred.dir,
        expected: prepared,
        phase: "capture",
        prepared,
      });
      check(candidate && JSON.stringify(candidate) === JSON.stringify(prepared));
      const observedBootId = input.currentBootId?.toLowerCase();
      check(observedBootId);
      if (existing.phase === "captured") {
        check(existing.exitIdentity === undefined);
        check(observedBootId === existing.observedBootId && time >= existing.capturedAt);
        return existing;
      }
      return {
        scope: existing.scope,
        enrollment,
        candidate,
        preparedAt: existing.preparedAt,
        phase: "captured",
        observedBootId,
        capturedAt: time,
      };
    },
    true,
  );
}

function captured({ existing, enrollment, time }: Update) {
  check(existing?.phase === "captured" && existing.enrollment === enrollment);
  check(time >= (existing.exitedAt ?? existing.capturedAt) && time < existing.scope.expiresAt);
  return existing;
}

/** Record the future inode while the original placement and launcher still match.
 * An interrupted attempt may restage only while both originals are intact.
 */
export function stageRestartExit(
  input: Source & { service: string; originalBootId: string | undefined },
  st: BigIntStats,
) {
  return update(
    input,
    (u) => {
      const existing = captured(u);
      const { candidate, observedBootId } = existing;
      check(
        !existing.exitIdentity &&
          input.service === candidate.service &&
          input.originalBootId?.toLowerCase() === candidate.bootId &&
          input.currentBootId?.toLowerCase() === observedBootId,
      );
      check(
        inspectRestartEvidence({
          ...input,
          deviceDir: input.cred.dir,
          phase: "capture",
          expected: candidate,
          prepared: candidate,
        }),
      );
      return { ...existing, staged: stagedIdentity(st) };
    },
    true,
  );
}

/** Between ordinary confirmExit and launcher removal. A retry must still have the
 * exact launcher and the same captured successor. Never create a missing capture.
 */
export function checkpointRestartExit(
  input: Source & { service: string; originalBootId: string | undefined },
) {
  return update(
    input,
    (u) => {
      const existing = captured(u);
      const { candidate, observedBootId } = existing;
      check(
        input.service === candidate.service &&
          input.originalBootId?.toLowerCase() === candidate.bootId,
      );
      check(existing.staged);
      const exitIdentity = inspectRestartExit({
        ...input,
        staged: existing.staged,
        deviceDir: input.cred.dir,
        candidate,
        observedBootId,
        launcher: "original",
      });
      check(exitIdentity);
      // A prior placement rename could have succeeded before its directory sync failed.
      syncDir(join(input.cred.dir, "placements"));
      if (existing.exitIdentity !== undefined) {
        check(existing.exitIdentity === exitIdentity);
        return existing;
      }
      return { ...existing, exitIdentity, exitedAt: u.time };
    },
    true,
  );
}

/** Local observation only, after ordinary cleanup under service serialization.
 * No receipt, decision or authority to act. Require fresh independent occupancy.
 */
export function verifyRestartExit(
  input: Source & { scope: RestartScope; expected: RestartWork; unoccupied: boolean },
) {
  if (input.unoccupied !== true) return false;
  return verifyCaptured(
    input,
    (candidate) =>
      JSON.stringify(validateWork(input.expected)) === JSON.stringify(validateWork(candidate)),
  );
}

function verifyCaptured(
  input: Source & { scope: RestartScope },
  matches: (candidate: RestartCandidate) => boolean,
) {
  return update(
    input,
    (u) => {
      const existing = captured(u);
      check(existing.exitIdentity);
      check(same(existing, { scope: scopeOf(input.scope, input.cred), enrollment: u.enrollment }));
      const { candidate, observedBootId } = existing;
      check(matches(candidate));
      check(existing.staged);
      const identity = inspectRestartExit({
        staged: existing.staged,
        platform: input.platform,
        stateDir: input.stateDir,
        deviceDir: input.cred.dir,
        currentBootId: input.currentBootId,
        candidate,
        observedBootId,
      });
      check(identity === existing.exitIdentity);
      syncDir(join(input.stateDir, HOST_RECORD_DIR_NAME));
      return existing;
    },
    true,
  );
}

type Probe = Extract<LocalRestartChallenge, { phase: "prepare" | "observe" | "confirm" }>;

/** Called synchronously under service serialization. Recheck the live
 * enrollment, closed admission and absence of occupants inside the state lock
 * before examining evidence, before persistence and after the directory sync. */
export function recordRestartProbe(
  input: Source & { current: () => boolean; idle: () => boolean },
  probe: Probe,
) {
  const now = () => {
    check(input.current() === true && input.idle() === true);
    // Occupancy checks can cross either deadline, including after the final sync.
    const at = (input.now ?? Date.now)();
    check(isLocalRestartChallengeCurrent(probe, at));
    if (probe.phase === "prepare") check(probe.scope.expiresAt - at >= 3600000);
    return at;
  };
  const source = { ...input, scope: probe.scope, now, nonBlocking: true };
  if (probe.phase === "prepare") {
    return prepareRestartEvidence({
      ...source,
      expected: { ...probe.work, machineId: probe.machineId, bootId: probe.bootId },
    });
  }
  // Observation and confirmation both recheck the same immutable
  // candidate read under this same lock. Never infer a set from the new boot.
  if (
    (probe.phase !== "observe" && probe.phase !== "confirm") ||
    probe.observedBootId !== input.currentBootId?.toLowerCase()
  )
    return false;
  return verifyCaptured(
    source,
    (candidate) => candidate.machineId === probe.machineId && candidate.bootId === probe.bootId,
  );
}

/** One synchronous sweep per record directory. Only the eligible observed
 * launch can stage an exit. Ordinary cleanup still owns all exit decisions.
 */
export function restartSweep(c: Connection, placements: Placements) {
  let published: string | undefined;
  let observation: (Source & { service: string; originalBootId: string }) | undefined;
  return {
    observeRestart(service: string, originalBootId: string) {
      if (c.platform !== "darwin" || service !== "local-agents.agents") return;
      const source = { ...c, service, originalBootId, currentBootId: currentBootId() };
      captureRestartEvidence(source);
      observation = source;
    },
    confirmExit(name: string, token: string) {
      const input = observation?.service === name ? observation : undefined;
      published = placements.confirmExit(
        name,
        token,
        input ? (st) => stageRestartExit(input, st) : undefined,
      )
        ? name
        : undefined;
    },
    beforeRemove(name: string) {
      if (c.platform !== "darwin" || name !== "local-agents.agents") return;
      const input = observation;
      observation = undefined;
      if (input && checkpointRestartExit(input)) return;
      // A freshly published exit already invalidated every prior file identity.
      if (published === name) return;
      // An interrupted prior sweep may already have recorded an exit checkpoint.
      // Losing the launcher after a conflicting retry must not validate that old exit.
      if (lstatSync(join(c.stateDir, fileName), { throwIfNoEntry: false }))
        placements.invalidateExitObservation(name);
    },
  };
}
