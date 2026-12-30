import { type BigIntStats, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
} from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../boot-id.js";
import { machineDirOfConnection } from "../connections.js";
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
import type { Placements } from "./placements.js";
import { type DeliveryChallenge, matchesDelivery } from "./restart-delivery.js";
import {
  inspectRestartEvidence,
  inspectRestartExit,
  type RestartCandidate,
  type RestartWork,
  stagedIdentity,
  validateWork,
} from "./restart-evidence.js";
import { finishRestart } from "./restart-finish.js";
import {
  type Base,
  check,
  encode,
  format,
  hash,
  type Journal,
  positive,
  type RestartScope,
  read,
  scopeOf,
} from "./restart-journal-codec.js";

export type { RestartScope } from "./restart-journal-codec.js";

const fileName = "restart-journal.json";
interface Connection {
  stateDir: string;
  cred: Credential;
  platform: NodeJS.Platform;
  now?: () => number;
  nonBlocking?: boolean;
  current?: () => boolean;
  /** Only for probes, under the lock after the final sync and validation. */
  recorded?: () => void;
}

interface Source extends Connection {
  currentBootId: string | undefined;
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

function update(
  c: Connection,
  change: (u: Update) => Journal,
  passive = false,
  deliver = false,
): boolean {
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
        if (existing?.phase === "captured" && existing.delivery && !deliver) {
          // Only a fresh preparation on a verified successor can replace the terminal fence.
          check(
            existing.finish?.identity &&
              next.phase === "prepared" &&
              next.enrollment === existing.enrollment &&
              next.candidate.machineId === existing.candidate.machineId &&
              next.candidate.generation > existing.candidate.generation &&
              next.candidate.placementId !== existing.candidate.placementId,
          );
        }
        const valid = () => {
          if (next.phase === "cancelled") {
            if (c.current) check(c.current() === true);
            return;
          }
          const at = now();
          check(positive(at) && at >= time && (deliver || at < next.scope.expiresAt));
        };
        valid();
        // Also sync on retry. A failed directory fsync can leave the rename visible.
        if (next === existing) syncDir(c.stateDir);
        else
          writePrivate(
            file,
            encode(next),
            undefined,
            next.phase === "cancelled" ? valid : undefined,
          );
        valid();
        if (deliver) {
          check(next.phase === "captured" && next.delivery);
          if (!next.delivery.rows[0]) {
            const delivery = { ...next.delivery, rows: next.delivery.rows.map(() => true) };
            writePrivate(file, encode({ ...next, delivery }));
            valid();
          }
        }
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
  check(
    old.phase === "cancelled" ||
      old.scope.expiresAt <= time ||
      (old.phase === "captured" && old.finish?.identity),
  );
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
    if (existing?.phase === "cancelled" && same(existing, base)) return existing;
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

function captured({ existing, enrollment, time }: Update, deliver = false) {
  check(existing?.phase === "captured" && existing.enrollment === enrollment);
  check(
    time >= (existing.delivery?.recordedAt ?? existing.exitedAt ?? existing.capturedAt) &&
      (deliver || time < existing.scope.expiresAt),
  );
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
  decisionId?: string,
) {
  return update(
    input,
    (u) => {
      const existing = captured(u, decisionId !== undefined);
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
      if (decisionId !== undefined) {
        if (existing.delivery)
          check(!existing.finish && existing.delivery.decisionId === decisionId);
        else
          return {
            ...existing,
            delivery: { decisionId, recordedAt: u.time, rows: candidate.treeIds.map(() => false) },
          };
      }
      return existing;
    },
    true,
    decisionId !== undefined,
  );
}

type Probe =
  | Extract<LocalRestartChallenge, { phase: "prepare" | "observe" | "confirm" }>
  | DeliveryChallenge
  | (Extract<LocalRestartChallenge, { decisionId: string }> & { phase: "finish" });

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
  if (probe.phase === "finish") {
    try {
      checkRoot(source);
      return withStateLock(
        source.stateDir,
        () => {
          finishRestart(source, probe, join(source.stateDir, fileName), () => {
            checkRoot(source);
            return login(source);
          });
          source.recorded?.();
          return true;
        },
        { waitMs: 0 },
      );
    } catch {
      return false;
    }
  }
  if (probe.phase === "deliver") {
    if (probe.observedBootId !== input.currentBootId?.toLowerCase()) return false;
    return verifyCaptured(
      source,
      (candidate) => matchesDelivery(probe, candidate),
      probe.decisionId,
    );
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
