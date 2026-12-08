import type { KernelConfig } from "@capybara-hq/kernel";
import { Redis } from "ioredis";
import pg from "pg";
import type { Phase } from "./process-metrics.js";
import type { ServiceProbe } from "./resource-diagnostics.js";

/** Independent, low-rate probes of the arm's Redis and PostgreSQL from this replica. */
export function serviceProbes(config: KernelConfig) {
  const redis = new Redis(config.redis.url, {
    lazyConnect: true,
    connectTimeout: 1_500,
    commandTimeout: 1_500,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
  });
  redis.on("error", () => {});
  const postgres = new pg.Client({
    connectionString: config.db.url,
    application_name: "isolation-load-probe",
    connectionTimeoutMillis: 1_500,
    query_timeout: 1_500,
  });
  postgres.on("error", () => {});
  const connected = Promise.allSettled([redis.connect(), postgres.connect()]);
  const probes: ServiceProbe[] = [];
  let phase: Phase | null = null;
  let active: Promise<void> | undefined;
  let stopping = false;
  async function probe(
    current: Phase,
    service: ServiceProbe["service"],
    run: () => Promise<unknown>,
  ) {
    const started = performance.now();
    const latencyMs = await Promise.resolve()
      .then(run)
      .then(
        () => performance.now() - started,
        () => null,
      );
    probes.push({ phase: current, service, latencyMs });
  }
  const timer = setInterval(() => {
    if (!phase || active || stopping) return;
    const current = phase;
    active = connected
      .then(async ([cache, database]) => {
        await Promise.all([
          probe(current, "redis", () =>
            cache.status === "fulfilled" ? redis.ping() : Promise.reject(cache.reason),
          ),
          probe(current, "postgres", () =>
            database.status === "fulfilled"
              ? postgres.query("SELECT 1")
              : Promise.reject(database.reason),
          ),
        ]);
      })
      .finally(() => {
        active = undefined;
      });
  }, 1_000).unref();

  return {
    setPhase(next: Phase | null) {
      phase = next;
    },
    async samples() {
      await active;
      return probes;
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      await active;
      redis.disconnect();
      await postgres.end().catch(() => {});
    },
  };
}
