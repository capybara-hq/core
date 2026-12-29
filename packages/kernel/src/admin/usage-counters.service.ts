import {
  USAGE_COUNTER_EXTENSION_POINT,
  type UsageCounterDay,
  type UsageCounterObservation,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ApiError } from "../errors.js";
import { enabledExtensionsQuery } from "../extensions/enabled.js";
import { COUNTER_READ_TIMEOUT_MS, counterCodec } from "../extensions/isolated/codecs/counter.js";
import { isIsolatedPoint, isolatedCallBudget } from "../extensions/isolated/cold-start.js";
import { isolatedFailureFields } from "../extensions/isolated/failure-fields.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import { ExtensionPointServing } from "../extensions/point-serving.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "../extensions/registry.js";
import {
  isUsageCounterProvider,
  readCounterObservations,
} from "../extensions/usage-counter-observations.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { runOutsideTransaction } from "../infra/database/transaction-host.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import { untilAborted } from "../until-aborted.js";
import { addDays, dateIn, USAGE_WINDOW_DAYS } from "./usage.service.js";

const MAX_SOURCES = 16;
const CONCURRENT_SOURCES = 4;
/** Per source: one slow or failing provider never holds or fails the report. */
const SOURCE_TIMEOUT_MS = COUNTER_READ_TIMEOUT_MS;
/**
 * An isolated source answers `configured()` and the read as two isolated calls, each with its own
 * method limit from its ready lane; its lane may have to start once (`isolatedCallBudget`). The
 * in-process budget alone ({@link SOURCE_TIMEOUT_MS}) left the read only what the first call's lane
 * start and `configured()` had not used (#1519: `timed_out` on a slow cold start).
 */
const ISOLATED_SOURCE_METHODS_MS =
  counterCodec.methods.configured.maxTimeoutMs +
  counterCodec.methods.readUsageCounters.maxTimeoutMs;

export interface UsageCounterSource {
  extension: string;
  status: "ready" | "empty" | "unavailable" | "unsupported" | "invalid" | "timed_out";
  latestObservationAt: string | null;
  observations: UsageCounterObservation[];
}

export interface UsageCounterReport {
  orgId: string;
  tz: string;
  days: UsageCounterDay[];
  computedAt: string;
  omittedSources: string[];
  sources: UsageCounterSource[];
}

@Injectable()
export class UsageCountersService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionPointServing) private readonly serving: ExtensionPointServing,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
  ) {}

  read(orgId: string, tz: string): Promise<UsageCounterReport> {
    return runOutsideTransaction(() => withOrgScope(orgId, () => this.readOrg(orgId, tz)));
  }

  private async readOrg(orgId: string, tz: string): Promise<UsageCounterReport> {
    const db = this.kdb.db;
    const org = await db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (org === undefined) throw new ApiError("org.not_found", "Organization not found");

    const zone = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
    const today = dateIn(zone, Date.now());
    const first = addDays(today, 1 - USAGE_WINDOW_DAYS);
    const { rows } = await sql<{ day: string; from: Date; to: Date }>`
      SELECT to_char(day, 'YYYY-MM-DD') AS day,
        day AT TIME ZONE ${zone} AS "from",
        (day + interval '1 day') AT TIME ZONE ${zone} AS "to"
      FROM generate_series(${first}::date::timestamp, ${today}::date::timestamp, interval '1 day') AS day
      ORDER BY day
    `.execute(db);
    const days = rows.map((d) => ({
      day: d.day,
      from: d.from.toISOString(),
      to: d.to.toISOString(),
    }));

    const registered = new Map<string, ExtensionPointEntry>();
    for (const entry of this.registry.list("counter")) {
      if (entry.capability === USAGE_COUNTER_EXTENSION_POINT) {
        registered.set(entry.plugin, entry);
      }
    }
    const enabledRows = registered.size
      ? await db
          .selectFrom(enabledExtensionsQuery(db, orgId).as("enabled"))
          .select("enabled.plugin")
          .where("enabled.plugin", "in", [...registered.keys()])
          .execute()
      : [];
    const enabledNames = new Set(enabledRows.map(({ plugin }) => plugin));
    const enabled = [...registered.values()]
      .filter(({ plugin }) => enabledNames.has(plugin))
      .sort((a, b) => a.plugin.localeCompare(b.plugin, "en"));
    const capped = enabled.slice(0, MAX_SOURCES);
    const sources: UsageCounterSource[] = [];
    for (let i = 0; i < capped.length; i += CONCURRENT_SOURCES) {
      const batch = capped.slice(i, i + CONCURRENT_SOURCES);
      sources.push(
        ...(await Promise.all(batch.map((entry) => this.readSource(orgId, zone, days, entry)))),
      );
    }
    return {
      orgId,
      tz: zone,
      days,
      computedAt: new Date().toISOString(),
      omittedSources: enabled.slice(MAX_SOURCES).map(({ plugin }) => plugin),
      sources,
    };
  }

  private async readSource(
    orgId: string,
    tz: string,
    days: readonly UsageCounterDay[],
    entry: ExtensionPointEntry,
  ): Promise<UsageCounterSource> {
    const { plugin: extension, impl, inflight } = entry;
    const absent = (status: UsageCounterSource["status"]): UsageCounterSource => ({
      extension,
      status,
      latestObservationAt: null,
      observations: [],
    });
    // the source's configured() and read; an isolated source's first call may start its lane
    const isolated = isIsolatedPoint(impl);
    const budgetMs = isolated
      ? isolatedCallBudget(impl, ISOLATED_SOURCE_METHODS_MS)
      : SOURCE_TIMEOUT_MS;
    const bounded = linkSignals([]);
    bounded.deadline(budgetMs);
    const { signal } = bounded;
    const startedAt = performance.now();
    let stage: "configured" | "read" = "configured";
    try {
      if (!isUsageCounterProvider(impl)) return absent("unsupported");
      const source = await untilAborted(
        this.serving.evaluate(orgId, "counter", extension, impl, new Set()),
        signal,
      );
      if (!source) return absent("unavailable");
      signal.throwIfAborted();
      stage = "read";
      const result = await untilAborted(
        inflight.run(signal, (callSignal) =>
          impl.readUsageCounters({
            orgId,
            tz,
            days: structuredClone(days),
            config: source.config,
            signal: callSignal,
          }),
        ),
        signal,
      );
      const observations = readCounterObservations(result, days, Date.now());
      if (observations === null) {
        this.log.warn("usage counter source returned invalid observations; it is left out", {
          orgId,
          extension,
        });
        return absent("invalid");
      }
      if (observations.length === 0) return absent("empty");
      const latestObservationAt = observations.reduce(
        (latest, row) => (row.observedAt > latest ? row.observedAt : latest),
        "",
      );
      return { extension, status: "ready", latestObservationAt, observations };
    } catch (err) {
      // a provider error drops this one source; the report and the other sources stand
      let status: "timed_out" | "invalid" | "unavailable";
      if (signal.aborted) {
        status = "timed_out";
      } else if (err instanceof IsolatedRpcError && err.code === "invalid") {
        status = "invalid";
      } else {
        status = "unavailable";
      }
      // the class and closed code only: an in-process provider's message may carry what it read
      this.log.warn("usage counter source failed; it is left out", {
        orgId,
        extension,
        status,
        error: err instanceof Error ? err.name : typeof err,
        ...(err instanceof IsolatedRpcError && { code: err.code }),
        // an isolated source: the closed code (`caller_timeout` when this budget ran out, else
        // the isolated call's own: `deadline`, with `lane_cold_start` when it never reached a
        // ready lane), the elapsed time, the budget and the call it was in
        ...(isolated && {
          ...isolatedFailureFields(err, startedAt, { callerTimedOut: signal.aborted }),
          budgetMs,
          stage,
        }),
      });
      return absent(status);
    } finally {
      bounded.dispose();
    }
  }
}
