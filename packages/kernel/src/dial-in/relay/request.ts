import { randomUUID } from "node:crypto";
import {
  DeviceOfflineError,
  DialInAnswerTimeoutError,
  parseHostServiceStop,
} from "@capybara-hq/plugin-sdk";
import { parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { ApiError } from "../../errors.js";
import {
  DeviceProgramRestartedError,
  DeviceRequestNotSentError,
  OfflineBeforeEnqueue,
} from "../../sandbox/request-not-sent.js";
import { type DialInConnectionFence, hostStopOf, type QueuedRequest } from "../envelope.js";
import { deviceResKey, deviceResTopic } from "../keys.js";
import type { DeviceConnectionInfo } from "../targets.js";
import {
  ABORTED,
  ANSWER_OVERDUE,
  DialInConnectionChangedError,
  DialInFrameTooLargeError,
  type DialInRequestOptions,
  errMsg,
  GRACE_EXPIRED,
  goneError,
  HOLDER_POLL_MS,
  LIST_TTL_MARGIN_MS,
  type Outcome,
  parseRes,
  type RelayHost,
} from "./protocol.js";

type HostStop = NonNullable<ReturnType<typeof hostStopOf>>;

interface PreparedRequest {
  readonly signal: AbortSignal;
  readonly stop: HostStop | undefined;
  readonly answer: boolean;
  readonly connection: DialInConnectionFence;
  readonly sentToRun: string | undefined;
  readonly fenced: boolean;
  readonly id: string;
  readonly deadlineMs: number;
  readonly graceMs: number;
  readonly listTtlMs: number;
  readonly reqJson: string;
}

function connectionFenceMismatch(
  opts: DialInRequestOptions,
  connection: DialInConnectionFence,
): boolean {
  if (
    opts.expectedConnectionId !== undefined &&
    opts.expectedConnectionId !== connection.connectionId
  )
    return true;
  if (!opts.connection) return false;
  return (
    connection.connectionId !== opts.connection.connectionId ||
    connection.maxFrameBytes !== opts.connection.maxFrameBytes
  );
}

async function readConnectionOrOffline(
  host: RelayHost,
  deviceId: string,
): Promise<DeviceConnectionInfo> {
  try {
    // liveness first: a deleted device or a revoked machine keeps its typed error (R27)
    return await host.connection(deviceId);
  } catch (e) {
    if (e instanceof ApiError && e.code === "device.offline")
      throw new OfflineBeforeEnqueue(deviceId, { cause: e });
    throw e;
  }
}

async function prepareRelayRequest(
  host: RelayHost,
  deviceId: string,
  rawBody: unknown,
  opts: DialInRequestOptions,
): Promise<PreparedRequest> {
  const signal = opts.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  let body = rawBody;
  const stop = hostStopOf(body);
  if (stop) {
    if (!opts.expectedConnectionId)
      throw new DeviceRequestNotSentError("Host stop requires a pinned connection");
    body = { op: "service.stopHost", ...stop };
  }
  const queuedAt = await host.transitStart(body);
  const current = await readConnectionOrOffline(host, deviceId);
  const connection: DialInConnectionFence = {
    connectionId: current.connectionId,
    maxFrameBytes: current.maxFrameBytes,
  };
  if (connectionFenceMismatch(opts, connection))
    // nothing was queued: the request was definitely not sent
    throw new DeviceRequestNotSentError(
      "The machine's connection changed before the request was sent; retry it",
    );
  // the program run the request goes to: the drain sends it only on this connection (a newer
  // one refuses it as not sent), so a later connection of another run proves its result lost
  const sentToRun = current.programRunId;
  const fenced = opts.fenced === true || opts.expectedConnectionId !== undefined;
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)
    throw new RangeError(`timeoutMs must be a positive number, got ${opts.timeoutMs}`);
  if (body === undefined) throw new TypeError("a dial-in request needs a body");

  const id = randomUUID();
  const deadlineMs = Math.max(1, Math.ceil(opts.timeoutMs));
  const graceMs = host.graceMs();
  const listTtlMs = graceMs + deadlineMs + LIST_TTL_MARGIN_MS;
  const wire = JSON.stringify({ type: "req", id, deadlineMs, body });
  if (Buffer.byteLength(wire) > connection.maxFrameBytes)
    throw new DialInFrameTooLargeError(connection.maxFrameBytes);
  const queued: QueuedRequest = { type: "req", id, deadlineMs, body, queuedAt, ...connection };
  const reqJson = JSON.stringify(queued);
  signal.throwIfAborted();
  const request = body as { op?: unknown; admission?: { action?: { kind?: unknown } } };
  return {
    signal,
    stop,
    answer: request?.op === "service.request" && request.admission?.action?.kind === "answer",
    connection,
    sentToRun,
    fenced,
    id,
    deadlineMs,
    graceMs,
    listTtlMs,
    reqJson,
  };
}

async function checkLiveConnectionChange(
  host: RelayHost,
  deviceId: string,
  prepared: PreparedRequest,
  onStored: (raw: unknown) => void,
  settle: (r: Outcome) => void,
): Promise<boolean> {
  if (prepared.fenced) {
    // a fenced request never waits across a reconnect: its answer was sized for this socket
    const now = await host.targets.current(deviceId);
    if (
      now &&
      (now.connectionId !== prepared.connection.connectionId ||
        now.maxFrameBytes !== prepared.connection.maxFrameBytes)
    ) {
      settle({ error: new DialInConnectionChangedError() });
      return true;
    }
    return false;
  }
  if (prepared.sentToRun === undefined) return false;
  // results a program keeps for a reconnect live in its memory: once the machine is
  // connected as another run, this request's result can never arrive (unless it was
  // stored before the old run went away, which the last look below still finds)
  const now = await host.targets.current(deviceId).catch(() => null);
  if (now?.programRunId !== undefined && now.programRunId !== prepared.sentToRun) {
    host.redis.get(deviceResKey(prepared.id)).then(
      (raw) =>
        raw !== null
          ? onStored(raw)
          : settle({ error: new DeviceProgramRestartedError("the request") }),
      () => settle({ error: new DeviceProgramRestartedError("the request") }),
    );
    return true;
  }
  return false;
}

function validateHostStopResponse(response: unknown, stop: HostStop): unknown {
  if (
    typeof response === "object" &&
    response !== null &&
    "ok" in response &&
    response.ok === false
  )
    return response;
  const ack = parseDeviceFrame(response, "res");
  if (!ack.ok) throw new Error("Missing host stop receipt");
  parseHostServiceStop(ack.result, stop);
  return response;
}

function isAnswerRefusal(body: unknown) {
  if (!body || typeof body !== "object" || !("ok" in body) || body.ok !== false) return false;
  try {
    const reply = parseDeviceFrame(body, "res");
    return !reply.ok && reply.error.kind === "denied";
  } catch {
    // The provider validates other replies, including answer_not_sent.
    return false;
  }
}

async function finishRequestOutcome(
  host: RelayHost,
  deviceId: string,
  prepared: PreparedRequest,
  r: Outcome,
  startedAt: number,
): Promise<unknown> {
  const { id, stop, reqJson, listTtlMs, signal, deadlineMs } = prepared;
  if ("res" in r) {
    // the result's connection tag was checked in parseRes: a later reconnect changes nothing
    await host.quietly("delete the result", deviceId, () => host.redis.del(deviceResKey(id)));
    // The gateway marker means the request never reached the machine.
    if (r.res.notSent !== undefined) throw new DeviceRequestNotSentError(r.res.notSent);
    if (stop) return validateHostStopResponse(r.res.body, stop);
    // The machine can replay results after reconnect. Only the original
    // connection can certify that this admission was refused before dispatch.
    if (
      prepared.answer &&
      r.res.connection.connectionId === prepared.connection.connectionId &&
      r.res.connection.maxFrameBytes === prepared.connection.maxFrameBytes &&
      isAnswerRefusal(r.res.body)
    )
      throw new DeviceRequestNotSentError("The machine refused the answer before dispatch");
    return r.res.body;
  }
  if (r.error instanceof Error) {
    // a bad answer: drop it, give the request up, report the error
    await host.quietly("delete the result", deviceId, () => host.redis.del(deviceResKey(id)));
  }
  const left = await host.giveUp(deviceId, id, reqJson, listTtlMs);
  if (r.error === ABORTED) {
    host.log.info("device relay wait aborted", { deviceId, waitedMs: Date.now() - startedAt });
    throw signal.reason;
  }
  if (r.error === GRACE_EXPIRED) {
    host.log.warn("device relay gave up: the machine stayed disconnected past the grace", {
      deviceId,
      waitedMs: Date.now() - startedAt,
    });
    throw new DeviceOfflineError(deviceId);
  }
  if (r.error === ANSWER_OVERDUE && left === "removed") {
    // still on the list when given up: the machine never took it, nothing ran
    host.log.warn("device relay gave up: the connected machine never took the request", {
      deviceId,
      deadlineMs,
      waitedMs: Date.now() - startedAt,
    });
    throw new DeviceRequestNotSentError(
      "The connected machine did not take the request within its deadline; nothing ran, retry it",
    );
  }
  if (r.error === ANSWER_OVERDUE) {
    host.log.warn("device relay gave up: the connected machine did not answer in time", {
      deviceId,
      deadlineMs,
      waitedMs: Date.now() - startedAt,
    });
    throw new DialInAnswerTimeoutError(deadlineMs);
  }
  throw r.error;
}

/**
 * Sends `rawBody` to the device's machine as the body of a `req` and waits for its `res` over
 * Redis pubsub + holder lease polling.
 */
export async function executeRelayRequest(
  host: RelayHost,
  deviceId: string,
  rawBody: unknown,
  opts: DialInRequestOptions,
): Promise<unknown> {
  const prepared = await prepareRelayRequest(host, deviceId, rawBody, opts);
  const { signal, connection, fenced, id, deadlineMs, graceMs, listTtlMs, reqJson } = prepared;

  let settle!: (r: Outcome) => void;
  const outcome = new Promise<Outcome>((resolve) => {
    let done = false;
    settle = (r) => {
      if (done) return;
      done = true;
      resolve(r);
    };
  });
  const onStored = (raw: unknown) => {
    if (raw !== null && raw !== undefined) settle(parseRes(raw, id, connection, fenced));
  };
  const onAbort = () => settle({ error: ABORTED });

  const unsubscribe = await host.bus.subscribe(deviceResTopic(id), (payload) => {
    onStored(payload);
  });
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  try {
    signal.addEventListener("abort", onAbort, { once: true });
    // aborted while subscribing: nothing was sent yet
    signal.throwIfAborted();
    await host.push(deviceId, reqJson, listTtlMs);
    host.nudge(deviceId, id);
    onStored(await host.redis.get(deviceResKey(id)));

    // wait until the result, the abort, or `giveUpAt`. While the machine stays connected that is
    // the deadline plus a short answer margin (the machine answers an elapsed deadline itself);
    // the reconnect grace applies only while no replica holds the machine: its loss caps the
    // wait at one grace from then (never extending the old deadline-plus-grace bound), and a
    // reconnect restores the connected bound, at least a margin after the reconnect (a result
    // produced while it was away is delivered then). Checked every poll.
    const startedAt = Date.now();
    const marginMs = host.marginMs();
    const connectedGiveUpAt = startedAt + deadlineMs + marginMs;
    const latestGiveUpAt = startedAt + deadlineMs + graceMs;
    let giveUpAt = connectedGiveUpAt;
    let lostAt: number | null = null;
    const tick = async () => {
      if (stopped) return;
      try {
        // a stalled Redis must not hold the give-up back: no answer in time means "unknown"
        const live = await host.leaseCheck(deviceId);
        if (
          live === true &&
          (await checkLiveConnectionChange(host, deviceId, prepared, onStored, settle))
        )
          return;
        if (live === true && lostAt !== null) {
          lostAt = null;
          giveUpAt = Math.max(connectedGiveUpAt, Date.now() + marginMs);
        } else if (live === false && lostAt === null) {
          lostAt = Date.now();
          giveUpAt = Math.min(latestGiveUpAt, lostAt + graceMs);
        }
        if (live === false) {
          // a revoked machine or a deleted device never comes back: fail at once
          const gone = goneError(await host.targetState(deviceId));
          if (gone) {
            settle({ error: gone });
            return;
          }
        }
      } catch (e) {
        host.log.warn("device relay lease check failed", { deviceId, error: errMsg(e) });
      }
      if (stopped) return;
      if (Date.now() >= giveUpAt) {
        // a last look at the key: the publish may have been lost while the subscriber reconnected
        const why = lostAt === null ? ANSWER_OVERDUE : GRACE_EXPIRED;
        host.redis.get(deviceResKey(id)).then(
          (raw) => (raw !== null ? onStored(raw) : settle({ error: why })),
          () => settle({ error: why }),
        );
        return;
      }
      schedule();
    };
    const schedule = () => {
      if (stopped) return;
      const wait = Math.max(0, Math.min(HOLDER_POLL_MS, giveUpAt - Date.now()));
      timer = setTimeout(() => void tick(), wait);
    };
    schedule();

    const r = await outcome;
    stopped = true;
    clearTimeout(timer);
    return await finishRequestOutcome(host, deviceId, prepared, r, startedAt);
  } finally {
    stopped = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    await host.quietly("unsubscribe", deviceId, unsubscribe);
  }
}
