/**
 * A live install owns in-progress or applied setup effects. Failed and uninstalling records
 * are excluded from this set.
 */
export const LIVE_INSTALL_STATUSES = ["installing", "installed"] as const;
