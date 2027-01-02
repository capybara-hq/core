import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT, parseServicePlacement } from "@capybara-hq/plugin-sdk";
import { machineDirOfConnection } from "../connections.js";
import { HOST_RECORD_DIR_NAME } from "../logout-evidence.js";
import { deviceDir } from "../state.js";
import { HOST_DIGEST_RE } from "./host-consent.js";
import { BOOT_UUID_RE } from "./host-launcher/records.js";
import { encodeMutation, nextMutation } from "./placement-mutation.js";
import { checkRelativePath } from "./supervisor/fs.js";

const SERVICE = "local-agents.agents";
const MACHINE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
// Up to 4096 IDs of 128 bytes in pending + stopped, and as many again in stopping.
const MAX_PLACEMENT = 1_200_000;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export interface RestartWork {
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

/** Only the placement ID and installation boot may leave the machine as a hint. */
export interface RestartCandidate extends RestartWork {
  readonly mutation: number;
  readonly exitDigest: string;
  readonly exitIdentity: string;
  readonly staged: string;
}

type Inspection = {
  deviceDir: string;
  stateDir: string;
  platform: NodeJS.Platform;
  currentBootId: string | undefined;
};

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete local restart evidence");
}

function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.mode, s.uid, s.nlink].join("/");
}

/** The rename changes ctime. These fields span publication on the same boot. */
export function stagedIdentity(s: BigIntStats) {
  return hash([s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.size].join("/"));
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

function readRecord(root: string) {
  requireEvidence(root === resolve(root) && root === realpathSync.native(root));
  // Login creates the device root under the user's umask. Only placements
  // and the connection state are necessarily owner-only.
  const directory = "placements";
  const ancestor = checkedDirectory(dirname(root), false);
  const parent = checkedDirectory(root, false);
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
  requireEvidence(size > 0 && size <= MAX_PLACEMENT);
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
    requireEvidence(text === JSON.stringify(value));
    const entries = readdirSync(dir).filter((f) => f.endsWith(".json"));
    requireEvidence(entries.length === 1 && entries[0] === basename(file));
    return {
      text,
      staged: stagedIdentity(st),
      identity: hash(JSON.stringify([stamp(st), text])),
      value,
      verify() {
        requireEvidence(
          realpathSync.native(root) === root &&
            ancestor === checkedDirectory(dirname(root), false) &&
            parent === checkedDirectory(root, false) &&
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

export function validateWork(w: RestartWork): RestartWork {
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

function matchWork(value: unknown, w: RestartWork) {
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
    "retiredByRestart",
  ]);
  requireEvidence(
    b.machineId === w.machineId && b.placementId === w.placementId && b.generation === w.generation,
  );
  requireEvidence(b.digest === w.digest && b.entry === w.entry && boot(b.bootId) === w.bootId);
  if (b.retired !== undefined)
    requireEvidence(
      typeof b.retired === "string" && ID.test(b.retired) && b.retired !== w.placementId,
    );
  if (b.retiredByRestart !== undefined)
    requireEvidence(b.retiredByRestart === true && b.retired !== undefined);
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
  return b;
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

/** Inspect under the state lock. Derive the hint and all subsequent checks
 * from the same bounded private file. No launcher identity is reconstructed. */
export function inspectRestartEvidence(
  input: Inspection & { expected?: RestartWork },
): RestartCandidate | undefined {
  try {
    requireEvidence(input.platform === "darwin");
    requireEvidence(
      input.deviceDir ===
        deviceDir(machineDirOfConnection(input.stateDir), basename(input.stateDir)),
    );
    const verify = absentLauncher(input.stateDir);
    const placement = readRecord(input.deviceDir);
    const raw = placement.value as RestartWork & { pending: string[] };
    const w = validateWork(input.expected ?? { ...raw, service: SERVICE, treeIds: raw.pending });
    const b = matchWork(raw, w);
    requireEvidence(b.launch === "exited" && typeof b.mutation === "number");
    nextMutation(nextMutation(nextMutation(b.mutation)));
    boot(input.currentBootId);
    noReceipts(input.deviceDir, w);
    placement.verify();
    verify();
    return Object.freeze({
      ...w,
      mutation: b.mutation,
      exitDigest: hash(placement.text),
      exitIdentity: placement.identity,
      staged: placement.staged,
    });
  } catch {
    return;
  }
}

export function validateRestartCandidate(value: RestartCandidate) {
  const { mutation, exitDigest, exitIdentity, staged } = value;
  requireEvidence(typeof mutation === "number");
  nextMutation(mutation);
  for (const id of [exitDigest, exitIdentity, staged])
    requireEvidence(typeof id === "string" && /^[a-f0-9]{64}$/.test(id));
  const candidate = { ...validateWork(value), mutation, exitDigest, exitIdentity, staged };
  requireEvidence(JSON.stringify(candidate) === JSON.stringify(value));
  return candidate;
}

function absentLauncher(stateDir: string) {
  requireEvidence(realpathSync.native(stateDir) === stateDir);
  const ancestor = checkedDirectory(dirname(stateDir), false);
  const root = checkedDirectory(stateDir, true);
  const dir = join(stateDir, HOST_RECORD_DIR_NAME);
  const child = checkedDirectory(dir, true);
  requireEvidence(!readdirSync(dir).length);
  return () => {
    requireEvidence(
      realpathSync.native(stateDir) === stateDir &&
        ancestor === checkedDirectory(dirname(stateDir), false) &&
        root === checkedDirectory(stateDir, true) &&
        child === checkedDirectory(dir, true) &&
        !readdirSync(dir).length,
    );
  };
}

/** Compare the old checkpoint or its exact authorized successor, never infer
 * release from an empty pending list. The caller holds both service and state locks. */
export function inspectFinishProjection(
  input: Inspection,
  candidate: RestartCandidate,
  observedBootId: string,
  decisionId: string,
  exitIdentity: string,
  staged: string,
  afterDigest?: string,
) {
  requireEvidence(
    input.platform === "darwin" &&
      boot(input.currentBootId) === observedBootId &&
      observedBootId !== candidate.bootId,
  );
  requireEvidence(
    input.deviceDir === deviceDir(machineDirOfConnection(input.stateDir), basename(input.stateDir)),
  );
  const verify = absentLauncher(input.stateDir);
  const placement = readRecord(input.deviceDir);
  const identity = placement.identity;
  const digest = hash(placement.text);
  const projection = () => {
    if (afterDigest && digest === afterDigest) {
      requireEvidence(
        (placement.value as { restartDecision?: unknown }).restartDecision === decisionId,
      );
      return { side: "after", identity, staged: placement.staged, afterDigest } as const;
    }
    requireEvidence(
      digest === candidate.exitDigest && identity === exitIdentity && placement.staged === staged,
    );
    const b = matchWork(placement.value, candidate);
    requireEvidence(b.launch === "exited" && b.mutation !== undefined);
    const bytes = encodeMutation(
      { ...b, pending: [], stopping: [], restartDecision: decisionId },
      b.mutation,
    );
    const expected = hash(bytes);
    requireEvidence(afterDigest === undefined || afterDigest === expected);
    return { side: "before", bytes, afterDigest: expected } as const;
  };
  const result = projection();
  noReceipts(input.deviceDir, candidate);
  placement.verify();
  verify();
  return result;
}
