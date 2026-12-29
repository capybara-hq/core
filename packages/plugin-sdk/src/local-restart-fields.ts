import { controlId } from "./device-control-fields.js";
import { parseServicePlacement } from "./device-controls.js";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT } from "./device-service.js";
import { data, member, record, requireValid } from "./local-command-fields.js";

/** Immutable public projection. The scope digest also binds the platform-only history. */
export interface LocalRestartScope {
  snapshotId: string;
  sequence: number;
  orgId: string;
  deviceId: string;
  ownerId: string;
  epoch: string;
  scopeDigest: string;
  expiresAt: number;
}

/** Together with the challenge machineId and bootId this is the complete local work set. */
export interface LocalRestartWork {
  service: "local-agents.agents";
  placementId: string;
  generation: number;
  digest: string;
  entry: string;
  treeIds: readonly string[];
}

export interface LocalRestartIdentity {
  scope: LocalRestartScope;
  machineId: string;
  bootId: string;
  connectionId: string;
  attempt: string;
  nonce: string;
}

export type LocalRestartChallenge = LocalRestartIdentity & {
  type: "restart.challenge";
  issuedAt: number;
  deadline: number;
} & (
    | { phase: "prepare"; work: LocalRestartWork }
    | { phase: "observe"; observedBootId: string }
    | { phase: "confirm"; observedBootId: string; reviewId: string }
    | {
        phase: "deliver" | "finish";
        observedBootId: string;
        decisionId: string;
        work: LocalRestartWork;
      }
  );

export type LocalRestartKernelFrame =
  | LocalRestartChallenge
  | {
      type: "restart.cancel";
      scope: LocalRestartScope;
      machineId: string;
      connectionId: string;
    };

export type LocalRestartEvidence = LocalRestartIdentity &
  (
    | { type: "restart.proof"; phase: "prepare" }
    | { type: "restart.proof"; phase: "observe"; observedBootId: string }
    | { type: "restart.proof"; phase: "confirm"; observedBootId: string; reviewId: string }
    | ({
        type: "restart.receipt";
        observedBootId: string;
        decisionId: string;
        treeIds: readonly string[];
      } & (
        | { phase: "deliver"; status: "progress" | "complete" }
        | { phase: "finish"; status: "finished" }
      ))
  );

export type LocalRestartMachineFrame =
  | (LocalRestartEvidence & { proof: string })
  | {
      type: "restart.refused";
      attempt: string;
      reason: "unavailable" | "expired" | "mismatch" | "busy";
    };

const scopeKeys = [
  "snapshotId",
  "sequence",
  "orgId",
  "deviceId",
  "ownerId",
  "epoch",
  "scopeDigest",
  "expiresAt",
];
const idKeys = ["scope", "machineId", "bootId", "connectionId", "attempt", "nonce"];
const challengeKeys = ["type", "phase", "issuedAt", "deadline", ...idKeys];
const receiptKeys = ["type", "phase", ...idKeys];

function uuid(value: unknown) {
  requireValid(
    typeof value === "string" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value),
  );
  return value;
}
function boot(value: unknown, old?: string) {
  const id = uuid(value);
  requireValid(id[14] === "4" && id !== old);
  return id;
}
function positive(value: unknown) {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}
export function digest(value: unknown) {
  requireValid(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
  return value;
}

function scope(value: unknown): LocalRestartScope {
  const r = record(value, scopeKeys);
  return {
    snapshotId: uuid(r.snapshotId),
    sequence: positive(r.sequence),
    orgId: controlId(r.orgId, "orgId"),
    deviceId: controlId(r.deviceId, "deviceId"),
    ownerId: controlId(r.ownerId, "ownerId"),
    epoch: controlId(r.epoch, "epoch"),
    scopeDigest: digest(r.scopeDigest),
    expiresAt: positive(r.expiresAt),
  };
}

function identity(r: Record<string, unknown>): LocalRestartIdentity {
  return {
    scope: scope(r.scope),
    machineId: uuid(r.machineId),
    bootId: boot(r.bootId),
    connectionId: uuid(r.connectionId),
    attempt: uuid(r.attempt),
    nonce: uuid(r.nonce),
  };
}

function ids(value: unknown): string[] {
  requireValid(
    Array.isArray(value) && value.length > 0 && value.length <= LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  );
  requireValid(Reflect.ownKeys(value).length === value.length + 1);
  const result: string[] = [];
  let previous = "";
  for (let i = 0; i < value.length; i++) {
    const id = controlId(data(value, i), "treeId");
    requireValid(id > previous);
    result.push(id);
    previous = id;
  }
  return result;
}

function work(value: unknown): LocalRestartWork {
  const r = record(value, ["service", "placementId", "generation", "digest", "entry", "treeIds"]);
  const placement = parseServicePlacement(
    { placementId: r.placementId, generation: r.generation },
    { host: true },
  );
  requireValid(placement && r.service === "local-agents.agents");
  requireValid(typeof r.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(r.digest));
  // Match the service supervisor's relative POSIX entry rules, including safe display text.
  const entry = r.entry;
  requireValid(typeof entry === "string" && entry.length > 0 && entry.length <= 512);
  requireValid(!/[\\\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(entry));
  requireValid(entry.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
  return { service: r.service, ...placement, digest: r.digest, entry, treeIds: ids(r.treeIds) };
}

const extras = {
  prepare: ["work"],
  observe: ["observedBootId"],
  confirm: ["observedBootId", "reviewId"],
  deliver: ["observedBootId", "decisionId", "work"],
  finish: ["observedBootId", "decisionId", "work"],
};
const phases = ["prepare", "observe", "confirm", "deliver", "finish"] as const;

export function kernel(value: unknown): LocalRestartKernelFrame {
  requireValid(value !== null && typeof value === "object");
  if (data(value, "type") === "restart.cancel") {
    const r = record(value, ["type", "scope", "machineId", "connectionId"]);
    requireValid(r.type === "restart.cancel");
    return {
      type: r.type,
      scope: scope(r.scope),
      machineId: uuid(r.machineId),
      connectionId: uuid(r.connectionId),
    };
  }
  const phase = member(data(value, "phase"), phases);
  const r = record(value, [...challengeKeys, ...extras[phase]]);
  requireValid(r.type === "restart.challenge" && r.phase === phase);
  const issuedAt = positive(r.issuedAt);
  const deadline = positive(r.deadline);
  requireValid(deadline > issuedAt && deadline - issuedAt <= 15000);
  const base = { type: "restart.challenge", ...identity(r), issuedAt, deadline } as const;
  if (phase !== "deliver" && phase !== "finish") {
    requireValid(deadline <= base.scope.expiresAt && base.scope.expiresAt - issuedAt <= 86400000);
  }
  if (phase === "prepare") return { ...base, phase, work: work(r.work) };
  const observedBootId = boot(r.observedBootId, base.bootId);
  if (phase === "observe") return { ...base, phase, observedBootId };
  if (phase === "confirm") return { ...base, phase, observedBootId, reviewId: uuid(r.reviewId) };
  return { ...base, phase, observedBootId, decisionId: uuid(r.decisionId), work: work(r.work) };
}

function evidence(r: Record<string, unknown>): LocalRestartEvidence {
  const id = identity(r);
  if (r.type === "restart.proof") {
    const phase = member(r.phase, ["prepare", "observe", "confirm"] as const);
    if (phase === "prepare") return { ...id, type: r.type, phase };
    const observedBootId = boot(r.observedBootId, id.bootId);
    if (phase === "observe") return { ...id, type: r.type, phase, observedBootId };
    return { ...id, type: r.type, phase, observedBootId, reviewId: uuid(r.reviewId) };
  }
  requireValid(r.type === "restart.receipt");
  const base = {
    ...id,
    type: "restart.receipt",
    observedBootId: boot(r.observedBootId, id.bootId),
    decisionId: uuid(r.decisionId),
    treeIds: ids(r.treeIds),
  } as const;
  if (r.phase === "deliver")
    return { ...base, phase: r.phase, status: member(r.status, ["progress", "complete"] as const) };
  requireValid(r.phase === "finish" && r.status === "finished");
  return { ...base, phase: r.phase, status: r.status };
}

export function response(
  value: unknown,
): LocalRestartEvidence | (LocalRestartEvidence & { proof: string }) {
  requireValid(value !== null && typeof value === "object");
  const phase = member(data(value, "phase"), phases);
  let fields: readonly string[] = extras[phase];
  if (phase === "prepare") fields = [];
  if (phase === "deliver" || phase === "finish")
    fields = ["observedBootId", "decisionId", "treeIds", "status"];
  const r = record(value, [...receiptKeys, "proof", ...fields]);
  requireValid(r.phase === phase);
  const reply = evidence(r);
  if (!Object.hasOwn(r, "proof")) return reply;
  requireValid(typeof r.proof === "string" && /^[a-f0-9]{128}$/.test(r.proof));
  return { ...reply, proof: r.proof };
}

export function machine(value: unknown): LocalRestartMachineFrame {
  requireValid(value !== null && typeof value === "object");
  if (data(value, "type") === "restart.refused") {
    const r = record(value, ["type", "attempt", "reason"]);
    requireValid(r.type === "restart.refused");
    return {
      type: r.type,
      attempt: uuid(r.attempt),
      reason: member(r.reason, ["unavailable", "expired", "mismatch", "busy"] as const),
    };
  }
  const reply = response(value);
  requireValid("proof" in reply);
  return reply;
}
