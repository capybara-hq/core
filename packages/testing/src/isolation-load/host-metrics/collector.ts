import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  DataPointType,
  InstrumentType,
  MeterProvider,
  MetricReader,
} from "@opentelemetry/sdk-metrics";
import { decodeModelPool } from "./model-pool.js";
import type { HostSnapshot, MetricPoint } from "./types.js";

/**
 * Replicas install independent in-memory OpenTelemetry readers. The driver samples all of them
 * together. The report takes counter and histogram differences within the steady window and
 * reports the gauges collected inside it.
 */

class InMemoryReader extends MetricReader {
  // Cumulative collection retains vanished attribute sets, counting a lane in both its
  // previous and current states. Only observable gauges describe the current snapshot.
  override selectAggregationTemporality(type: InstrumentType): AggregationTemporality {
    return type === InstrumentType.OBSERVABLE_GAUGE
      ? AggregationTemporality.DELTA
      : super.selectAggregationTemporality(type);
  }

  protected async onShutdown(): Promise<void> {}
  protected async onForceFlush(): Promise<void> {}
}

/** Auto is a policy. Only positive lane gauges show the actual classes each plugin received. */
export function observedServingClasses(snapshots: readonly HostSnapshot[]) {
  const classes = new Map<string, Set<string>>();
  for (const { points } of snapshots) {
    for (const { name, attributes, value } of points) {
      if (name !== "capybara.isolation.lanes" || typeof value !== "number" || !(value > 0))
        continue;
      const { plugin, lane_class: lane } = attributes;
      if (!plugin || (lane !== "standard" && lane !== "stream")) continue;
      const seen = classes.get(plugin) ?? new Set<string>();
      seen.add(lane);
      classes.set(plugin, seen);
    }
  }
  return Object.fromEntries(Array.from(classes, ([plugin, seen]) => [plugin, [...seen].sort()]));
}

let installed: { reader: InMemoryReader } | undefined;

/** Installs the in-memory reader as the global meter provider, once per process. */
export function installHostMetrics(modelPlugin?: string): { collect(): Promise<MetricPoint[]> } {
  if (!installed) {
    const reader = new InMemoryReader();
    const provider = new MeterProvider({ readers: [reader] });
    if (!metrics.setGlobalMeterProvider(provider)) {
      throw new Error("Another OpenTelemetry meter provider is already installed");
    }
    installed = { reader };
  }
  const { reader } = installed;
  return {
    async collect() {
      const { resourceMetrics, errors } = await reader.collect();
      const out: MetricPoint[] =
        modelPlugin === undefined
          ? []
          : decodeModelPool({ scopeMetrics: resourceMetrics.scopeMetrics, errors }, modelPlugin);
      for (const scope of resourceMetrics.scopeMetrics) {
        for (const metric of scope.metrics) {
          if (!metric.descriptor.name.startsWith("capybara.isolation.")) continue;
          for (const point of metric.dataPoints) {
            const attributes = Object.fromEntries(
              Object.entries(point.attributes).map(([key, value]) => [key, String(value)]),
            );
            if (metric.dataPointType === DataPointType.HISTOGRAM) {
              const value = point.value as {
                count: number;
                sum?: number;
                max?: number;
                buckets: { boundaries: number[]; counts: number[] };
              };
              out.push({
                name: metric.descriptor.name,
                attributes,
                value: {
                  count: value.count,
                  sum: value.sum ?? 0,
                  boundaries: value.buckets.boundaries,
                  counts: value.buckets.counts,
                  max: value.max,
                },
              });
            } else {
              out.push({ name: metric.descriptor.name, attributes, value: point.value as number });
            }
          }
        }
      }
      return out;
    },
  };
}
