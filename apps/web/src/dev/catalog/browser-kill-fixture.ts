import type { BrowserKillReport } from "../../lib/browser-kill";

export const browserKillSummary = {
  id: "307e6395-11ec-4a54-9cd5-16f1180d0fe4",
  plugin: "polaris-models",
  version: "1.2.0",
  sha512: "a".repeat(128),
  generation: 4,
  builds: ["d".repeat(64)],
  suspectedCompromise: true,
  windowStart: "2026-12-08T01:15:00Z",
  windowEnd: "2026-12-08T02:42:00Z",
  computedAt: "2026-12-08T02:43:00Z",
};

export const browserKillReport: BrowserKillReport = {
  ...browserKillSummary,
  affectedOrgIds: ["o1"],
  people: [
    { accountId: "loaded-person", name: "Ada Lin", evidence: "loaded" },
    { accountId: "active-person", name: "Ken Chen", evidence: "active" },
  ],
  tokens: [{ id: "token-073fc08d", accountId: "loaded-person" }],
  appSessions: [{ id: "session-184b722f", accountId: "active-person" }],
  shares: [
    { id: "share-36b70d21", accountId: "loaded-person", orgId: "o1", name: "Q4 design notes" },
  ],
  auditEvents: [{ id: "4821", accountId: "active-person", orgId: "o1" }],
};
