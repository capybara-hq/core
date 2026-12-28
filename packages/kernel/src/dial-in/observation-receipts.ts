import { createHash, randomUUID } from "node:crypto";
import {
  encodeLocalObservationMachineFrame,
  type LocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type {
  ObservationBinding,
  ObservationService,
} from "../conversations/external/local-observation-bindings.js";
import { TRANSPORT_BOUND_MS, transitClock } from "./envelope.js";
import { deviceLeaseKey } from "./keys.js";
import {
  MATCH_OBSERVATION_SERVICE,
  type ObservationConnection,
  observationKeys,
  observationScope,
} from "./observation-generation.js";

type Report = Extract<LocalObservationMachineFrame, { type: "report" }>;
type Launch = Pick<Report, "generation" | "incarnation">;
type Bindings = readonly ObservationBinding[];
type Positive = { state: "running" | "idle"; remainingMs: number };
type Finalize = (current: Bindings) => Promise<Map<string, Positive>>;

const LIFE = 25_000;
const MAX_ROWS = 512;
// At most two scheduled windows and two early ones can overlap in 25 s.
const MAX_POSITIVES = 4 * MAX_ROWS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// One disposable hash per lease. Selection, receipts and their sequence fence
// disappear together on eviction. A receipt retains its own original sample.
const BASE =
  MATCH_OBSERVATION_SERVICE +
  `
local key = KEYS[4]
local owner = server..':'..connection..':'..ARGV[3]..':'..ARGV[4]..':'..ARGV[5]
local time = redis.call('TIME')
local now = time[1]*1000 + math.floor(time[2]/1000)
local function fresh(sample)
  return sample and sample <= now and now-sample < ${LIFE}
end
local function positive(field)
  local value = redis.call('HGET',key,field)
  if not value then return end
  local sample,body = value:match('^(%d+):(.+)$')
  if fresh(tonumber(sample)) then return body,value end
end
`;

const ISSUE =
  BASE +
  `
-- The optional fifth key belongs to the device, across leases and replicas.
-- Charge before replacing any previous challenge. Regular heartbeats omit it.
if KEYS[5] then
  if redis.call('INCR',KEYS[5]) > 1 then return 0 end
  redis.call('PEXPIRE',KEYS[5],20000)
end
if redis.call('HGET',key,'owner') ~= owner then
  redis.call('DEL',key)
else
  local last = tonumber(redis.call('HGET',key,'issued'))
  if not last or last > now then return 0 end
  for _,field in ipairs(redis.call('HKEYS',key)) do
    local prefix = field:sub(1,2)
    if prefix == 's:' or (prefix == 'p:' and not positive(field)) then
      redis.call('HDEL',key,field)
    end
  end
end
redis.call('HSET',key,'owner',owner,'issued',now,'challenge',ARGV[6],'seq',0,'reports',0,'selected',(#ARGV-6)/2)
redis.call('PEXPIREAT',key,now+${LIFE})
for i=7,#ARGV,2 do
  redis.call('HSET',key,'s:'..ARGV[i],ARGV[i+1])
end
return 1
`;

const CURRENT =
  BASE +
  `
if redis.call('HGET',key,'owner') ~= owner then return 0 end
local issued = redis.call('HGET',key,'issued')
if not fresh(tonumber(issued)) then return 0 end
`;

// Every tree must have been selected. The PG recheck can remove members,
// but cannot replace an identity or make an unselected tree eligible.
const ACCEPT =
  CURRENT +
  `
local seq = tonumber(ARGV[7])
if redis.call('HGET',key,'challenge') ~= ARGV[6] or
   tonumber(redis.call('HGET',key,'seq')) >= seq or
   tonumber(redis.call('HGET',key,'reports')) >= 8 then return 0 end
local changed, additions = 0, 0
local writes = {}
for i=8,#ARGV,3 do
  local tree,proof,status = ARGV[i],ARGV[i+1],ARGV[i+2]
  local selected = redis.call('HGET',key,'s:'..tree)
  if not selected or (proof ~= '' and proof ~= selected) then return 0 end
  local field = 'p:'..tree
  local previous = positive(field)
  local nextValue = nil
  if proof ~= '' and status ~= 'withdrawn' then
    nextValue = proof..':'..status
    if redis.call('HEXISTS',key,field) == 0 then additions = additions + 1 end
  end
  if previous ~= nextValue then changed = 1 end
  writes[field] = nextValue or false
end
-- Subtract six fixed fields and this window's exact selection size.
local retained = redis.call('HLEN',key) - 6 - tonumber(redis.call('HGET',key,'selected'))
if retained + additions > ${MAX_POSITIVES} then return 0 end
redis.call('HSET',key,'seq',ARGV[7])
redis.call('HINCRBY',key,'reports',1)
for field,value in pairs(writes) do
  if value then redis.call('HSET',key,field,issued..':'..value)
  else redis.call('HDEL',key,field) end
end
return 1+changed
`;

const READ =
  CURRENT +
  `
local result = {time[1], time[2]}
for i=6,#ARGV,2 do
  local body,value = positive('p:'..ARGV[i])
  if body and body:sub(1,65) == ARGV[i+1]..':' then
    table.insert(result,ARGV[i])
    table.insert(result,value)
  end
end
return result
`;

function proofs(bindings: Bindings) {
  if (bindings.length > MAX_ROWS) throw new Error("Invalid observation selection");
  const result = new Map<string, string>();
  for (const { treeId, bindingId, revision, conversationId } of bindings) {
    if (
      !UUID.test(treeId) ||
      result.has(treeId) ||
      !bindingId ||
      !conversationId ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      throw new Error("Invalid observation binding");
    result.set(
      treeId,
      createHash("sha256")
        .update(JSON.stringify([treeId, bindingId, revision, conversationId]))
        .digest("hex"),
    );
  }
  return result;
}

function args(c: ObservationConnection, s: ObservationService, f: Launch) {
  if (c.deviceId !== s.deviceId) throw new Error("Invalid observation scope");
  const keys = observationKeys(c);
  return [
    ...keys,
    `${keys[1]}:receipts`,
    c.token,
    c.connectionId,
    String(f.generation),
    f.incarnation,
    observationScope(s),
  ];
}

async function snapshot(redis: Redis, params: string[]) {
  const records = new Map<string, string>();
  const clock = await transitClock(async () => {
    const values = await redis.eval(READ, 4, ...params);
    if (!Array.isArray(values)) throw new Error("Missing observation generation");
    for (let i = 2; i < values.length; i += 2) records.set(values[i], values[i + 1]);
    return [Number(values[0]), Number(values[1])];
  });
  clock("end");
  return { records, clock };
}

async function empty() {
  return new Map<string, Positive>();
}

/** Private transient evidence only. No permission or process decision can
 * be made here. Callers select and revalidate exact scoped bindings in PG. */
export class ObservationReceipts {
  private client: Redis | undefined;
  private connected: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly source: Redis) {}

  close() {
    this.closed = true;
    this.client?.disconnect();
  }

  private async connect() {
    if (this.closed) throw new Error("Observation transport closed");
    if (!this.client || this.client.status === "end") {
      const client = this.source.duplicate({
        lazyConnect: true,
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        retryStrategy: null,
        reconnectOnError: null,
        maxRetriesPerRequest: 0,
        commandTimeout: TRANSPORT_BOUND_MS,
        connectTimeout: TRANSPORT_BOUND_MS,
      });
      client.on("error", () => {
        /* Fail closed without forwarding Redis arguments. */
      });
      this.client = client;
      this.connected = client.connect();
    }
    const client = this.client;
    await this.connected;
    if (this.closed || client.status !== "ready")
      throw new Error("Observation transport unavailable");
    return client;
  }

  /** Call once per scheduled window from the serialized gateway lane. */
  async issue(
    c: ObservationConnection,
    s: ObservationService,
    f: Launch,
    bindings: Bindings,
    cadence: "early" | "scheduled" = "scheduled",
  ) {
    try {
      if (!bindings.length) return undefined;
      const challenge = randomUUID();
      const params = [...args(c, s, f), challenge, ...[...proofs(bindings)].flat()];
      const redis = await this.connect();
      const early = cadence === "early";
      if (early) params.splice(4, 0, `capk:observation-early:${c.deviceId}`);
      if ((await redis.eval(ISSUE, early ? 5 : 4, ...params)) === 1) return challenge;
    } catch {
      /* Do not retry or disclose the lease after an uncertain write. */
    }
    return undefined;
  }

  /** Charge raw frame budgets before decoding at the gateway. This second
   * limit covers accepted batches under contention across replicas. */
  async accept(c: ObservationConnection, s: ObservationService, report: Report, valid: Bindings) {
    try {
      if (report.type !== "report") return undefined;
      encodeLocalObservationMachineFrame(report, 8192);
      const authorized = proofs(valid);
      const params = [...args(c, s, report), report.challenge, report.seq];
      for (const { treeId, state } of report.rows)
        params.push(treeId, authorized.get(treeId) ?? "", state);
      const redis = await this.connect();
      const result = await redis.eval(ACCEPT, 4, ...params);
      if (result === 1 || result === 2) return { changed: result === 2 };
    } catch {
      /* A missing acknowledgement never permits replay. */
    }
    return undefined;
  }

  /** Supply a scoped page. After a fresh PG recheck invoke the returned
   * function with surviving bindings. Never expose provisional observations. */
  async read(s: ObservationService, bindings: Bindings): Promise<Finalize> {
    try {
      const page = proofs(bindings);
      if (!page.size) return empty;
      const scope = { ...s };
      const redis = await this.connect();
      const token = await redis.get(deviceLeaseKey(scope.deviceId));
      if (!token) return empty;
      const c = { deviceId: scope.deviceId, token, connectionId: "" };
      const [, state] = observationKeys(c);
      const [connectionId, generation, incarnation] = await redis.hmget(
        state,
        "connection",
        "generation",
        "incarnation",
      );
      if (!connectionId || !generation || !incarnation) return empty;
      const params = [
        ...args({ ...c, connectionId }, scope, { generation: Number(generation), incarnation }),
        ...[...page].flat(),
      ];
      const first = await snapshot(redis, params);
      if (!first.records.size) return empty;
      let consumed = false;
      return async (current) => {
        if (consumed || this.closed) return empty();
        consumed = true;
        try {
          const authorized = proofs(current);
          first.clock("end");
          const last = await snapshot(redis, params);
          const now = Math.max(first.clock("end"), last.clock("end"));
          const result = new Map<string, Positive>();
          for (const [treeId, value] of first.records) {
            if (page.get(treeId) !== authorized.get(treeId) || last.records.get(treeId) !== value)
              continue;
            const [sample, , status] = value.split(":");
            const remainingMs = Number(sample) + LIFE - now;
            if (remainingMs > 0 && (status === "running" || status === "idle"))
              result.set(treeId, { state: status, remainingMs });
          }
          return result;
        } catch {
          return empty();
        }
      };
    } catch {
      return empty;
    }
  }
}
