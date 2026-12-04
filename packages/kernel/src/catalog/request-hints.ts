import type { HintPublisher } from "../invalidation/audiences.js";
import {
  acctTopic,
  type InvalidationTopic,
  orgRoleTopic,
  PLATFORM_ADMINS_TOPIC,
} from "../invalidation/hints.js";
import { readEnableDetail } from "./enable-targets.js";

/** The catalog request kinds the super admin decides (their rows are the platform inbox's too). */
export const DEPLOYMENT_KINDS = ["access", "import"] as const;

/** The columns of a catalog request row its hint audience comes from (no extra query). */
export interface RequestHintRow {
  org_id: string;
  requested_by: string | null;
  kind: string;
  /** An enable request's detail names its followers (other kinds: ignored). */
  detail?: unknown;
}

/**
 * Publishes `requests` after the commit for written catalog request rows (account invalidation
 * stream spec §4): to each row's requester and followers and to the admins and owners of each
 * row's org, in one publish; a row the super admin decides (`access`, `import`) also publishes
 * `platform-inbox` to the super admins. `extraAccounts`: accounts the write concerns that the
 * rows do not name (a follower dropped from a row). Nothing for no rows.
 */
export function publishRequestHints(
  hints: HintPublisher,
  rows: readonly RequestHintRow[],
  extraAccounts: readonly string[] = [],
): void {
  if (rows.length === 0 && extraAccounts.length === 0) return;
  const topics = new Set<InvalidationTopic>();
  let platform = false;
  for (const r of rows) {
    topics.add(orgRoleTopic(r.org_id, "admin"));
    if (r.requested_by !== null) topics.add(acctTopic(r.requested_by));
    if (r.kind === "enable") {
      for (const f of readEnableDetail(r.detail)?.followers ?? []) {
        topics.add(acctTopic(f.accountId));
      }
    }
    if ((DEPLOYMENT_KINDS as readonly string[]).includes(r.kind)) platform = true;
  }
  for (const a of extraAccounts) topics.add(acctTopic(a));
  hints.publishAfterCommit([...topics], { kind: "requests" });
  if (platform) hints.publishAfterCommit([PLATFORM_ADMINS_TOPIC], { kind: "platform-inbox" });
}
