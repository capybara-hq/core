import { isDeepStrictEqual } from "node:util";
import { parseDeviceFrame, parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import {
  logRefusal,
  type RefusalReason,
  type RefusalStage,
} from "../../infra/logging/refusal-diagnostics.js";
import { verifyAdmission } from "../admission-mac.js";
import {
  cleanupBody,
  decodeIsolated,
  dispatchTarget,
  encodeIsolated,
  type IsolatedItem,
  type IsolatedPin,
  isolatedFrame,
  isolatedKeys,
  sameSocket,
  stagedLaunchFits,
  TRANSPORT_BOUND_MS,
  timedBody,
  timedFrame,
  transitClock,
} from "../envelope.js";
import { deviceLeaseKey, deviceResTopic, deviceTransportKey } from "../keys.js";
import {
  isWorkOp,
  onceApprovalOf,
  onceContext,
  onceMarkerKey,
  onceMarkerValue,
} from "../once-approval.js";
import {
  type AdmittedIsolated,
  answerMarginMs,
  isolatedCommand,
  isolatedFacts,
  isolatedOwner,
  isolatedRefuse,
  leaseDigest,
  releaseStoppedExecs,
} from "../relay.js";
import { probeKey } from "./protocol.js";
import type { ConnectionContext } from "./types.js";

const WITHDRAW_FIXTURE = `
local raw=redis.call('GET',KEYS[1])
if not raw then return end
local t=cjson.decode(raw)
t.isolatedV1=nil
redis.call('SET',KEYS[1],cjson.encode(t),'KEEPTTL')
`;

const PEEK = `-- isolated:take
if redis.call('GET',KEYS[1])~=ARGV[1] then return nil end
local head=redis.call('LINDEX',KEYS[2],0)
if head and #head>tonumber(ARGV[2]) then redis.call('LPOP',KEYS[2]) return 0 end
return head`;

const DROP = `if redis.call('LINDEX',KEYS[1],0)==ARGV[1] then redis.call('LPOP',KEYS[1]) end`;

const CLAIM = `-- isolated:claim
${isolatedOwner}
if redis.call('LINDEX',KEYS[3],0)~=ARGV[2] then return 0 end
local item=cjson.decode(ARGV[2])
if not owner(item) then return 0 end
redis.call('LPOP',KEYS[3])
if not matches() or now>=item.expiresAt or redis.call('HGET',KEYS[5],'phase')~='queued' then return 0 end
redis.call('HSET',KEYS[5],'phase','claimed')
return 1`;

const RESERVE = `-- isolated:reserve
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not matches() or not owner(item) or now>=item.expiresAt or redis.call('HGET',KEYS[5],'phase')~='claimed' then return 0 end
redis.call('HSET',KEYS[5],'phase','may-have-sent')
return 1`;

// A dropped reply ends the wait, not the reservation. Keep the original phase for
// older readers and for a later authenticated end or kill to release the slot.
const CLOSE = `-- isolated:close
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not matches() or not owner(item) or item.id~=ARGV[4] or now>=item.expiresAt
 or redis.call('HGET',KEYS[5],'phase')~='may-have-sent' then return 0 end
return redis.call('HSETNX',KEYS[5],'closed',1)`;

const ANSWER = `-- isolated:answer
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not matches() or not owner(item) or redis.call('HGET',KEYS[5],'phase')~='may-have-sent' then return 0 end
-- The caller has gone, so nothing is answered. The device has confirmed the end: free its slot.
if redis.call('HEXISTS',KEYS[5],'closed')==1 then
 if redis.call('HEXISTS',KEYS[5],'ended')==1 then return 0 end
 redis.call('HSET',KEYS[5],'ended',1)
 redis.call('ZREM',KEYS[4],ARGV[4])
 return 2
end
if now>=item.expiresAt then return 0 end
redis.call('HSET',KEYS[5],'phase','answered')
redis.call('ZREM',KEYS[4],ARGV[4])
redis.call('SET',KEYS[6],ARGV[5],'PX',redis.call('PTTL',KEYS[5]))
return 1`;

function isolatedFactsTarget(
  target: ReturnType<typeof dispatchTarget>,
  body: unknown,
): { networkService: string } | "lowerCeiling" | { work: unknown } {
  if (target.network) return { networkService: target.network.service };
  if ((body as { op?: unknown } | null)?.op === "lowerCeiling") return "lowerCeiling";
  return { work: body };
}

export async function withdrawIsolatedFixture(
  conn: ConnectionContext,
  signal: AbortSignal,
): Promise<void> {
  if (conn.fixture?.signal !== signal) return;
  // Token-scoped. Preserve ordinary capacity and its expiry, including during takeover.
  await conn.gw.redis.eval(WITHDRAW_FIXTURE, 1, deviceTransportKey(conn.deviceId, conn.token));
}

class WriteRefusedError extends Error {}

function logGatewayRefusal(
  conn: ConnectionContext,
  stage: Extract<RefusalStage, "gateway.take" | "gateway.write" | "gateway.reply">,
  reason: RefusalReason,
  relayId?: string,
): void {
  logRefusal(conn.gw.log, { stage, reason, relayId });
}

function localPinRefusalReason(conn: ConnectionContext, p: IsolatedPin): RefusalReason | undefined {
  if (
    !conn.fixture ||
    conn.fixture.signal.aborted ||
    !conn.serving ||
    !conn.lease ||
    conn.lease.lost.aborted
  ) {
    return "LEASE_LOST";
  }
  if (conn.socket.readyState !== conn.socket.OPEN || conn.gw.maxFrameBytes() < p.maxFrameBytes) {
    return "TRANSPORT_UNAVAILABLE";
  }
  if (
    conn.helloEpoch === undefined ||
    conn.programRunId === undefined ||
    conn.effectiveCap === undefined
  ) {
    return "IDENTITY_CHANGED";
  }
  const same = sameSocket(p, {
    ...conn.identity,
    epoch: conn.helloEpoch,
    programRunId: conn.programRunId,
    connectionId: conn.connectionId,
    maxFrameBytes: conn.effectiveCap,
    leaseGeneration: leaseDigest(conn.token),
  });
  return same ? undefined : "IDENTITY_CHANGED";
}

/**
 * Whether `mac` admits `raw` for this connection: the admission MAC (`admission-mac.ts`) in this
 * connection's own context (its org, device and connection, the id the MAC was stored under)
 * with the item's generation and expiry. Redis write access alone cannot pass it.
 */
function isIsolatedAdmitted(
  conn: ConnectionContext,
  item: IsolatedItem,
  id: string,
  raw: string,
  mac: string,
  now: number,
): boolean {
  const once = onceApprovalOf(item.request.body);
  if (once === null) return false;
  return verifyAdmission(
    conn.gw.keyring,
    {
      orgId: conn.identity.orgId,
      deviceId: conn.deviceId,
      requestId: id,
      connectionId: conn.connectionId,
      dispatchGeneration: item.pin.dispatchGeneration,
      expiresAt: item.expiresAt,
      once: onceContext(once),
    },
    raw,
    mac,
    now,
  );
}

/** Check the credential and current drain rules without letting a control finish drain. */
async function authenticateIsolatedItem(
  conn: ConnectionContext,
  item: IsolatedItem,
): Promise<RefusalReason | undefined> {
  const {
    pin,
    request: { body },
  } = item;
  if (!conn.fixture) return "LEASE_LOST";
  const pinReason = localPinRefusalReason(conn, pin);
  if (pinReason !== undefined) return pinReason;
  const target = dispatchTarget(body);
  const facts = await isolatedFacts(
    conn.fixture.db,
    conn.deviceId,
    isolatedFactsTarget(target, body),
    {
      machineId: conn.identity.machineId,
      connectionId: conn.connectionId,
      maxFrameBytes: pin.maxFrameBytes,
      programRunId: pin.programRunId,
    },
    conn.token,
  );

  let dispatchReason: RefusalReason | undefined;
  const generation = await conn.gw.machines.dispatchGeneration(
    conn.identity,
    conn.credential,
    cleanupBody(body),
    conn.draining,
    target,
    (reason) => {
      dispatchReason = reason;
    },
  );
  if (generation === undefined) return dispatchReason ?? "CHECK_FAILED";
  if (generation !== pin.dispatchGeneration) return "GRANT_STALE";
  if (!isDeepStrictEqual(pin, facts.pin) || !isDeepStrictEqual(body, facts.body)) {
    return "IDENTITY_CHANGED";
  }
  return localPinRefusalReason(conn, pin);
}

async function verifyIsolatedHead(
  conn: ConnectionContext,
  keys: ReturnType<typeof isolatedKeys>,
  head: string,
  cap: number,
): Promise<AdmittedIsolated> {
  const redis = conn.gw.redis;
  const { id } = encodeIsolated(JSON.parse(head)).item;
  const mac = await redis.hget(keys.state(id), "mac");
  if (!mac) throw Error();
  const clock = await transitClock(() => redis.time());
  const now = clock("end");
  const item = decodeIsolated(head, keys.list, cap, now, (i) =>
    isIsolatedAdmitted(conn, i, id, head, mac, now),
  );
  // an isolated exec never runs outside the sandbox, and a one-time approval was consumed
  // by exactly this request, this command and these bytes
  const body = item.request.body;
  const rules = isWorkOp(body) ? body.args.rules : undefined;
  if (rules && typeof rules === "object" && "outsideSandbox" in rules) throw Error();
  const once = onceApprovalOf(body);
  if (
    once === null ||
    (once &&
      (await redis.get(onceMarkerKey(conn.deviceId, once.tag))) !== onceMarkerValue(id, once, head))
  )
    throw Error();
  return { item, raw: head, mac };
}

function postReserveRefusalReason(
  conn: ConnectionContext,
  pin: IsolatedPin,
  drain: boolean,
  usable: boolean,
): RefusalReason | undefined {
  const pinReason = localPinRefusalReason(conn, pin);
  if (pinReason !== undefined) return pinReason;
  if (drain !== conn.draining) return conn.draining ? "DRAIN_STOP_PENDING" : "CHECK_FAILED";
  if (!usable) return "TRANSPORT_UNAVAILABLE";
  return undefined;
}

async function writeIsolatedItem(
  conn: ConnectionContext,
  item: IsolatedItem,
  run: ReturnType<typeof isolatedCommand>,
  valid: () => boolean,
  cancelled: () => boolean = () => false,
): Promise<void> {
  const logWrite = (reason: RefusalReason) => {
    if (!cancelled()) logGatewayRefusal(conn, "gateway.write", reason, item.id);
  };
  const failWrite = (reason: RefusalReason): never => {
    logWrite(reason);
    throw new WriteRefusedError();
  };
  const clock = await transitClock(() => conn.gw.redis.time());
  const drain = conn.draining;
  const fits = (now: number) =>
    now < item.expiresAt &&
    stagedLaunchFits(item, now, answerMarginMs(conn.gw.graceMs(), conn.gw.leaseTtlMs()));
  const authReason = await authenticateIsolatedItem(conn, item);
  if (authReason !== undefined) failWrite(authReason);
  if (!valid() || !fits(clock("end"))) failWrite("TRANSPORT_UNAVAILABLE");
  if ((await run(RESERVE)) !== 1) failWrite("CHECK_FAILED");
  // No yield from the final socket checks through send. A spent reservation stays uncertain.
  const end = clock("end");
  const stopReason = postReserveRefusalReason(conn, item.pin, drain, valid() && fits(end));
  if (stopReason !== undefined) {
    logWrite(stopReason);
    return;
  }
  const req = isolatedFrame(item, end);
  const text = JSON.stringify(timedBody(req.body) ? timedFrame(req, item.queuedAt, end) : req);
  if (Buffer.byteLength(text) <= item.pin.maxFrameBytes && fits(clock("end")) && valid()) {
    conn.socket.send(text);
  } else {
    logWrite("TRANSPORT_UNAVAILABLE");
  }
}

function probeIsolatedItem(
  conn: ConnectionContext,
  item: IsolatedItem,
  run: ReturnType<typeof isolatedCommand>,
  refuse: () => Promise<void>,
): void {
  const payload = probeKey(item.id);
  const key = payload.toString("hex");
  const reason =
    conn.probes.size >= 32 || conn.probes.has(key)
      ? "TRANSPORT_UNAVAILABLE"
      : localPinRefusalReason(conn, item.pin);
  if (reason !== undefined) {
    logGatewayRefusal(conn, "gateway.write", reason, item.id);
    throw new WriteRefusedError();
  }
  const wall = Date.now();
  const start = performance.now();
  let consumed = false;
  let cancelled = false;
  const finish = () => {
    clearTimeout(timer);
    conn.probes.delete(key);
  };
  const cancel = (cancelReason?: RefusalReason) => {
    finish();
    if (cancelReason) logGatewayRefusal(conn, "gateway.write", cancelReason, item.id);
    void refuse();
  };
  const valid = () => {
    const elapsed = performance.now() - start;
    const delta = Date.now() - wall;
    return (
      conn.probes.get(key) === probe &&
      elapsed >= 0 &&
      delta >= 0 &&
      Math.max(delta, elapsed) < TRANSPORT_BOUND_MS &&
      Math.abs(delta - elapsed) <= 100
    );
  };
  const probe = {
    cancel: () => {
      cancelled = true;
      cancel();
    },
    pong: () => {
      if (consumed) return;
      consumed = true;
      void conn
        .inOrg(() => writeIsolatedItem(conn, item, run, valid, () => cancelled))
        .catch((err) => {
          if (!cancelled && !(err instanceof WriteRefusedError)) {
            logGatewayRefusal(conn, "gateway.write", "CHECK_FAILED", item.id);
          }
          return refuse();
        })
        .finally(finish);
    },
  };
  const timer = setTimeout(() => cancel("TRANSPORT_UNAVAILABLE"), TRANSPORT_BOUND_MS);
  conn.probes.set(key, probe);
  try {
    conn.socket.ping(payload);
  } catch {
    cancel("TRANSPORT_UNAVAILABLE");
  }
}

export async function takeIsolatedItem(conn: ConnectionContext, cap: number): Promise<boolean> {
  if (!conn.fixture || conn.fixture.signal.aborted || !conn.serving) return false;
  const keys = isolatedKeys(conn.deviceId, conn.connectionId);
  const redis = conn.gw.redis;
  try {
    const head = await redis.eval(
      PEEK,
      2,
      deviceLeaseKey(conn.deviceId),
      keys.list,
      conn.token,
      String(cap + 4096),
    );
    if (head === 0) return true;
    if (typeof head !== "string" || conn.fixture.signal.aborted) return false;
    let verified: AdmittedIsolated;
    try {
      verified = await verifyIsolatedHead(conn, keys, head, cap);
    } catch {
      logGatewayRefusal(conn, "gateway.take", "CHECK_FAILED");
      await redis.eval(DROP, 1, keys.list, head);
      return true;
    }
    const { item } = verified;
    const run = isolatedCommand(redis, conn.token, verified);
    const pinReason = localPinRefusalReason(conn, item.pin);
    if (pinReason !== undefined) {
      logGatewayRefusal(conn, "gateway.take", pinReason, item.id);
      return false;
    }
    if ((await run(CLAIM)) !== 1) {
      logGatewayRefusal(conn, "gateway.take", "CHECK_FAILED", item.id);
      return false;
    }
    const refuse = async (phase: "take" | "write" = "write") => {
      await run(isolatedRefuse, phase).catch(() => {});
    };
    try {
      // A refused fact check (revoked machine, foreign actor, changed body) is a refusal at
      // take like a stale generation: nothing has been reserved or written yet.
      const authReason = await authenticateIsolatedItem(conn, item).catch(
        (): RefusalReason => "CHECK_FAILED",
      );
      if (authReason !== undefined) {
        logGatewayRefusal(conn, "gateway.take", authReason, item.id);
        await refuse("take");
        return true;
      }
      if (timedBody(item.request.body)) probeIsolatedItem(conn, item, run, refuse);
      else await writeIsolatedItem(conn, item, run, () => true);
    } catch (err) {
      if (!(err instanceof WriteRefusedError)) {
        logGatewayRefusal(conn, "gateway.write", "CHECK_FAILED", item.id);
      }
      await refuse();
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * An isolated kill this connection sent, answered by the authenticated machine, confirms that
 * the commands it reports stopped have ended ({@link releaseStoppedExecs}). Only tags the
 * kernel requested count; a returned tag never selects anything by itself.
 */
async function releaseKilledExecs(
  conn: ConnectionContext,
  item: IsolatedItem,
  body: unknown,
): Promise<void> {
  const request = item.request.body as { op?: unknown; args?: { tags?: unknown } };
  if (request.op !== "kill" || !Array.isArray(request.args?.tags)) return;
  const reply = parseDeviceFrame(body, "res");
  if (!reply.ok) return;
  const requested = new Set(request.args.tags);
  const stopped = parseOpResult("kill", reply.result).stopped.filter((t) => requested.has(t));
  if (!stopped.length) return;
  await releaseStoppedExecs(conn.gw.redis, {
    deviceId: conn.deviceId,
    connectionId: conn.connectionId,
    holder: conn.token,
    orgId: item.pin.orgId,
    accountId: item.pin.accountId,
    tags: stopped,
  });
}

export async function handleIsolatedReply(
  conn: ConnectionContext,
  frame: { id: string; body?: unknown },
): Promise<boolean> {
  if (
    !conn.fixture ||
    conn.fixture.signal.aborted ||
    !conn.effectiveCap ||
    !z.uuid().safeParse(frame.id).success
  )
    return false;
  const keys = isolatedKeys(conn.deviceId, conn.connectionId);
  let skipCatchLog = false;
  const logReplyRefusal = (reason: RefusalReason, relayId = frame.id) => {
    skipCatchLog = true;
    logGatewayRefusal(conn, "gateway.reply", reason, relayId);
  };
  try {
    const [raw, mac] = await conn.gw.redis.hmget(keys.state(frame.id), "raw", "mac");
    if (!raw || !mac) return false;
    const clock = await transitClock(() => conn.gw.redis.time());
    const now = clock("end");
    const item = decodeIsolated(raw, keys.list, conn.effectiveCap, now, (i) =>
      isIsolatedAdmitted(conn, i, frame.id, raw, mac, now),
    );
    if (frame.id !== item.id) return true;
    const authReason = await authenticateIsolatedItem(conn, item).catch(
      (): RefusalReason => "CHECK_FAILED",
    );
    const pinReason = localPinRefusalReason(conn, item.pin);
    if (pinReason !== undefined) {
      logReplyRefusal(pinReason, item.id);
      return true;
    }
    const run = isolatedCommand(conn.gw.redis, conn.token, { item, raw, mac });
    if (authReason !== undefined) {
      logReplyRefusal(authReason, item.id);
      if ((await run(CLOSE)) === 1)
        await conn.gw.bus.publish(deviceResTopic(frame.id), { id: frame.id });
      return true;
    }
    const answer = JSON.stringify({ type: "res", id: frame.id, body: frame.body });
    if (Buffer.byteLength(answer) > conn.effectiveCap) {
      logReplyRefusal("TRANSPORT_UNAVAILABLE", item.id);
      return true;
    }
    const answered = await run(ANSWER, answer);
    if (answered === 1 || answered === 2) {
      skipCatchLog = true;
      if (answered === 1) await conn.gw.bus.publish(deviceResTopic(frame.id), { id: frame.id });
      await releaseKilledExecs(conn, item, frame.body);
    }
    return true;
  } catch {
    if (!skipCatchLog) logGatewayRefusal(conn, "gateway.reply", "CHECK_FAILED", frame.id);
    return true;
  }
}
