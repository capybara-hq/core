import type { RecordV1, Report } from "./contract.ts";
import { plan } from "./report/plan.ts";
import { punctuality } from "./report/stats.ts";
import { summarize } from "./report/summarize.ts";
import type { Manifest } from "./trace.ts";

export { plan, punctuality, summarize };

export function evaluate(manifest: Manifest, records: Iterable<RecordV1 | null>): Report {
  return summarize(manifest, records);
}
