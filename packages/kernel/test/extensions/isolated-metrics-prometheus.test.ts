import { metrics } from "@opentelemetry/api";
import { PrometheusExporter, PrometheusSerializer } from "@opentelemetry/exporter-prometheus";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  IsolationObserver,
  observeGrantEpochLag,
  recordInvalidOrgOverride,
} from "../../src/extensions/isolated/metrics.js";

/**
 * The isolation metrics as a Prometheus scrape sees them: the SDK exporter only replaces `.` and
 * appends `_total` to counters, so the instrument names must already carry their unit for the
 * series to match the isolation capacity spec's §7 names exactly.
 */

const exporter = new PrometheusExporter({ preventServerStart: true });
const provider = new MeterProvider({ readers: [exporter] });

beforeAll(() => {
  expect(metrics.setGlobalMeterProvider(provider)).toBe(true);
});
afterAll(async () => {
  metrics.disable();
  await provider.shutdown();
});

it("scrapes every isolation metric under its §7 name", async () => {
  const observer = new IsolationObserver("fixture", "a".repeat(64), () => "other");
  const call = { laneClass: "standard", mode: "org", role: "api", orgId: "org-a" } as const;
  observer.queued(call, 0.001, "fast");
  observer.pgAcquire(call, [0.004, 0.035]);
  observer.pgCancelUnconfirmed("tcp");
  observer.capacityOverrideReadFailed("timeout");
  observer.capacityOverrideReadFailed("error");
  recordInvalidOrgOverride("fixture");
  observer.overhead(call, 0.002, false);
  observer.laneStarted(call, "demand", 0.5);
  observer.laneExited(call, "idle_reap");
  observer.laneStartFailed(call, "engine_capacity");
  observer.coldWait(call);
  observer.credentialResponseRewrite(call);
  observer.rejected(call, "queue_full");
  observer.rejected(call, "preflight_limit", "principal", "timeout");
  observer.rejected(call, "preflight_limit", "org", "full");
  observer.searchLogSuppressed(call);
  observer.searchLogSuppressed(call);
  observer.streamOpened(call, "net");
  observer.streamFrame(call, "net");
  const stopLanes = observer.observeLanes(() => [
    { ...call, state: "busy", calls: 1, capacity: 8 },
  ]);
  const stopLag = observeGrantEpochLag(() => 0.4);
  try {
    const { resourceMetrics } = await exporter.collect();
    const text = new PrometheusSerializer().serialize(resourceMetrics);
    const refusals = text
      .split("\n")
      .filter((line) => line.startsWith("capybara_isolation_rejections_total{"));
    expect(refusals).toHaveLength(3);
    for (const [limit, cause] of [
      ["principal", "timeout"],
      ["org", "full"],
    ]) {
      const row = refusals.find((line) => line.includes(`limit="${limit}"`));
      expect(row).toContain('reason="preflight_limit"');
      expect(row).toContain(`cause="${cause}"`);
    }
    expect(refusals.find((line) => line.includes('reason="queue_full"'))).not.toContain("cause=");
    const names = new Set(
      text
        .split("\n")
        .filter((line) => line.startsWith("# TYPE "))
        .map((line) => line.split(" ")[2]),
    );
    expect([...names].filter((name) => name?.startsWith("capybara_isolation_")).sort()).toEqual([
      "capybara_isolation_call_overhead_seconds",
      "capybara_isolation_capacity_override_read_failures_total",
      "capybara_isolation_cold_wait_total",
      "capybara_isolation_credential_response_rewrites_total",
      "capybara_isolation_grant_epoch_lag_seconds",
      "capybara_isolation_invalid_org_overrides_total",
      "capybara_isolation_lane_exits_total",
      "capybara_isolation_lane_start_failures_total",
      "capybara_isolation_lane_start_seconds",
      "capybara_isolation_lane_starts_total",
      "capybara_isolation_lane_utilization",
      "capybara_isolation_lanes",
      "capybara_isolation_pg_acquire_seconds",
      "capybara_isolation_pg_cancel_unconfirmed_total",
      "capybara_isolation_queue_seconds",
      "capybara_isolation_rejections_total",
      "capybara_isolation_search_logs_suppressed_total",
      "capybara_isolation_stream_frames_total",
      "capybara_isolation_streams",
    ]);
    expect(text).toMatch(
      /capybara_isolation_search_logs_suppressed_total\{[^}]*plugin="fixture"[^}]*\} 2/,
    );
    const invalid = text
      .split("\n")
      .find((line) => line.startsWith("capybara_isolation_invalid_org_overrides_total{"));
    expect(invalid).toMatch(/plugin="fixture".*} 1$/);
    expect(invalid).not.toContain("org=");
    const failures = text
      .split("\n")
      .filter((line) =>
        line.startsWith("capybara_isolation_capacity_override_read_failures_total{"),
      );
    expect(failures).toHaveLength(2);
    for (const reason of ["error", "timeout"]) {
      const line = failures.find((row) => row.includes(`reason="${reason}"`));
      expect(line).toMatch(/plugin="fixture".*} 1$/);
      expect(line).not.toMatch(/org=|revision=/);
    }
    expect(text).toContain('capybara_isolation_queue_seconds_bucket{plugin="fixture"');
    expect(text).toContain('admission_path="fast"');
    expect(text).toMatch(/capybara_isolation_pg_acquire_seconds_count\{[^}]*\} 2/);
    const cancels = text
      .split("\n")
      .find((line) => line.startsWith("capybara_isolation_pg_cancel_unconfirmed_total{"));
    expect(cancels).toMatch(/plugin="fixture".*transport="tcp".*} 1$/);
    expect(cancels).not.toContain("org=");
    expect(text).toMatch(/capybara_isolation_lane_exits_total\{[^}]*reason="idle_reap"[^}]*\} 1/);
  } finally {
    stopLanes();
    stopLag();
  }
});
