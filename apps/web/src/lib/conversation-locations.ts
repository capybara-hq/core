import type {
  ConversationAgent,
  ConversationListRow,
  ExternalConversationView,
} from "./conversations";

export type LocationRef = { locationKey: string; conversationId: string };

/** Explicit and inherited projects both pin the exact directory for the first send. */
export interface FirstMessageLocation {
  deviceId?: string;
  project?: string;
  projectBinding?: string;
  locationRef?: LocationRef;
}

export type ConversationFacet =
  | { kind: "agent"; agent: ConversationAgent }
  | ({ kind: "target" } & LocationDevice &
      Pick<ExternalConversationView, "extension" | "targetKey" | "label" | "icon">);

/** Only first pages can request totals and history chips. */
export interface ConversationListPage {
  facets?: ConversationFacet[];
  conversations: ConversationListRow[];
  next: string | null;
  total?: number;
  cursorMissing?: true;
}

export type LocationDevice = {
  deviceId: string;
  deviceName: string | null;
  deviceAvailable: boolean;
};

export interface ConversationGroup {
  /** All matching rows, including those outside the current page. */
  pendingActions?: ConversationListRow["pendingActions"];
  /**
   * Earliest expiry among the owner's live local start reviews across all matching rows.
   * Independent of pendingActions. This display hint grants no authority.
   */
  localStartReview?: ConversationListRow["localStartReview"];
  key: string;
  location:
    | { kind: "unbound" }
    | (LocationDevice & { kind: "device" })
    | (LocationDevice & { kind: "project"; project: { name: string; path: string } });
  total: number;
  canNew: boolean;
  latestAt: string;
  conversations: ConversationListRow[];
  more: boolean;
  /** The location's row cursor, distinct from the page's group cursor. */
  next: string | null;
}

/** A page of grouped conversations in the current view. */
export interface ConversationGroupsPage {
  groups: ConversationGroup[];
  next: string | null;
  archivedCount: number;
  recentAgentIds: string[];
  cursorMissing?: true;
}
