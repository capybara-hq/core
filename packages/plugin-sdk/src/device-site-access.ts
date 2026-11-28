/** The action classes have separate approvals and site grants. */
export const SITE_ACCESS_ACTIONS = [
  "evaluate",
  "storage-read",
  "storage-clear",
  "permission-grant",
] as const;

export type SiteAccessAction = (typeof SITE_ACCESS_ACTIONS)[number];

/** A device service's request to act on a non-loopback site. */
export interface SiteAccessAsk {
  service: string;
  action: SiteAccessAction;
  /** The canonical HTTP(S) origin, including a non-default port, at most 300 characters. */
  origin: string;
  /** The script or the site data or permission in question, at most 20,000 characters. */
  detail: string;
}

/** Approval provided by the kernel to the same tool on its single re-run. */
export interface SiteAccessApproval {
  action: SiteAccessAction;
  origin: string;
  detailSha256: string;
  source: "human" | "review-model" | "full-access";
}

/** One live, person-approved site grant of this conversation's root and device service. */
export interface SiteGrantView {
  origin: string;
  action: SiteAccessAction;
  source: "human";
  /** ISO 8601 timestamp of the grant's expiry. */
  expiresAt: string;
}
