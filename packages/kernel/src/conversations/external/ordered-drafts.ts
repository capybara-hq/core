import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Redis } from "ioredis";
import { busChannel } from "../../ctx/bus.js";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import { type ConversationBusMessage, conversationTopic } from "../event-log.js";
import type { checkExternalText } from "./external-calls.js";

const CAPACITY = 64;
const WAIT_MS = 5000;
const PENDING_BYTES = 16 * 1024 * 1024;

// Only random tickets and their Redis-clock deadlines live in the list. Never enqueue text.
// One script makes the final live-head check, publication and removal indivisible.
const FIFO = `
local key, op, id = KEYS[1], ARGV[1], ARGV[2]
if op == "leave" then
  for _, ticket in ipairs(redis.call("LRANGE", key, 0, -1)) do
    if string.sub(ticket, 1, 36) == id then
      return redis.call("LREM", key, 1, ticket)
    end
  end
  return 0
end
local t = redis.call("TIME")
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local head = redis.call("LINDEX", key, 0)
while head and tonumber(string.sub(head, 37)) <= now do
  redis.call("LPOP", key)
  head = redis.call("LINDEX", key, 0)
end
if op == "join" then
  if redis.call("LLEN", key) >= tonumber(ARGV[3]) then return 0 end
  local ticket = id .. string.format("%.0f", now + tonumber(ARGV[4]))
  local n = redis.call("RPUSH", key, ticket)
  redis.call("PEXPIRE", key, ARGV[5])
  return {ticket, n}
end
if not head or head ~= id then
  if op == "wait" and redis.call("LPOS", key, id) then return 0 end
  return -1
end
if op == "publish" then
  redis.call("PUBLISH", ARGV[3], ARGV[4])
  redis.call("LPOP", key)
end
return 1
`;

type Draft = ReturnType<typeof checkExternalText>;

export function draftQueueKey(orgId: string, conversationId: string): string {
  return (
    "external-drafts:" +
    createHash("sha256")
      .update(JSON.stringify([orgId, conversationId]))
      .digest("hex")
  );
}

/** One transport per active target instance. Redis owns all ordering across instances. */
export class OrderedDrafts {
  private connection: Redis | undefined;
  private ready = Promise.resolve();
  private pending = 0;
  private closed = false;

  constructor(private readonly source: Redis) {}

  close(): void {
    this.closed = true;
    this.connection?.disconnect();
  }

  private connect(): Redis {
    if (this.closed) throw new Error("Draft publisher closed");
    if (!this.connection) {
      // A disconnected client must never send an old operation after reconnecting.
      const client = this.source.duplicate({
        lazyConnect: true,
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        maxRetriesPerRequest: 0,
        commandTimeout: WAIT_MS,
        connectTimeout: WAIT_MS,
      });
      client.on("error", () => {
        // Each failed command rejects its own caller.
      });
      this.connection = client;
      this.ready = client.connect().catch((error) => {
        client.disconnect();
        this.connection = undefined;
        throw error;
      });
    }
    return this.connection;
  }

  async publish(
    args: Draft,
    parent: AbortSignal,
    authorize: () => Promise<void>,
    fence: () => void,
  ): Promise<void> {
    parent.throwIfAborted();
    const key = draftQueueKey(args.orgId, args.conversationId);
    const msg: ConversationBusMessage = {
      kind: "external_delta",
      messageId: args.messageId,
      text: args.text,
    };
    const payload = JSON.stringify(msg);
    const charge = 1024 + Buffer.byteLength(payload);
    if (this.pending + charge > PENDING_BYTES) throw new Error("Draft publisher overloaded");
    const redis = this.connect();
    const end = performance.now() + WAIT_MS;
    const link = linkSignals([parent]);
    link.deadline(WAIT_MS);
    const { signal } = link;
    this.pending += charge;
    const uuid = randomUUID();
    let joined = false;
    try {
      // All callers on this connection resume in submission order, including first connect.
      await untilAborted(this.ready, signal);
      signal.throwIfAborted();
      const remaining = Math.floor(end - performance.now());
      if (remaining <= 0) throw new Error("Draft deadline expired");
      joined = true;
      const result = await untilAborted(
        redis.eval(FIFO, 1, key, "join", uuid, CAPACITY, remaining, WAIT_MS),
        signal,
      );
      if (!Array.isArray(result) || typeof result[0] !== "string")
        throw new Error("Draft queue full");
      const [id, position] = result as [string, number];

      if (position > 1) {
        for (let backoff = 1; ; backoff = Math.min(25, backoff * 2)) {
          const head = await untilAborted(redis.eval(FIFO, 1, key, "wait", id), signal);
          if (head === 1) break;
          if (head !== 0) throw new Error("Draft reservation lost");
          await delay(backoff, undefined, { signal });
        }
      }
      signal.throwIfAborted();
      await untilAborted(authorize(), signal);
      signal.throwIfAborted();
      fence();
      if (performance.now() >= end) throw new Error("Draft deadline expired");
      const channel = busChannel("kernel", conversationTopic(args.conversationId));
      const sent = await untilAborted(
        redis.eval(FIFO, 1, key, "publish", id, channel, payload),
        signal,
      );
      if (sent !== 1) throw new Error("Draft reservation lost");
      joined = false;
    } finally {
      link.dispose();
      this.pending -= charge;
      // The UUID is known even when the join reply was lost. Submit on the same connection
      // so leave follows join. Expiry covers a transport that cannot send either reply.
      if (joined) void redis.eval(FIFO, 1, key, "leave", uuid).catch(() => {});
    }
  }
}
