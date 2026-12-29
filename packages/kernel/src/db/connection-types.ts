/**
 * `channel_connections.guide_ack` (0099) and `connectors.guide_ack` (0106): the setup guide a
 * target was set up with; `hash` is the v2 drift hash (`setupGuideHash`, admin audience) of
 * `mode` (null for a place without modes).
 */
export interface GuideAckJson {
  guideId: string;
  version: string;
  hash: string;
  mode: string | null;
}

export interface ConsumedEvents {
  count: number;
  lastSeen: string;
  reason: string;
  degraded: boolean;
  history: { messageId: string; reason: string; time: string }[];
}

/** The counts of the last directory sync run (`directory_sync_state.last_counts`). */
export interface DirectorySyncCountsJson {
  added: number;
  removed: number;
  failed: number;
  total: number;
  skippedLastOwner: number;
}
