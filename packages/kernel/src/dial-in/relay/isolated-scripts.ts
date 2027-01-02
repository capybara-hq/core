import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { z } from "zod";
import { KernelDb } from "../../infra/database/kernel-db.js";
import {
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelIsolationTestSeams,
} from "../../lifecycle/tokens.js";
import { SERVICE_REQUEST_OVERHEAD_MS } from "../../sandbox/service-request-budget.js";
import {
  BOUND_STREAM_MARKER_MARGIN_MS,
  DEVICE_STREAM_BOUND_MAX_LIFETIME_MS,
} from "../../sandbox/stream-binding.js";
import type { AdmissionContext } from "../admission-mac.js";
import {
  ISOLATED_EXEC_DEADLINE_MS,
  ISOLATED_UNARY_DEADLINE_MS,
  type IsolatedItem,
  isolatedKeys,
} from "../envelope.js";
import { deviceLeaseKey, deviceTakenKey, deviceTransportKey } from "../keys.js";
import { onceApprovalOf, onceContext } from "../once-approval.js";
import { LIST_TTL_MARGIN_MS } from "./protocol.js";

export function refused(): never {
  throw new Error("Isolated dispatch refused");
}

export function requireDeviceFixture(db: KernelDb, options: KernelIsolationTestSeams) {
  const admission = options[KERNEL_ISOLATION_TEST_SEAMS]?.admission;
  if (
    !(db instanceof KernelDb) ||
    !Object.hasOwn(options, KERNEL_ISOLATION_TEST_SEAMS) ||
    !admission ||
    !Object.hasOwn(admission, "device-local") ||
    !Object.hasOwn(admission["device-local"] ?? {}, "deviceProviderFixture") ||
    admission["device-local"]?.deviceProviderFixture !== true
  )
    refused();
}

export function leaseDigest(holder: string) {
  return createHash("sha256").update("isolated-device-lease-v1\0").update(holder).digest("hex");
}

const publication = z.strictObject({
  isolatedV1: z.literal(true),
  machineId: z.uuid(),
  programRunId: z.uuid(),
  connectionId: z.uuid(),
  maxFrameBytes: z.int().positive(),
  draining: z.literal(true).optional(),
});

export type Transport = Omit<z.infer<typeof publication>, "isolatedV1" | "draining">;

const SAMPLE = `-- isolated:sample
local h=redis.call('GET',KEYS[1])
if not h or redis.call('PTTL',KEYS[1])<=0 then return nil end
local publication=ARGV[1]..h
if redis.call('PTTL',publication)<=0 then return nil end
return {h,redis.call('GET',publication)}`;

// SAMPLE returns nil only when the lease or its publication is missing or expired.
// The caller knows whether this was a preflight read or a post-send recheck.
export class MissingIsolatedRoute extends Error {}

export async function sample(redis: Redis, deviceId: string, cap: number) {
  const reply = await redis.eval(
    SAMPLE,
    1,
    deviceLeaseKey(deviceId),
    deviceTransportKey(deviceId, ""),
  );
  if (reply === null) throw new MissingIsolatedRoute();
  if (!Array.isArray(reply) || reply.length !== 2) refused();
  const holder = z.uuid().parse(reply[0]);
  const { isolatedV1: _, draining: __, ...transport } = publication.parse(JSON.parse(reply[1]));
  if (transport.maxFrameBytes > cap) refused();
  return { holder, transport };
}

// KEYS: lease, transport, list, outstanding, state, answer, ordinary taken.
// ARGV: holder, original bytes, admission MAC, request id. All changes are one-way.
export const isolatedOwner = `
local nowParts=redis.call('TIME')
local now=nowParts[1]*1000+math.floor(nowParts[2]/1000)
local function owner(item)
 if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('PTTL',KEYS[1])<=0
 or redis.call('PTTL',KEYS[2])<=0 or redis.call('EXISTS',KEYS[7])~=0 then return false end
 local t=cjson.decode(redis.call('GET',KEYS[2]))
 local p=item.pin
 return t.isolatedV1==true and t.machineId==p.machineId and t.programRunId==p.programRunId
 and t.connectionId==p.connectionId and t.maxFrameBytes==p.maxFrameBytes
end
local function matches()
 return redis.call('HGET',KEYS[5],'raw')==ARGV[2] and redis.call('HGET',KEYS[5],'mac')==ARGV[3]
end
`;

export const ENQUEUE = `-- isolated:enqueue
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not owner(item) or now>=item.expiresAt or item.id~=ARGV[4] then return 0 end
redis.call('ZREMRANGEBYSCORE',KEYS[4],'-inf',now)
-- A stop or other narrowing (a ceiling reduction, a destroy) keeps headroom past the ordinary
-- limit: abandoned long execs fill only ordinary slots, so the kill that ends them is never
-- refused for want of one.
local op=item.request.body.op
local limit=32
if op=='kill' or op=='stopTree' or op=='service.stop' or op=='service.stopHost'
 or op=='lowerCeiling' or op=='destroy' then limit=40 end
if redis.call('LLEN',KEYS[3])>=limit or redis.call('ZCARD',KEYS[4])>=limit
 or redis.call('EXISTS',KEYS[5],KEYS[6])~=0 then return 0 end
redis.call('HSET',KEYS[5],'phase','queued','raw',ARGV[2],'mac',ARGV[3])
redis.call('PEXPIREAT',KEYS[5],item.expiresAt+ARGV[5])
redis.call('ZADD',KEYS[4],item.expiresAt,item.id)
redis.call('RPUSH',KEYS[3],ARGV[2])
for k=3,4 do
 local ttl=item.expiresAt-now+ARGV[6]
 if redis.call('PTTL',KEYS[k])<ttl then redis.call('PEXPIRE',KEYS[k],ttl) end
end
return 1`;

export const isolatedRefuse = `-- isolated:refuse
${isolatedOwner}
if not matches() then return 0 end
local phase=redis.call('HGET',KEYS[5],'phase')
if phase=='refused' then return 1 end
-- Cancellation after reservation closes correlation only. Keep the uncertain mark and
-- charge the outstanding slot until the device confirms the end (its own late answer or a
-- kill naming its tag, see the gateway's ANSWER and RELEASE), or else its original deadline.
if phase=='may-have-sent' and not ARGV[5] then
 redis.call('HSET',KEYS[5],'closed',1)
 return 0
end
if phase~='queued' and phase~='claimed' then return 0 end
redis.call('HSET',KEYS[5],'phase','refused','refusal',ARGV[5] or 'caller')
redis.call('ZREM',KEYS[4],ARGV[4])
redis.call('LREM',KEYS[3],1,ARGV[2])
return 1`;

export const RESULT = `-- isolated:result
${isolatedOwner}
if not matches() then return {'unknown'} end
local phase=redis.call('HGET',KEYS[5],'phase')
if phase=='refused' then return {phase} end
if phase=='may-have-sent' and redis.call('HEXISTS',KEYS[5],'closed')==1 then return {'unknown'} end
local item=cjson.decode(ARGV[2])
if not owner(item) or now>=item.expiresAt then return {'unknown'} end
return {phase,redis.call('GET',KEYS[6])}`;

/** An admitted item: its canonical bytes and its admission MAC (`admission-mac.ts`). */
export interface AdmittedIsolated {
  item: IsolatedItem;
  raw: string;
  mac: string;
}

/** The admission context of an item, as the relay that admits it states it. */
export function admissionContext(item: IsolatedItem): AdmissionContext {
  const once = onceApprovalOf(item.request.body);
  if (once === null) throw new Error("Invalid isolated request");
  return {
    once: onceContext(once),
    orgId: item.pin.orgId,
    deviceId: item.pin.deviceId,
    requestId: item.id,
    connectionId: item.pin.connectionId,
    dispatchGeneration: item.pin.dispatchGeneration,
    expiresAt: item.expiresAt,
  };
}

export function isolatedCommand(
  redis: Redis,
  holder: string,
  { raw, mac, item }: AdmittedIsolated,
) {
  const {
    id,
    pin: { deviceId, connectionId },
  } = item;
  const keys = isolatedKeys(deviceId, connectionId);
  return (script: string, ...extra: string[]) =>
    redis.eval(
      script,
      7,
      deviceLeaseKey(deviceId),
      deviceTransportKey(deviceId, holder),
      keys.list,
      keys.pending,
      keys.state(id),
      keys.result(id),
      deviceTakenKey(id),
      holder,
      raw,
      mac,
      id,
      ...extra,
    );
}

/** KEYS as {@link isolatedOwner}, for the outstanding item. ARGV: the connection's holder, the
 * item's id, the stop's org, account and the tags it both requested and had confirmed stopped
 * (JSON). The holder must still own the connection, as for an answer: a revoked or replaced
 * connection keeps its slots charged. */
const RELEASE = `-- isolated:release
${isolatedOwner}
if redis.call('HEXISTS',KEYS[5],'closed')~=1 or redis.call('HEXISTS',KEYS[5],'ended')==1
 or redis.call('HGET',KEYS[5],'phase')~='may-have-sent' then return 0 end
local item=cjson.decode(redis.call('HGET',KEYS[5],'raw'))
if not owner(item) then return 0 end
local body=item.request.body
if body.op~='exec' or item.pin.orgId~=ARGV[3] or item.pin.accountId~=ARGV[4] then return 0 end
for _,tag in ipairs(cjson.decode(ARGV[5])) do
 if body.args.tag==tag then
  redis.call('HSET',KEYS[5],'ended',1)
  redis.call('ZREM',KEYS[4],ARGV[2])
  return 1
 end
end
return 0`;

/**
 * The device confirmed that the commands of `tags` have ended (an authenticated kill reply on
 * `connectionId`). An abandoned isolated exec of one of them, of the same org and account on that
 * connection, frees its outstanding slot before its original deadline. A request whose caller is
 * still waiting keeps its slot until its own answer. `tags` must be ones the kernel requested.
 */
export async function releaseStoppedExecs(
  redis: Pick<Redis, "zrange" | "eval">,
  stop: {
    deviceId: string;
    connectionId: string;
    /** The lease token of the gateway connection that received the kill's answer. */
    holder: string;
    orgId: string;
    accountId: string;
    tags: string[];
  },
) {
  if (!stop.tags.length) return;
  const keys = isolatedKeys(stop.deviceId, stop.connectionId);
  const tags = JSON.stringify(stop.tags);
  for (const id of await redis.zrange(keys.pending, "0", "-1")) {
    if (!z.uuid().safeParse(id).success) continue;
    await redis.eval(
      RELEASE,
      7,
      deviceLeaseKey(stop.deviceId),
      deviceTransportKey(stop.deviceId, stop.holder),
      keys.list,
      keys.pending,
      keys.state(id),
      keys.result(id),
      deviceTakenKey(id),
      stop.holder,
      id,
      stop.orgId,
      stop.accountId,
      tags,
    );
  }
}

/** The default isolated capture: one unary request's lifetime. */
export const ISOLATED_UNARY_CAPTURE_MS = ISOLATED_UNARY_DEADLINE_MS;
/**
 * The longest isolated exec capture: the isolated RPC's hard maximum for a leased call (24 h).
 * The command's own bound (`sandbox.limits.maxCommandSeconds`, the run's time left) is applied by
 * the kernel before the call; this only refuses a capture no exec could need.
 */
export const ISOLATED_EXEC_CAPTURE_MS = ISOLATED_EXEC_DEADLINE_MS;

/**
 * How long a consumed one-time approval's marker is kept: past the longest capture of its command
 * and the expiry margins of its item, so no item that could use the approval outlives its marker.
 */
export const ONCE_MARKER_TTL_MS = ISOLATED_EXEC_CAPTURE_MS + 10 * 60_000;
if (ONCE_MARKER_TTL_MS <= ISOLATED_EXEC_CAPTURE_MS + LIST_TTL_MARGIN_MS)
  throw new Error("The one-time approval marker must outlive every exec capture");
/**
 * The longest bound stream capture: the binding's own lifetime and the marker margin (the
 * viewer's cap closes the stream first). Only a minted stream binding asks for one.
 */
export const ISOLATED_STREAM_CAPTURE_MS =
  DEVICE_STREAM_BOUND_MAX_LIFETIME_MS + BOUND_STREAM_MARKER_MARGIN_MS;

/** The request and its answer, with 30 s for admission, bounded even with a large lease TTL. */
export function serviceCaptureMs(timeoutMs: number, answerMarginMs: number) {
  return Math.max(
    ISOLATED_UNARY_CAPTURE_MS,
    timeoutMs + Math.min(SERVICE_REQUEST_OVERHEAD_MS, answerMarginMs + 30_000),
  );
}
