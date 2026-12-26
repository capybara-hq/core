import {
  DEVICE_SERVICE_FILES_MAX_BYTES,
  DEVICE_SERVICE_ID_RE,
  type DialInKernelFrame,
  parseHostServiceStop,
  parseServiceAdmission,
  parseServiceNetworkRoute,
  parseServiceNetworkSnapshot,
  parseServicePlacement,
  SERVICE_NETWORK_MAX_LEASE_MS,
  type ServiceNetworkSnapshot,
} from "@capybara-hq/plugin-sdk";
import { parseDeviceFrame, parseDeviceServiceRules } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import {
  HOST_SERVICE_START_MACHINE_MS,
  SERVICE_REQUEST_MAX_MS,
  SERVICE_REQUEST_OVERHEAD_MS,
  SERVICE_START_MACHINE_MS,
} from "../sandbox/service-request-budget.js";
import { SERVICE_SPEC_MAX_FILES, serviceSpecIssue } from "../sandbox/service-spec.js";

/**
 * The dial-in envelope as it crosses Redis between the relay (any replica) and the gateway replica
 * holding the machine's socket. The relay queues kernel frames with kernel-internal fields next to
 * them (the connection a request is fenced to, the machine a `stop` is for); the holder strips
 * them before a frame goes out ({@link wireFrameOf}). The holder stores each machine `res` with
 * the connection it arrived on (and, only for its own refusal, {@link GATEWAY_NOT_SENT}); the relay
 * strips those again before the provider sees the body ({@link readStoredResult}). Only the defined execution controls carry timing metadata.
 */

/** The connection a request is fenced to: the id the gateway sent in `ready` and its capacity. */
export interface DialInConnectionFence {
  connectionId: string;
  maxFrameBytes: number;
}

/** A request on the device's list: the wire frame plus the connection it may go out on. */
export interface QueuedRequest extends DialInConnectionFence {
  queuedAt: number;
  type: "req";
  id: string;
  deadlineMs: number;
  body: unknown;
}

/** A cancel on the list; unfenced (it must reach the machine after a reconnect too). */
export interface QueuedCancel {
  type: "cancel";
  id: string;
}

/** A stop on the list; with `machineId`, only that machine's connection gets it. */
export interface QueuedStop {
  type: "stop";
  reason: "drain" | "stop";
  machineId?: string;
}

export type QueuedFrame = QueuedRequest | QueuedCancel | QueuedStop;

/**
 * The marker of a result the gateway stored itself for a request it never sent (the request was
 * fenced to another connection, or did not fit): never a machine's field, since the strict
 * envelope parse refuses unknown keys.
 */
export const GATEWAY_NOT_SENT = "notSent" as const;

/** A result as the holder stores and publishes it. */
export interface StoredResult extends DialInConnectionFence {
  type: "res";
  id: string;
  /** The machine's body; absent only on the gateway's own refusal. */
  body?: unknown;
  /** The gateway's refusal of a request it never sent: why, for the caller's error. */
  [GATEWAY_NOT_SENT]?: string;
}

/** Why the holder did not send a queued frame. */
export type WireDecision =
  | { send: DialInKernelFrame; text: string; queuedAt?: number }
  /** A request fenced to another connection: refused as not sent. */
  | { refuse: string; id: string }
  /** Nothing to send (a stop for another machine, or a malformed item): with the reason to log. */
  | { drop: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Snapshot the exact target before waiting for a connection. Reparse at final dispatch. */
export function hostStopOf(body: unknown) {
  if (!isRecord(body) || body.op !== "service.stopHost") return;
  const { op: _, ...fields } = body;
  return parseHostServiceStop(fields);
}

/**
 * What the holder sends for one queued item (`raw`, as popped from the list) on its connection:
 * the kernel frame without the kernel-internal fields, or why it does not send it. A request goes
 * out only on the connection it is fenced to; a cancel always; a stop only to the machine it names
 * (when it names one).
 */
export function wireFrameOf(
  raw: string,
  conn: DialInConnectionFence & { machineId: string },
): WireDecision {
  let item: unknown;
  try {
    item = JSON.parse(raw);
  } catch {
    return { drop: "a queued item is not JSON" };
  }
  if (!isRecord(item)) return { drop: "a queued item is not an object" };
  if (item.type === "req") {
    const { id, deadlineMs, body } = item;
    if (typeof id !== "string" || typeof deadlineMs !== "number" || !(deadlineMs > 0))
      return { drop: "a queued request is malformed" };
    if (item.connectionId !== conn.connectionId || item.maxFrameBytes !== conn.maxFrameBytes)
      return {
        refuse: "The machine's connection changed before the request was sent; retry it",
        id,
      };
    try {
      const stop = hostStopOf(body);
      if (stop && stop.machineId !== conn.machineId)
        return { refuse: "Host stop belongs to another enrollment", id };
    } catch {
      return { refuse: "Invalid host stop target", id };
    }
    const send: DialInKernelFrame = { type: "req", id, deadlineMs, body };
    return {
      send,
      text: JSON.stringify(send),
      ...(typeof item.queuedAt === "number" && { queuedAt: item.queuedAt }),
    };
  }
  if (item.type === "cancel") {
    if (typeof item.id !== "string") return { drop: "a queued cancel is malformed" };
    const send: DialInKernelFrame = { type: "cancel", id: item.id };
    return { send, text: JSON.stringify(send) };
  }
  if (item.type === "stop") {
    if (item.reason !== "drain" && item.reason !== "stop")
      return { drop: "a queued stop is malformed" };
    // fenced to the machine it was queued for: a newer machine of the device never gets it
    if (item.machineId !== undefined && item.machineId !== conn.machineId)
      return { drop: "a stop queued for another machine of the device" };
    const send: DialInKernelFrame = { type: "stop", reason: item.reason };
    return { send, text: JSON.stringify(send) };
  }
  return { drop: "a queued item has an unknown type" };
}

/**
 * The result the holder stores for a machine's `res` (`body` given) or for its own refusal of a
 * request it never sent (`notSent` given, no body), tagged with the connection it belongs to.
 */
export function storedResult(
  res: { id: string; body?: unknown },
  conn: DialInConnectionFence,
  notSent?: string,
): StoredResult {
  return {
    type: "res",
    id: res.id,
    ...(notSent === undefined ? { body: res.body } : { [GATEWAY_NOT_SENT]: notSent }),
    connectionId: conn.connectionId,
    maxFrameBytes: conn.maxFrameBytes,
  };
}

/** A stored result as the relay reads it: the body for the provider and the kernel's tags apart. */
export interface ReadResult {
  id: string;
  body: unknown;
  /** The connection the result arrived on. */
  connection: DialInConnectionFence;
  /** The gateway's refusal (the request never reached the machine), with its reason. */
  notSent?: string;
}

/**
 * Reads a stored result (as stored, or as published on the bus): the machine's body with every
 * kernel-internal field stripped, the connection it arrived on, and the gateway's not-sent refusal.
 * Throws on anything else (no connection tag, a body missing without a refusal).
 */
export function readStoredResult(stored: unknown): ReadResult {
  const r = typeof stored === "string" ? (JSON.parse(stored) as unknown) : stored;
  if (!isRecord(r) || r.type !== "res" || typeof r.id !== "string")
    throw new Error("the gateway stored a malformed result");
  const { connectionId, maxFrameBytes } = r;
  if (
    typeof connectionId !== "string" ||
    connectionId === "" ||
    typeof maxFrameBytes !== "number" ||
    !Number.isSafeInteger(maxFrameBytes) ||
    maxFrameBytes < 1024
  )
    throw new Error("the gateway stored a result without its connection");
  const connection = { connectionId, maxFrameBytes };
  const notSent = r[GATEWAY_NOT_SENT];
  if (typeof notSent === "string") return { id: r.id, body: undefined, connection, notSent };
  if (!("body" in r) || r.body === undefined)
    throw new Error("the gateway stored a result without a body");
  return { id: r.id, body: r.body, connection };
}

export const TRANSPORT_BOUND_MS = 5000;
/** Both endpoints use the same Redis primary. Charge the full sampling interval
 * on either side, including local scheduling and authority checks. Wall clocks
 * only detect a local suspension or discontinuity, never define the budget. */
export async function transitClock(read: () => Promise<number[]>) {
  const start = performance.now();
  const wall = Date.now();
  const [seconds, micros] = await read();
  if (!Number.isSafeInteger(Number(micros)) || Number(micros) < 0 || Number(micros) >= 1000000)
    throw new Error("Invalid relay clock");
  const sample = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  return (edge: "start" | "end") => {
    const elapsed = performance.now() - start;
    const delta = Date.now() - wall;
    if (
      !Number.isSafeInteger(sample) ||
      sample <= 0 ||
      elapsed < 0 ||
      delta < 0 ||
      Math.abs(elapsed - delta) > 100 ||
      Math.max(elapsed, delta) > TRANSPORT_BOUND_MS
    )
      throw new Error("Uncertain relay clock");
    const margin = Math.ceil(Math.max(elapsed, delta)) + 1;
    return edge === "start" ? sample - margin : sample + margin;
  };
}
export type RequestFrame = Extract<DialInKernelFrame, { type: "req" }>;

/** Only inspect protocol controls, never an application payload nested under body. */
export function timedBody(body: unknown): boolean {
  return isRecord(body) && body.op === "service.network";
}

/** Additional deny filters only. The relay has already bound the request to its socket. */
export type DispatchTarget = {
  tag?: string;
  tree?: string;
  service?: string;
  network?: ServiceNetworkSnapshot;
};

export function dispatchTarget(body: unknown): DispatchTarget {
  if (!isRecord(body)) return {};
  if (body.op === "service.network") {
    const { op, ...snapshot } = body;
    const network = parseServiceNetworkSnapshot(snapshot);
    return { network, service: network.service };
  }
  if (
    (body.op === "exec" || body.op === "backgroundStart") &&
    isRecord(body.args) &&
    typeof body.args.tag === "string"
  )
    return { tag: body.args.tag };
  if (
    body.op === "service.request" &&
    isRecord(body.admission) &&
    typeof body.admission.treeId === "string" &&
    typeof body.name === "string"
  )
    return { tree: body.admission.treeId, service: body.name };
  if (body.op === "service.ensure" && isRecord(body.spec) && typeof body.spec.name === "string")
    return { service: body.spec.name };
  if (typeof body.name === "string") return { service: body.name };
  if (typeof body.service === "string") return { service: body.service };
  return {};
}

export function cleanupBody(body: unknown): boolean {
  return (
    isRecord(body) &&
    (body.op === "lowerCeiling" ||
      body.op === "service.status" ||
      body.op === "service.event.ack" ||
      body.op === "backgroundStatus" ||
      body.op === "kill" ||
      body.op === "stopTree" ||
      body.op === "service.stopHost" ||
      body.op === "service.stop")
  );
}

/** Called once at final send, after the connection's one-use timing challenge. */
export function timedFrame(req: RequestFrame, queuedAt: number, now: number): RequestFrame {
  const { body } = req;
  if (
    !isRecord(body) ||
    !Number.isSafeInteger(queuedAt) ||
    queuedAt <= 0 ||
    !Number.isSafeInteger(now) ||
    now < queuedAt ||
    now - queuedAt >= req.deadlineMs
  )
    throw new Error("No reliable request budget");
  const transportBoundMs = TRANSPORT_BOUND_MS;
  if (body.op === "service.network") {
    const expiry = body.expiresAt;
    if (
      typeof expiry !== "number" ||
      !Number.isSafeInteger(expiry) ||
      expiry - now <= transportBoundMs ||
      expiry - now > SERVICE_NETWORK_MAX_LEASE_MS
    )
      throw new Error("Invalid service network lease");
    return { ...req, transportBoundMs };
  }
  throw new Error("Only service network leases require timing");
}

const uuid = z.uuid();
const positive = z.int().positive();
const pair = z.tuple([z.int().nonnegative().nullable(), z.int().nonnegative()]);
const isolatedPin = z.strictObject({
  role: z.literal("gateway"),
  orgId: uuid,
  accountId: uuid,
  deviceId: uuid,
  machineId: uuid,
  instanceId: uuid,
  createdAt: z.string().regex(/^\d{1,12}\.\d{6}$/),
  epoch: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  connectionId: uuid,
  programRunId: uuid,
  maxFrameBytes: positive,
  targetDigest: z.string().regex(/^[a-f0-9]{64}$/),
  leaseGeneration: z.string().regex(/^[a-f0-9]{64}$/),
  dispatchGeneration: z
    .string()
    .max(64)
    .refine((s) => {
      try {
        return JSON.stringify(pair.parse(JSON.parse(s))) === s;
      } catch {
        return false;
      }
    }),
});
export type IsolatedPin = z.infer<typeof isolatedPin>;
/** The default isolated request cap (one unary request). */
export const ISOLATED_UNARY_DEADLINE_MS = 60_000;
/** Host readiness and the default answer margin already consume a full unary window.
 * Allow up to 30 s more for admission and staging, only for the final host launch. */
export const HOST_LAUNCH_DEADLINE_MS = ISOLATED_UNARY_DEADLINE_MS + HOST_SERVICE_START_MACHINE_MS;
/** The longest isolated exec: the isolated RPC's hard maximum for a leased call. */
export const ISOLATED_EXEC_DEADLINE_MS = 24 * 60 * 60 * 1000;
const isolatedItem = z.strictObject({
  type: z.literal("isolated.req.v1"),
  id: uuid,
  queuedAt: positive,
  expiresAt: positive,
  pin: isolatedPin,
  request: z
    .strictObject({ deadlineMs: positive.max(ISOLATED_EXEC_DEADLINE_MS), body: z.unknown() })
    // Only host-built execs, host starts and service requests may outlast a unary request.
    .refine(
      (r) =>
        r.deadlineMs <= ISOLATED_UNARY_DEADLINE_MS ||
        (isRecord(r.body) &&
          (r.body.op === "exec" ||
            (r.body.op === "service.ensure" &&
              r.body.host === true &&
              r.body.ifRunning === undefined &&
              r.deadlineMs <= HOST_LAUNCH_DEADLINE_MS) ||
            (r.body.op === "service.request" &&
              typeof r.body.timeoutMs === "number" &&
              r.deadlineMs <= r.body.timeoutMs + SERVICE_REQUEST_OVERHEAD_MS))),
    ),
});
export type IsolatedItem = z.infer<typeof isolatedItem>;

export function isolatedKeys(deviceId: string, connectionId: string) {
  const root = `dial:isolated:v1:${uuid.parse(deviceId)}:${uuid.parse(connectionId)}`;
  return {
    list: `${root}:queue`,
    pending: `${root}:pending`,
    state: (id: string) => `${root}:state:${uuid.parse(id)}`,
    result: (id: string) => `${root}:result:${uuid.parse(id)}`,
  };
}

/** The ordinary machine requests a host-built isolated device call may carry (5.1b T13).
 * Streams and connection controls stay on their own paths; service.network keeps its own
 * capture, which binds the kernel's snapshot and its transport timing. */
export const ISOLATED_WORK_OPS = [
  "create",
  "resume",
  "suspend",
  "destroy",
  "exec",
  "backgroundStart",
  "backgroundStatus",
  "backgroundTail",
  "kill",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  "stopTree",
] as const;
export type IsolatedWorkOp = (typeof ISOLATED_WORK_OPS)[number];

/** The flat service bodies (`{ op, name, … }`) a host-built isolated call may carry (5.1b T14). */
export const ISOLATED_SERVICE_OPS = [
  "service.ensure",
  "service.upload",
  "service.status",
  "service.stop",
  "service.stopHost",
  "service.request",
] as const;
export type IsolatedServiceOp = (typeof ISOLATED_SERVICE_OPS)[number];

const serviceName = z.string().regex(DEVICE_SERVICE_ID_RE);
const plain = z.string().refine((v) => !v.includes("\0"));
const base64 = z.string().refine((v) => Buffer.from(v, "base64").toString("base64") === v);
const serviceRules = z.unknown().refine((v) => {
  parseDeviceServiceRules(v);
  return true;
});
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const fileBytes = z.int().min(0).max(DEVICE_SERVICE_FILES_MAX_BYTES);
const uploadRef = z
  .strictObject({
    id: z.uuid(),
    files: z
      .array(z.tuple([plain, fileBytes]))
      .min(1)
      .max(SERVICE_SPEC_MAX_FILES),
  })
  .refine(({ files }) => {
    let total = 0;
    let previous = "";
    for (const [path, size] of files) {
      if (path <= previous) return false;
      previous = path;
      total += size;
    }
    return total > 0 && total <= DEVICE_SERVICE_FILES_MAX_BYTES;
  });
const serviceBodies = {
  "service.upload": z
    .strictObject({
      op: z.literal("service.upload"),
      id: z.uuid(),
      name: serviceName,
      filesDigest: digest,
      total: z.int().positive().max(DEVICE_SERVICE_FILES_MAX_BYTES),
      offset: fileBytes,
      data: base64,
    })
    .refine(({ offset, data, total }) => {
      const length = Buffer.byteLength(data, "base64");
      return length > 0 && length <= 2 * 1024 * 1024 && offset + length <= total;
    }),
  "service.status": z.strictObject({ op: z.literal("service.status"), name: serviceName }),
  "service.stop": z.strictObject({ op: z.literal("service.stop"), name: serviceName }),
  "service.stopHost": z
    .strictObject({
      op: z.literal("service.stopHost"),
      service: z.string(),
      placementId: z.string(),
      machineId: z.string(),
    })
    .refine(({ op: _, ...stop }) => !!parseHostServiceStop(stop)),
  "service.request": z
    .strictObject({
      op: z.literal("service.request"),
      name: serviceName,
      body: base64,
      timeoutMs: z.int().positive().max(SERVICE_REQUEST_MAX_MS),
      admission: z.unknown().optional(),
      route: z.unknown().optional(),
    })
    .refine((v) => {
      if (v.admission !== undefined) {
        if (v.route !== undefined || parseServiceAdmission(v.admission).service !== v.name)
          return false;
      } else if (v.route !== undefined) parseServiceNetworkRoute(v.route);
      return true;
    }),
  "service.ensure": z.union([
    z.strictObject({
      op: z.literal("service.ensure"),
      rules: serviceRules,
      spec: z.strictObject({ name: serviceName }),
      ifRunning: z.literal(true),
    }),
    z
      .strictObject({
        op: z.literal("service.ensure"),
        rules: serviceRules,
        spec: z.strictObject({
          name: serviceName,
          entry: plain,
          args: z.array(plain).max(256),
          files: z.record(z.string(), base64).optional(),
          env: z.record(z.string(), plain).optional(),
        }),
        filesDigest: digest,
        host: z.literal(true).optional(),
        placement: z.unknown().optional(),
        upload: uploadRef.optional(),
      })
      .refine((v) => {
        parseServicePlacement(v.placement, v.host ? { host: true } : {});
        // The kernel's own spec rules: file keys relative plain paths, env names valid and not
        // reserved, both counts capped (the values are bounded by the frame cap).
        const { name, entry, args, files, env } = v.spec;
        if (v.upload && files !== undefined) return false;
        const issue = serviceSpecIssue({
          name,
          entry,
          args,
          // A body without files reuses the stored ones (the digest names them): only the entry
          // path is checked then.
          files: v.upload ? Object.fromEntries(v.upload.files) : (files ?? { [entry]: "" }),
          ...(env && { env }),
        });
        return issue === null && !(v.host && v.spec.env);
      }),
  ]),
} satisfies Record<IsolatedServiceOp, z.ZodType>;

/** Strict parse of a host-built work body: an SDK frame op or a flat service body from the
 * closed lists. The result is the wire form: absent optional fields drop out, as they do on
 * the socket, and a service body is never normalized. Throws on anything else. */
export function isolatedWorkBody(body: unknown) {
  if (isRecord(body) && (ISOLATED_SERVICE_OPS as readonly string[]).includes(String(body.op))) {
    const copy: unknown = JSON.parse(JSON.stringify(body));
    const schema: z.ZodType = serviceBodies[body.op as IsolatedServiceOp];
    const checked = schema.safeParse(copy);
    if (!checked.success || JSON.stringify(checked.data) !== JSON.stringify(copy)) malformed();
    return copy as { op: IsolatedServiceOp } & Record<string, unknown>;
  }
  const parsed = parseDeviceFrame(body, "req");
  if (!(ISOLATED_WORK_OPS as readonly string[]).includes(parsed.op)) malformed();
  return JSON.parse(JSON.stringify(parsed)) as Extract<typeof parsed, { op: IsolatedWorkOp }>;
}

/** A queued launch still needs its readiness window and the relay answer margin. */
export function stagedLaunchFits(item: IsolatedItem, now: number, answerMarginMs: number) {
  const { body } = item.request;
  if (!isRecord(body) || body.op !== "service.ensure" || body.upload === undefined) return true;
  const readiness = body.host === true ? HOST_SERVICE_START_MACHINE_MS : SERVICE_START_MACHINE_MS;
  return now >= item.queuedAt && item.expiresAt - now >= readiness + answerMarginMs;
}

export function isolatedFrame({ id, request, queuedAt, expiresAt }: IsolatedItem, sendAt?: number) {
  const { body } = request;
  let { deadlineMs } = request;
  // The launch shares its original capture with the staging interval. Only the
  // socket projection subtracts that interval from the authenticated duration.
  if (
    sendAt !== undefined &&
    isRecord(body) &&
    body.op === "service.ensure" &&
    body.upload !== undefined
  ) {
    if (!Number.isSafeInteger(sendAt) || sendAt < queuedAt || sendAt >= expiresAt) malformed();
    deadlineMs = expiresAt - sendAt;
  }
  return { type: "req" as const, id, deadlineMs, body };
}

function malformed(): never {
  throw new Error("Invalid isolated request");
}

function canonical(value: unknown) {
  const item = isolatedItem.parse(value);
  const { request, pin } = item;
  if (item.queuedAt + request.deadlineMs !== item.expiresAt || !isRecord(request.body)) malformed();
  const { op, ...fields } = request.body;
  if (op === "lowerCeiling") {
    const parsed = parseDeviceFrame(request.body, "req");
    if (parsed.op !== "lowerCeiling" || parsed.args.epoch !== pin.epoch) malformed();
    request.body = parsed;
  } else if (op === "service.network") {
    request.body = { op, ...parseServiceNetworkSnapshot(fields) };
  } else request.body = isolatedWorkBody(request.body);
  const raw = JSON.stringify(item);
  const size = Buffer.byteLength(JSON.stringify(isolatedFrame(item)));
  if (size > pin.maxFrameBytes || Buffer.byteLength(raw) > size + 4096) malformed();
  return { item, raw };
}

export function encodeIsolated(value: unknown) {
  try {
    return canonical(value);
  } catch {
    return malformed();
  }
}

/**
 * Reads an isolated item back from its canonical bytes. `authentic` checks the item's admission
 * MAC (`admission-mac.ts`) in the reader's own context; the bytes alone prove nothing.
 */
export function decodeIsolated(
  raw: string,
  list: string,
  cap: number,
  now: number,
  authentic: (item: IsolatedItem) => boolean,
) {
  try {
    if (Buffer.byteLength(raw) > cap + 4096 || !Number.isSafeInteger(now)) malformed();
    const checked = canonical(JSON.parse(raw));
    const { pin, expiresAt } = checked.item;
    if (
      raw !== checked.raw ||
      cap !== pin.maxFrameBytes ||
      expiresAt <= now ||
      isolatedKeys(pin.deviceId, pin.connectionId).list !== list ||
      !authentic(checked.item)
    )
      malformed();
    return checked.item;
  } catch {
    return malformed();
  }
}
export function dispatchPair(authority: number | null, consent: number | null) {
  return JSON.stringify([authority, consent]);
}

type SocketIdentity = Pick<
  IsolatedPin,
  | "orgId"
  | "accountId"
  | "deviceId"
  | "machineId"
  | "epoch"
  | "programRunId"
  | "connectionId"
  | "maxFrameBytes"
  | "leaseGeneration"
>;
// The final socket-local comparison is synchronous, including after a network probe.
export function sameSocket(a: SocketIdentity, b: SocketIdentity) {
  return (
    a.orgId === b.orgId &&
    a.accountId === b.accountId &&
    a.deviceId === b.deviceId &&
    a.machineId === b.machineId &&
    a.epoch === b.epoch &&
    a.programRunId === b.programRunId &&
    a.connectionId === b.connectionId &&
    a.maxFrameBytes === b.maxFrameBytes &&
    a.leaseGeneration === b.leaseGeneration
  );
}
