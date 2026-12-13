import { randomUUID } from "node:crypto";
import { startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { conversationTopic } from "../../src/conversations/event-log.js";
import { draftQueueKey, OrderedDrafts } from "../../src/conversations/external/ordered-drafts.js";
import { busChannel } from "../../src/ctx/bus.js";
import { gate } from "../helpers/runs.js";

let container: TestContainer;
let redis: Redis;
let sub: Redis;
let a: OrderedDrafts;
let b: OrderedDrafts;
const signal = new AbortController().signal;
const allow = async () => {};
const args = (conversationId: string, text: string) => ({
  orgId: "org",
  conversationId,
  messageId: randomUUID(),
  text,
});
const channel = (id: string) => busChannel("kernel", conversationTopic(id));

beforeAll(async () => {
  container = await startTestRedis();
  redis = new Redis(container.url);
  sub = redis.duplicate();
  a = new OrderedDrafts(redis);
  b = new OrderedDrafts(redis);
});
afterAll(async () => {
  a?.close();
  b?.close();
  redis?.disconnect();
  sub?.disconnect();
  await container?.stop();
});

it("orders before authorization on one connection and across two publishers", async () => {
  const id = randomUUID();
  const seen: string[] = [];
  sub.on("message", (topic, body) => {
    if (topic === channel(id)) seen.push(JSON.parse(body).text);
  });
  await sub.subscribe(channel(id));
  const hold = gate();
  const checked = vi.fn(allow);
  const first = a.publish(
    args(id, "one"),
    signal,
    () => hold.promise,
    () => {},
  );
  const second = a.publish(args(id, "two"), signal, checked, () => {});
  const key = draftQueueKey("org", id);
  await vi.waitFor(async () => expect(await redis.llen(key)).toBe(2));
  const third = b.publish(args(id, "three"), signal, checked, () => {});
  await vi.waitFor(async () => expect(await redis.llen(key)).toBe(3));
  await b.publish(args(randomUUID(), "independent"), signal, allow, () => {});
  expect(checked).not.toHaveBeenCalled();
  expect(await redis.lrange(key, 0, -1)).toEqual(
    Array(3).fill(expect.stringMatching(/^[a-f0-9-]{36}\d+$/)),
  );
  hold.open();
  await Promise.all([first, second, third]);
  await vi.waitFor(() => expect(seen).toEqual(["one", "two", "three"]));
  expect(await redis.exists(key)).toBe(0);
});

it("rejects overflow without displacing a live head, and refuses its late publish after loss", async () => {
  const id = randomUUID();
  const key = draftQueueKey("org", id);
  const hold = gate();
  const entered = gate();
  const first = a.publish(
    args(id, "late"),
    signal,
    async () => {
      entered.open();
      await hold.promise;
    },
    () => {},
  );
  await entered.promise;
  const head = await redis.lindex(key, 0);
  await redis.rpush(key, ...Array.from({ length: 63 }, () => randomUUID() + (Date.now() + 5000)));
  await expect(b.publish(args(id, "overflow"), signal, allow, () => {})).rejects.toThrow("full");
  expect(await redis.lindex(key, 0)).toBe(head);
  await redis.del(key);
  await b.publish(args(id, "new"), signal, allow, () => {});
  hold.open();
  await expect(first).rejects.toThrow("reservation lost");
});

it("releases a denied head, fences withdrawal and refuses disconnected transport", async () => {
  const id = randomUUID();
  const denied = a.publish(
    args(id, "denied"),
    signal,
    async () => {
      throw new Error("denied");
    },
    () => {},
  );
  const next = a.publish(args(id, "allowed"), signal, allow, () => {});
  await expect(denied).rejects.toThrow("denied");
  await next;
  await expect(
    a.publish(args(id, "withdrawn"), signal, allow, () => {
      throw new Error("revoked");
    }),
  ).rejects.toThrow("revoked");
  const broken = new OrderedDrafts(redis);
  await expect(
    broken.publish(
      args(id, "lost"),
      signal,
      async () => {
        broken.close();
      },
      () => {},
    ),
  ).rejects.toThrow();
});

it("prunes dead tickets and aborts a queued request without authorizing it", async () => {
  const id = randomUUID();
  const key = draftQueueKey("org", id);
  await redis.rpush(key, `${randomUUID()}1`);
  const entered = gate();
  const hold = gate();
  const first = a.publish(
    args(id, "live"),
    signal,
    async () => {
      entered.open();
      await hold.promise;
    },
    () => {},
  );
  await entered.promise;
  const parent = new AbortController();
  const checked = vi.fn(allow);
  const second = b.publish(args(id, "cancelled"), parent.signal, checked, () => {});
  await vi.waitFor(async () => expect(await redis.llen(key)).toBe(2));
  parent.abort();
  await expect(second).rejects.toThrow();
  expect(checked).not.toHaveBeenCalled();
  hold.open();
  await first;
  await vi.waitFor(async () => expect(await redis.exists(key)).toBe(0));
});

it("leaves by UUID when the join ran but its reply never reaches the caller", async () => {
  const id = randomUUID();
  const client = redis.duplicate({ lazyConnect: true });
  const duplicate = vi.spyOn(redis, "duplicate").mockReturnValueOnce(client);
  const publisher = new OrderedDrafts(redis);
  const parent = new AbortController();
  const joined = gate();
  const reply = gate();
  const original = client.eval.bind(client);
  vi.spyOn(client, "eval").mockImplementationOnce(
    async (...args: Parameters<typeof client.eval>) => {
      const result = await original(...args);
      joined.open();
      await reply.promise;
      return result;
    },
  );
  try {
    const publication = publisher.publish(args(id, "orphan"), parent.signal, allow, () => {});
    await joined.promise;
    expect(await redis.llen(draftQueueKey("org", id))).toBe(1);
    parent.abort();
    await expect(publication).rejects.toThrow();
    await vi.waitFor(async () => expect(await redis.llen(draftQueueKey("org", id))).toBe(0));
    await b.publish(args(id, "next"), signal, allow, () => {});
  } finally {
    reply.open();
    duplicate.mockRestore();
    publisher.close();
  }
});

it("measures same-host Redis publication with and without ordering", async () => {
  const id = randomUUID();
  const draft = args(id, "x".repeat(1024));
  const raw = () =>
    redis.publish(
      channel(id),
      JSON.stringify({ kind: "external_delta", messageId: draft.messageId, text: draft.text }),
    );
  const ordered = () => a.publish(draft, signal, allow, () => {});
  const samples: number[][] = [[], []];
  for (let i = 0; i < 220; i++) {
    for (const index of [i % 2, 1 - (i % 2)]) {
      const start = performance.now();
      await (index === 0 ? raw() : ordered());
      if (i >= 20) samples[index]?.push(performance.now() - start);
    }
  }
  const timings = samples.map((values) => {
    values.sort((x, y) => x - y);
    return { p50: values[99], p95: values[189] };
  });
  console.info("External drafts, 1 KiB, 200 pairs, milliseconds", {
    raw: timings[0],
    ordered: timings[1],
  });
  expect(await redis.exists(draftQueueKey("org", id))).toBe(0);
});
