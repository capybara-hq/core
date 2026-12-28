/** `conversations.external` (0227): the `conversation-target@1` target of an external conversation. */
export interface ExternalRef {
  /** Validated plugin icon key at creation. Older rows have no icon. */
  iconKey?: string;
  launch?: import("@capybara-hq/plugin-sdk").TargetLaunch;
  /** The extension that provides the target. */
  extension: string;
  targetKey: string;
  /** The target's label as written at creation. */
  label: string;
  /** The options chosen for the start on the new conversation page (absent: none recorded). */
  options?: { model?: string; effort?: string; mode?: string };
}

/** Private identifiers for the initial local exchange, pinned to its launch at dispatch. */
export interface LocalTitleCandidate {
  /** Only fresh conversations created after the worker rollout may enter a title job. */
  rollout?: "first_exchange";
  completion?: { terminalSeq: number; messageIds: string[] };
  accountId: string;
  deviceId: string;
  modeId: string;
  turnId: string;
  binding?: {
    decisionId: string;
    bindingId: string;
    treeId: string;
    placementId: string;
  };
}
