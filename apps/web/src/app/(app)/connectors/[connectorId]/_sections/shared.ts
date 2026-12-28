import type {
  ConnectorDetail,
  ConnectorTool,
  UpdateConnectorInput,
} from "../../../../../lib/connectors";

export const TABS = ["tools", "review", "credentials", "settings"] as const;

/** The tabs, and the Setup guide tab for org admins on a connector whose template has a setup guide. */
export type Tab = (typeof TABS)[number] | "guide";

export const isTab = (v: string | undefined): v is Tab =>
  v === "guide" || (TABS as readonly string[]).includes(v ?? "");

/** Saves a change to the connector; resolves with the connector the kernel answered. */
export type Update = (input: UpdateConnectorInput) => Promise<ConnectorDetail>;

/**
 * A tool never reviewed and disabled (a rejected new tool): it cannot be switched on in the tools
 * tab, only approved in the review tab.
 */
export const neverReviewedDisabled = (x: ConnectorTool) =>
  x.status === "disabled" && x.reviewedAt === null && x.missing !== true && x.issue === null;

/**
 * The tools the review tab lists: pending review, with a new definition to review (including one
 * disabled as non-compliant, which can only be rejected), and rejected new tools (still approvable).
 */
export const reviewable = (x: ConnectorTool) =>
  x.missing !== true &&
  (x.status === "pending_review" || (x.pending ?? null) !== null || neverReviewedDisabled(x));

/**
 * The tab's count (drift detection): tools pending review, plus those disabled with a new definition
 * to review (e.g. a non-compliant one), which only the review tab resolves: admins must notice them.
 */
export const reviewCount = (app: ConnectorDetail) =>
  app.tools.filter(
    (x) =>
      x.status === "pending_review" ||
      (x.status === "disabled" && x.missing !== true && (x.pending ?? null) !== null),
  ).length;
