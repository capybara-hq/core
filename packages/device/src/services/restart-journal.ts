import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
} from "@capybara-hq/plugin-sdk";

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

import { type DeliveryChallenge, matchesDelivery } from "./restart-delivery.js";
import {
  inspectRestartEvidence,
  type RestartCandidate,
  type RestartWork,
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
  c: Connection & { currentBootId?: string | undefined },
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
        if (passive && existing?.phase !== "captured") return false;
        const enrollment = login(c);
        const now = c.now ?? Date.now;
        const time = now();
        check(positive(time));
        let next = change({ existing, enrollment, time });
        if (existing?.phase === "captured" && existing.delivery && !deliver) {
          // Only a fresh preparation on a verified successor can replace the terminal fence.
          check(
            existing.finish?.identity &&
              next.phase === "captured" &&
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
          check(login(c) === next.enrollment);
          check(c.currentBootId?.toLowerCase() === next.observedBootId);
          const actual = inspectRestartEvidence({
            ...c,
            deviceDir: c.cred.dir,
            expected: next.candidate,
            currentBootId: c.currentBootId,
          });
          check(JSON.stringify(actual) === JSON.stringify(next.candidate));
          const at = now();
          check(positive(at) && at >= time && (deliver || at < next.scope.expiresAt));
        };
        valid();
        // Also sync on retry. A failed directory fsync can leave the rename visible.
        if (next === existing) syncDir(c.stateDir);
        else writePrivate(file, encode(next), undefined, valid);
        valid();
        if (deliver) {
          check(next.phase === "captured" && next.delivery);
          if (!next.delivery.rows[0]) {
            const delivery = { ...next.delivery, rows: next.delivery.rows.map(() => true) };
            next = { ...next, delivery };
            writePrivate(file, encode(next));
            valid();
          }
        }
        const saved = read(file, c.cred);
        check(saved && encode(saved) === encode(next));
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

/** Prepare and capture in one durable write after the ordinary sweep. */
export function prepareRestartEvidence(
  input: Source & { scope: RestartScope; expected: RestartWork },
) {
  return update(input, ({ existing, enrollment, time }) => {
    const base = { scope: scopeOf(input.scope, input.cred), enrollment };
    const candidate = inspectRestartEvidence({
      ...input,
      deviceDir: input.cred.dir,
      expected: input.expected,
    });
    const observedBootId = input.currentBootId?.toLowerCase();
    check(candidate && observedBootId && observedBootId !== candidate.bootId);

    if (existing && same(existing, base)) {
      check(
        existing.phase === "captured" &&
          !existing.delivery &&
          time >= existing.capturedAt &&
          JSON.stringify(candidate) === JSON.stringify(existing.candidate),
      );
      return existing;
    }
    if (existing) successor(existing, base, time);
    syncDir(join(input.cred.dir, "placements"));
    syncDir(join(input.stateDir, HOST_RECORD_DIR_NAME));
    return { ...base, candidate, phase: "captured", observedBootId, capturedAt: time };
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

function captured({ existing, enrollment, time }: Update, deliver = false) {
  check(existing?.phase === "captured" && existing.enrollment === enrollment);
  check(
    time >= (existing.delivery?.recordedAt ?? existing.capturedAt) &&
      (deliver || time < existing.scope.expiresAt),
  );
  return existing;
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

      check(same(existing, { scope: scopeOf(input.scope, input.cred), enrollment: u.enrollment }));
      const { candidate } = existing;
      check(matches(candidate));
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
