import { metrics, trace } from "@opentelemetry/api";
import { startTracing } from "../../src/tracing.js";

const sdk = await startTracing({ env: process.env, roles: ["worker"] });
metrics.getMeter("capybara.kernel").createCounter("capybara.test.probe").add(1);
const span = trace.getTracer("capybara").startSpan("disabled-span");
if (span.isRecording()) throw new Error("Metrics-only bootstrap activated tracing");
span.end();
await sdk.shutdown();
