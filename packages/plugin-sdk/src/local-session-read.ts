import { parseTargetLaunch, type TargetLaunch } from "./conversation-target/local-agents.js";
import { controlId } from "./device-control-fields.js";
import { validateSandboxPathShape } from "./device-provider/paths.js";
import {
  type LocalCommandCatalogObservation,
  parseLocalCommandCatalogObservation,
} from "./local-command-catalog.js";
import { member, record, requireValid } from "./local-command-fields.js";
import { type LocalGoalObservation, parseLocalGoalObservation } from "./local-goal-values.js";

/** Transports must count framing and apply any smaller negotiated limit before decoding. */
export const LOCAL_SESSION_READ_MAX_FRAME_BYTES = 48 * 1024;

export interface LocalSessionReadLaunch {
  placementId: string;
  launchId: string;
  readConnectionId: string;
}

export interface LocalSessionReadReady extends LocalSessionReadLaunch {
  kind: "ready";
  digest: string;
}

export interface LocalSessionReadEcho extends LocalSessionReadLaunch {
  requestId: string;
  treeId: string;
  turnId: string | null;
}

const methods = ["readLocalCommands", "readLocalGoal"] as const;

export type LocalSessionReadRequest = LocalSessionReadEcho &
  TargetLaunch & {
    method: "readLocalCommands" | "readLocalGoal";
    digest: string;
    orgId: string;
    accountId: string;
    deviceId: string;
    conversationId: string;
    modeDigest: string;
    root: string;
    cwd: string;
    model: string | null;
    effort: string | null;
    expiresAt: number;
    remainingMs: number;
  } & ({ kind: "read" } | { kind: "check"; revision: string });

export type LocalSessionReadReply =
  | LocalSessionReadReady
  | (LocalSessionReadEcho & { kind: "result"; revision: string | null } & (
        | { method: "readLocalCommands"; observation: LocalCommandCatalogObservation }
        | { method: "readLocalGoal"; observation: LocalGoalObservation }
      ))
  | (LocalSessionReadEcho & {
      kind: "checked";
      method: "readLocalCommands" | "readLocalGoal";
      revision: string;
      current: boolean;
    });

const launchFields = ["placementId", "launchId", "readConnectionId"];
const echoFields = [...launchFields, "requestId", "treeId", "turnId", "method"];
const readyFields = [...launchFields, "kind", "digest"];
const requestFields = [
  ...echoFields,
  "kind",
  "digest",
  "orgId",
  "accountId",
  "deviceId",
  "conversationId",
  "agent",
  "mode",
  "modeDigest",
  "root",
  "cwd",
  "model",
  "effort",
  "expiresAt",
  "remainingMs",
  "revision",
];
const replyFields = ["kind", "digest", ...echoFields, "revision", "observation", "current"];

function uuid(value: unknown): string {
  requireValid(
    typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value),
  );
  return value;
}

function digest(value: unknown): string {
  requireValid(typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value));
  return value;
}

function launch(row: Record<string, unknown>): LocalSessionReadLaunch {
  return {
    placementId: uuid(row.placementId),
    launchId: uuid(row.launchId),
    readConnectionId: uuid(row.readConnectionId),
  };
}

function echo(row: Record<string, unknown>): LocalSessionReadEcho {
  return {
    ...launch(row),
    requestId: uuid(row.requestId),
    treeId: uuid(row.treeId),
    turnId: row.turnId === null ? null : uuid(row.turnId),
  };
}

function text(value: unknown, limit: number): string {
  requireValid(
    typeof value === "string" && value.length <= limit && Buffer.byteLength(value) <= limit,
  );
  requireValid(value.trim() && !/[\0\p{Cs}]/u.test(value));
  return value;
}

function path(value: unknown): string {
  const raw = text(value, 4096);
  const absolute = raw === "~" || raw.startsWith("~/") ? `/home${raw.slice(1)}` : raw;
  requireValid(validateSandboxPathShape(absolute).length === 0);
  return raw;
}

function positive(value: unknown): number {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

/** Kernel to machine, also supervisor to daemon after the ready exchange. */
export function parseLocalSessionReadRequest(value: unknown): LocalSessionReadRequest | undefined {
  try {
    const row = record(value, requestFields);
    const kind = member(row.kind, ["read", "check"] as const);
    requireValid((kind === "check") === (row.revision !== undefined));
    const method = member(row.method, methods);
    const target = parseTargetLaunch({ agent: row.agent, mode: row.mode });
    requireValid(method !== "readLocalGoal" || target.agent === "codex");
    requireValid(typeof row.modeDigest === "string" && /^[0-9a-f]{64}$/.test(row.modeDigest));
    const remainingMs = positive(row.remainingMs);
    requireValid(remainingMs <= 5000);
    const scope = {
      ...echo(row),
      ...target,
      method,
      digest: digest(row.digest),
      orgId: controlId(row.orgId, "orgId"),
      accountId: controlId(row.accountId, "accountId"),
      deviceId: controlId(row.deviceId, "deviceId"),
      conversationId: controlId(row.conversationId, "conversationId"),
      modeDigest: row.modeDigest,
      root: path(row.root),
      cwd: path(row.cwd),
      model: row.model === null ? null : text(row.model, 256),
      effort: row.effort === null ? null : text(row.effort, 256),
      expiresAt: positive(row.expiresAt),
      remainingMs,
    };
    return kind === "read" ? { kind, ...scope } : { kind, ...scope, revision: uuid(row.revision) };
  } catch {
    return undefined;
  }
}

function ready(row: Record<string, unknown>): LocalSessionReadReady {
  requireValid(row.kind === "ready" && Object.keys(row).length === readyFields.length);
  return { kind: row.kind, ...launch(row), digest: digest(row.digest) };
}

/** Only the initial supervisor handshake on fd 5 allows ready in the request direction. */
export function parseLocalSessionReadReady(value: unknown): LocalSessionReadReady | undefined {
  try {
    return ready(record(value, readyFields));
  } catch {
    return undefined;
  }
}

function revision(value: unknown, state: string): string | null {
  if (state === "unknown" || state === "unavailable") {
    requireValid(value === null);
    return null;
  }
  return uuid(value);
}

/** Machine to kernel. Match parsed results and checks to their pending request before use. */
export function parseLocalSessionReadReply(value: unknown): LocalSessionReadReply | undefined {
  try {
    const row = record(value, replyFields);
    if (row.kind === "ready") return ready(row);
    requireValid(row.digest === undefined);
    const header = echo(row);
    const method = member(row.method, methods);
    if (row.kind === "checked") {
      requireValid(row.observation === undefined && typeof row.current === "boolean");
      return {
        ...header,
        kind: row.kind,
        method,
        revision: uuid(row.revision),
        current: row.current,
      };
    }
    requireValid(row.kind === "result" && row.current === undefined);
    if (method === "readLocalGoal") {
      const observation = parseLocalGoalObservation(row.observation);
      requireValid(observation);
      return {
        ...header,
        kind: row.kind,
        method,
        revision: revision(row.revision, observation.state),
        observation,
      };
    }
    const observation = parseLocalCommandCatalogObservation(row.observation);
    requireValid(observation);
    if (observation.state === "reported" && observation.source === "codex") {
      requireValid(observation.controls.every((control) => control === "goal.read"));
    }
    return {
      ...header,
      kind: row.kind,
      method,
      revision: revision(row.revision, observation.state),
      observation,
    };
  } catch {
    return undefined;
  }
}

/** Correlate parsed bodies only. The caller verifies the live binding and checks current separately. */
export function matchesLocalSessionReadReply(
  request: LocalSessionReadRequest,
  reply: LocalSessionReadReply,
): boolean {
  if (reply.kind === "ready") return false;
  if (
    reply.requestId !== request.requestId ||
    reply.method !== request.method ||
    reply.launchId !== request.launchId ||
    reply.readConnectionId !== request.readConnectionId ||
    reply.placementId !== request.placementId ||
    reply.treeId !== request.treeId ||
    reply.turnId !== request.turnId
  )
    return false;
  if (request.kind === "check")
    return reply.kind === "checked" && reply.revision === request.revision;
  if (reply.kind !== "result") return false;
  if (reply.method === "readLocalGoal") return request.agent === "codex";
  if (reply.observation.state !== "reported") return true;
  const { agent } = request;
  const { source } = reply.observation;
  if (source === "claude" || source === "codex") return agent === source;
  return source === "acp" && ["agy", "copilot", "kimi", "qwen"].includes(agent);
}
