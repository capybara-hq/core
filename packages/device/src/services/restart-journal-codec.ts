import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { DEVICE_ID_PATTERN } from "../connections.js";
import type { Credential } from "../state.js";
import { BOOT_UUID_RE } from "./host-launcher/records.js";
import { type Delivery, decodeDelivery } from "./restart-delivery.js";
import { type RestartCandidate, validateRestartCandidate } from "./restart-evidence.js";
export const format = "local-restart-journal-v1";
const limit = 600_000;
export const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const digest = /^[0-9a-f]{64}$/;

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

export interface Base {
  scope: RestartScope;
  enrollment: string;
}
export type Journal = Base &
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
        delivery?: Delivery;
        /** The before projection is already pinned by candidate.exitDigest and exitIdentity. */
        finish?: { afterDigest: string; startedAt: number; staged: string; identity?: string };
      }
  );

export function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unavailable restart journal");
}

export function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

export function scopeOf(s: RestartScope, cred: Credential): RestartScope {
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

export function encode(row: Journal) {
  // Canonical encoding catches duplicate members and accidental corruption.
  // The checksum provides no authority. The kernel must revalidate all projections.
  const text = JSON.stringify({ format, row, checksum: hash([format, row]) });
  check(Buffer.byteLength(text) <= limit);
  return text;
}

type Captured = Extract<Journal, { phase: "captured" }>;

function decodeExit(row: Captured, canonical: Captured): Captured {
  const { capturedAt, candidate, scope } = canonical;
  check(row.staged);
  const { exitIdentity, exitedAt } = row;
  check(typeof exitIdentity === "string" && digest.test(exitIdentity));
  check(
    typeof exitedAt === "number" &&
      positive(exitedAt) &&
      exitedAt >= capturedAt &&
      exitedAt < scope.expiresAt,
  );
  canonical = { ...canonical, exitIdentity, exitedAt };
  if (row.delivery !== undefined)
    canonical = {
      ...canonical,
      delivery: decodeDelivery(row.delivery, exitedAt, candidate.treeIds.length),
    };
  if (row.finish !== undefined) {
    const { afterDigest, startedAt, staged, identity } = row.finish;
    check(typeof staged === "string" && digest.test(staged));
    check(
      canonical.delivery?.rows[0] &&
        positive(startedAt) &&
        startedAt >= canonical.delivery.recordedAt,
    );
    check(typeof afterDigest === "string" && digest.test(afterDigest));
    check(identity === undefined || (typeof identity === "string" && digest.test(identity)));
    canonical = {
      ...canonical,
      finish: {
        afterDigest,
        startedAt,
        staged,
        ...(identity === undefined ? {} : { identity }),
      },
    };
  }
  return canonical;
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
      if (row.exitIdentity !== undefined) canonical = decodeExit(row, canonical);
    }
  }
  check(bytes.equals(Buffer.from(encode(canonical))));
  return canonical;
}

export function read(file: string, cred: Credential): Journal | undefined {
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
