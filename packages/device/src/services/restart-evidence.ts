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
import { basename, dirname, join, resolve } from "node:path";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT, parseServicePlacement } from "@capybara-hq/plugin-sdk";
import { machineDirOfConnection } from "../connections.js";
import { HOST_RECORD_DIR_NAME } from "../logout-evidence.js";
import { deviceDir } from "../state.js";
import { HOST_DIGEST_RE } from "./host-consent.js";
import { BOOT_UUID_RE, TOKEN_RE } from "./host-launcher/records.js";
import { nextMutation } from "./placement-mutation.js";
import { checkRelativePath } from "./supervisor/fs.js";
import { serviceCodeRoot } from "./supervisor/types.js";

const SERVICE = "local-agents.agents";
const MACHINE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
// Up to 4096 IDs of 128 bytes in pending + stopped, and as many again in stopping.
const MAX_PLACEMENT = 1_200_000;
const MAX_LAUNCH = 256 * 1024;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

interface RestartWork {
  readonly service: string;
  readonly machineId: string;
  readonly placementId: string;
  readonly generation: number;
  readonly digest: string;
  /** Relative to this service's code directory. */
  readonly entry: string;
  readonly bootId: string;
  readonly treeIds: readonly string[];
}

/** Local to the device journal. Never return even the fingerprint to the platform. */
export interface RestartCandidate extends RestartWork {
  readonly fingerprint: string;
}

type Inspection = {
  deviceDir: string;
  stateDir: string;
  platform: NodeJS.Platform;
  currentBootId: string | undefined;
  expected: RestartWork;
} & ({ phase: "prepare"; prepared?: never } | { phase: "capture"; prepared: RestartCandidate });

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete local restart evidence");
}

function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.mode, s.uid, s.nlink].join("/");
}

function checkedDirectory(dir: string, privateMode: boolean) {
  const st = lstatSync(dir, { bigint: true });
  requireEvidence(
    st.isDirectory() &&
      Number(st.uid) === process.getuid?.() &&
      (st.mode & 0o022n) === 0n &&
      (!privateMode || (st.mode & 0o7777n) === 0o700n),
  );
  return stamp(st);
}

function readRecord(root: string, directory: string, limit: number) {
  requireEvidence(root === resolve(root) && root === realpathSync.native(root));
  // Login creates the device root under the user's umask. Only placements
  // and the connection state are necessarily owner-only.
  const privateMode = directory === HOST_RECORD_DIR_NAME;
  const ancestor = checkedDirectory(dirname(root), false);
  const parent = checkedDirectory(root, privateMode);
  const dir = join(root, directory);
  const child = checkedDirectory(dir, true);
  const file = join(dir, `${SERVICE}.json`);
  const st = lstatSync(file, { bigint: true });
  requireEvidence(
    st.isFile() &&
      st.nlink === 1n &&
      Number(st.uid) === process.getuid?.() &&
      (st.mode & 0o7777n) === 0o600n,
  );
  const size = Number(st.size);
  requireEvidence(size > 0 && size <= limit);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const sameFile = (other: BigIntStats) => stamp(st) === stamp(other);
    requireEvidence(sameFile(fstatSync(fd, { bigint: true })));
    const bytes = Buffer.alloc(size + 1);
    requireEvidence(readSync(fd, bytes, 0, size + 1, 0) === size);
    requireEvidence(sameFile(fstatSync(fd, { bigint: true })));
    const text = bytes.toString("utf8", 0, size);
    requireEvidence(bytes.subarray(0, size).equals(Buffer.from(text)));
    const value: unknown = JSON.parse(text);
    // Both writers use JSON.stringify. A trailing LF is present on the original
    // host record but not a sweep rewrite. This also rejects duplicate keys at any depth.
    const encoded = JSON.stringify(value);
    requireEvidence(
      text === encoded || (directory === HOST_RECORD_DIR_NAME && text === `${encoded}\n`),
    );
    return {
      // A same-content replacement is a different record. A mount's dev
      // number, unlike a persisted inode, need not survive a reboot.
      identity: [st.ino.toString(), st.ctimeNs.toString(), text],
      value,
      verify() {
        requireEvidence(
          realpathSync.native(root) === root &&
            ancestor === checkedDirectory(dirname(root), false) &&
            parent === checkedDirectory(root, privateMode) &&
            child === checkedDirectory(dir, true),
        );
        requireEvidence(sameFile(lstatSync(file, { bigint: true })));
      },
    };
  } finally {
    closeSync(fd);
  }
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  requireEvidence(value !== null && typeof value === "object" && !Array.isArray(value));
  requireEvidence(Object.keys(value).every((key) => keys.includes(key)));
  return value as Record<string, unknown>;
}

function boot(value: unknown) {
  requireEvidence(typeof value === "string" && BOOT_UUID_RE.test(value));
  return value.toLowerCase();
}

function trees(value: unknown): string[] {
  requireEvidence(Array.isArray(value) && value.length <= LOCAL_AGENT_PLACEMENT_TREE_LIMIT);
  const ids: string[] = [];
  for (const id of value) {
    requireEvidence(typeof id === "string" && ID.test(id));
    ids.push(id);
  }
  requireEvidence(new Set(ids).size === ids.length);
  return ids.sort();
}

function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function validateWork(w: RestartWork): RestartWork {
  requireEvidence(
    w.service === SERVICE && typeof w.machineId === "string" && MACHINE.test(w.machineId),
  );
  parseServicePlacement({ placementId: w.placementId, generation: w.generation }, { host: true });
  requireEvidence(typeof w.digest === "string" && HOST_DIGEST_RE.test(w.digest));
  const treeIds = trees(w.treeIds);
  requireEvidence(treeIds.length > 0);
  return {
    service: SERVICE,
    machineId: w.machineId,
    placementId: w.placementId,
    generation: w.generation,
    digest: w.digest,
    entry: checkRelativePath(w.entry, "entry"),
    bootId: boot(w.bootId),
    treeIds: Object.freeze(treeIds),
  };
}

function matchPlacement(value: unknown, w: RestartWork) {
  const b = record(value, [
    "mutation",
    "machineId",
    "placementId",
    "generation",
    "digest",
    "entry",
    "bootId",
    "launch",
    "pending",
    "stopping",
    "stopped",
    "unsent",
    "retired",
    "retiredMachineId",
    "retiredBootId",
  ]);
  nextMutation(b.mutation);
  requireEvidence(
    b.machineId === w.machineId && b.placementId === w.placementId && b.generation === w.generation,
  );
  requireEvidence(b.digest === w.digest && b.entry === w.entry && boot(b.bootId) === w.bootId);
  if (b.retired !== undefined)
    requireEvidence(
      typeof b.retired === "string" && ID.test(b.retired) && b.retired !== w.placementId,
    );
  if (b.retiredMachineId !== undefined)
    requireEvidence(
      b.retired !== undefined &&
        typeof b.retiredMachineId === "string" &&
        MACHINE.test(b.retiredMachineId),
    );
  if (b.retiredBootId !== undefined)
    requireEvidence(b.retired !== undefined && boot(b.retiredBootId));
  requireEvidence(sameIds(trees(b.pending), w.treeIds) && sameIds(trees(b.stopping), w.treeIds));
  requireEvidence(b.unsent === undefined || trees(b.unsent).length === 0);
  const stopped = trees(b.stopped);
  const pending = new Set(w.treeIds);
  requireEvidence(
    pending.size + stopped.length <= LOCAL_AGENT_PLACEMENT_TREE_LIMIT &&
      !stopped.some((id) => pending.has(id)),
  );
  const { token } = record(b.launch, ["token"]);
  requireEvidence(typeof token === "string" && TOKEN_RE.test(token));
  return token;
}

function validPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 && pid <= 2147483647;
}

function checkDescendants(h: Record<string, unknown>) {
  // Only the initial pending record can precede track(). A completed scan
  // persists both fields even when the process had no descendants.
  if (h.observation === "pending" && h.tracked === undefined && h.starts === undefined) return;
  requireEvidence(Array.isArray(h.tracked) && new Set(h.tracked).size === h.tracked.length);
  requireEvidence(h.starts && typeof h.starts === "object" && !Array.isArray(h.starts));
  const starts = h.starts as Record<string, unknown>;
  requireEvidence(Object.keys(starts).length === h.tracked.length);
  for (const pid of h.tracked) {
    requireEvidence(validPid(pid) && pid !== h.pid);
    const start = starts[pid];
    requireEvidence(
      typeof start === "string" && /^[1-9]\d*$/.test(start) && Number.isSafeInteger(Number(start)),
    );
  }
}

function matchLauncher(value: unknown, w: RestartWork, deviceDir: string, token: string) {
  const h = record(value, [
    "pid",
    "pgid",
    "entry",
    "token",
    "startMs",
    "containment",
    "bootId",
    "observation",
    "starts",
    "tracked",
  ]);
  requireEvidence(h.containment === "process-group" && validPid(h.pid) && h.pgid === h.pid);
  requireEvidence(
    typeof h.startMs === "number" && Number.isSafeInteger(h.startMs) && h.startMs > 0,
  );
  requireEvidence(
    h.entry === join(serviceCodeRoot(deviceDir), SERVICE, w.entry) &&
      h.token === token &&
      boot(h.bootId) === w.bootId,
  );
  // Pending is the durable pre-release observation and survives interrupted launches.
  // It can identify a launch but cannot establish dispatch or same-boot quiescence.
  requireEvidence(
    h.observation === "pending" || h.observation === "session" || h.observation === "quiesced",
  );
  checkDescendants(h);
}

function noReceipts(deviceDir: string, w: RestartWork) {
  let dir = deviceDir;
  for (const part of ["svc-host", SERVICE, ".cap-tree-stops", hash(w.placementId)]) {
    dir = join(dir, part);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return;
    requireEvidence(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o022));
    if (part !== SERVICE && part !== "svc-host") requireEvidence((st.mode & 0o7777) === 0o700);
  }
  for (const id of w.treeIds)
    requireEvidence(!lstatSync(join(dir, hash(id)), { throwIfNoEntry: false }));
}

/**
 * Called only under the device state and service locks, before launcher cleanup.
 * The caller checks occupants, live admission, enrollment and the platform's accepted
 * launch history independently. A pending ID can also originate in a stop request.
 * Capture requires the exact durable preparation, never a fresh post-boot snapshot.
 */
export function inspectRestartEvidence(input: Inspection): RestartCandidate | undefined {
  try {
    requireEvidence(input.platform === "darwin");
    const machineDir = machineDirOfConnection(input.stateDir);
    requireEvidence(input.deviceDir === deviceDir(machineDir, basename(input.stateDir)));
    const w = validateWork(input.expected);
    const current = boot(input.currentBootId);
    if (input.phase === "prepare")
      requireEvidence(input.prepared === undefined && current === w.bootId);
    else requireEvidence(input.phase === "capture" && current !== w.bootId);
    const placement = readRecord(input.deviceDir, "placements", MAX_PLACEMENT);
    const token = matchPlacement(placement.value, w);
    const host = readRecord(input.stateDir, HOST_RECORD_DIR_NAME, MAX_LAUNCH);
    matchLauncher(host.value, w, input.deviceDir, token);
    noReceipts(input.deviceDir, w);
    placement.verify();
    host.verify();
    const fingerprint = hash(
      JSON.stringify(["local-restart-v1", placement.identity, host.identity]),
    );
    if (input.phase === "capture") {
      requireEvidence(input.prepared.fingerprint === fingerprint);
      requireEvidence(JSON.stringify(validateWork(input.prepared)) === JSON.stringify(w));
    }
    return Object.freeze({ ...w, fingerprint });
  } catch {
    return undefined;
  }
}
