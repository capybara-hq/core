/**
 * Whether tracing is on: an OTLP endpoint is set (`OTEL_EXPORTER_OTLP_ENDPOINT` or
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) and neither the SDK nor trace export is disabled. Standard OTel
 * variables only: tracing starts before the kernel config is read.
 */
export function tracingEnabled(env: NodeJS.ProcessEnv): boolean {
  if (
    env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true" ||
    env.OTEL_TRACES_EXPORTER?.trim() === "none"
  )
    return false;
  const set = (v: string | undefined) => v !== undefined && v.trim() !== "";
  return set(env.OTEL_EXPORTER_OTLP_ENDPOINT) || set(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
}

/** Metrics opt in separately, even on a process that exports no spans. */
export function metricsEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return false;
  const exporters = env.OTEL_METRICS_EXPORTER?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return exporters?.length
    ? !exporters.includes("none")
    : Boolean(env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim());
}
