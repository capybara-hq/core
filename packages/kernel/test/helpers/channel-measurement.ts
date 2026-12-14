import { appendFileSync } from "node:fs";

/** Only the manual isolation-load run collects these numeric measurements. */
export function recordChannelMeasurement(name: string, values: Record<string, unknown>) {
  const path = process.env.CAPYBARA_TEST_CHANNEL_REPORT;
  if (path) appendFileSync(path, `${JSON.stringify({ name, ...values })}\n`);
}
