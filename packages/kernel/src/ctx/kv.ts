import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { isolationRedisDiagnostics, tracedRedis } from "../extensions/isolated/diagnostics.js";
import { assertNamespace } from "./namespace.js";

/** 首次创建时原子设置 TTL；已存在的键不重置 TTL。 */
const INCR_WITH_TTL = `
local v = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[1], 'NX')
return v
`;

function assertTtl(name: string, value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
}

/** 创建带命名空间的 ctx.kv：实际键为 `cap:<namespace>:kv:<key>`（与锁键 `cap:<namespace>:lock:<key>` 不重叠），写入必须带 TTL。 */
export function createKv(
  redis: Redis,
  namespace: string,
  beforeWrite?: (plugin: string, key: string) => Promise<void> | undefined,
): ExtensionContext["kv"] {
  assertNamespace(namespace);
  const k = (key: string) => `cap:${namespace}:kv:${key}`;
  return {
    // a command is timed only for a traced isolated callback (#1519); without a subscriber no
    // closure is allocated
    get: (key) =>
      isolationRedisDiagnostics.hasSubscribers
        ? tracedRedis(redis, "kv.get", () => redis.get(k(key)))
        : redis.get(k(key)),
    async set(key, value, opts) {
      if (beforeWrite) await beforeWrite(namespace, key);
      assertTtl("ttlSeconds", opts?.ttlSeconds);
      if (!isolationRedisDiagnostics.hasSubscribers)
        await redis.set(k(key), value, "EX", opts.ttlSeconds);
      else
        await tracedRedis(redis, "kv.set", () => redis.set(k(key), value, "EX", opts.ttlSeconds));
    },
    async del(key) {
      if (beforeWrite) await beforeWrite(namespace, key);
      if (!isolationRedisDiagnostics.hasSubscribers) await redis.del(k(key));
      else await tracedRedis(redis, "kv.del", () => redis.del(k(key)));
    },
    async incr(key, opts) {
      if (beforeWrite) await beforeWrite(namespace, key);
      assertTtl("ttlSeconds", opts?.ttlSeconds);
      if (!isolationRedisDiagnostics.hasSubscribers)
        return Number(await redis.eval(INCR_WITH_TTL, 1, k(key), opts.ttlSeconds));
      return Number(
        await tracedRedis(redis, "kv.incr", () =>
          redis.eval(INCR_WITH_TTL, 1, k(key), opts.ttlSeconds),
        ),
      );
    },
  };
}
