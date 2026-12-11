import { cpus, release, totalmem, type } from "node:os";
import pg from "pg";
import { withRedis } from "../containers.js";

/**
 * The run's hardware and services (capacity spec §8): every capacity result names the host it
 * was measured on, and only a reference-class host fills the reference row of the sizing table.
 */

/** The reference class: a typical production host (capacity spec §8). */
export const REFERENCE_CLASS = { cpus: 4, memoryGiB: 16 } as const;
const GIB = 1024 ** 3;

/** Whether a host is within 10% of the reference class on both vCPU and memory. */
export function referenceClass(host: { cpus: number; memoryBytes: number }): boolean {
  const within = (value: number, target: number) => Math.abs(value - target) <= target * 0.1;
  return (
    within(host.cpus, REFERENCE_CLASS.cpus) &&
    within(host.memoryBytes / GIB, REFERENCE_CLASS.memoryGiB)
  );
}

export interface ServiceDescription {
  postgres?: { version: string; maxConnections: string; sharedBuffers: string };
  redis?: { version: string };
}

/** The PostgreSQL and Redis versions and limits the run used; a failed read leaves a field out. */
export async function describeServices(
  postgresUrl: string,
  redisUrl: string,
): Promise<ServiceDescription> {
  const services: ServiceDescription = {};
  const client = new pg.Client({ connectionString: postgresUrl, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const show = async (name: string) =>
      String(((await client.query(`SHOW ${name}`)).rows[0] as Record<string, unknown>)[name]);
    services.postgres = {
      version: await show("server_version"),
      maxConnections: await show("max_connections"),
      sharedBuffers: await show("shared_buffers"),
    };
  } catch {
    // Not available: the report says so.
  } finally {
    await client.end().catch(() => {});
  }
  try {
    const info = await withRedis(redisUrl, (redis) => redis.info("server"));
    const version = /redis_version:(\S+)/.exec(info)?.[1] ?? /valkey_version:(\S+)/.exec(info)?.[1];
    if (version) services.redis = { version };
  } catch {
    // Not available.
  }
  return services;
}

/** The kernel and sandbox host: OS, vCPU, memory and whether it is reference class. */
export function describeHost() {
  const host = { cpus: cpus().length, memoryBytes: totalmem() };
  return { os: `${type()} ${release()}`, ...host, referenceClass: referenceClass(host) };
}
