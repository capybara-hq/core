type OrgPrefix = readonly ["org", string];

/** Conversation, sidebar group, target, and draft-location keys under one org. */
export function orgConversationKeys(all: OrgPrefix) {
  return {
    draftLocation: (key: string, id: string) => [...all, "draftLocation", key, id] as const,
    /** The local agents (conversation targets) the person can start a conversation with. */
    conversationTargets: (): readonly unknown[] => [...all, "conversationTargets"],
    /** Every view of the sidebar's conversation groups (an invalidation prefix). */
    conversationGroupsAll: (): readonly unknown[] => [...all, "conversationGroups"],
    /** The sidebar's conversation groups of one view (`"default"`: what the layout reads). */
    conversationGroups: (view: string): readonly unknown[] => [...all, "conversationGroups", view],
    /** A page of a sidebar group or of groups past the first (More / More groups). */
    conversationGroupsMore: (kind: "rows" | "groups", params: string): readonly unknown[] => [
      ...all,
      "conversationGroups",
      "more",
      kind,
      params,
    ],
    /**
     * A page of my conversations by time (the drawer's recent list, the conversations page):
     * under the groups prefix, so every write that invalidates the sidebar refreshes it too.
     */
    conversationList: (params: string): readonly unknown[] => [
      ...all,
      "conversationGroups",
      "list",
      params,
    ],
    /** Every conversation's pieces of the org (a prefix: e.g. the owner views naming a root). */
    conversationsAll: (): readonly unknown[] => [...all, "conversation"],
    /** One conversation's pieces (its row, events and what lives outside the log). */
    conversation(id: string) {
      const c = [...all, "conversation", id] as const;
      return {
        all: c as readonly unknown[],
        row: (): readonly unknown[] => [...c, "row"],
        events: (): readonly unknown[] => [...c, "events"],
        externalReview: (
          seq: number,
          requestId: string,
          digest: string | null,
        ): readonly unknown[] => [...c, "externalReview", seq, requestId, digest],
        queue: (): readonly unknown[] => [...c, "queue"],
        files: (): readonly unknown[] => [...c, "files"],
        device: (): readonly unknown[] => [...c, "device"],
        /** The owner's authoritative effective permission profile (inherited for children). */
        permissions: (): readonly unknown[] => [...c, "permissions"],
        subagents: (): readonly unknown[] => [...c, "subagents"],
        /** The agent tree of a root conversation (the agent map). */
        agentTree: (): readonly unknown[] => [...c, "agentTree"],
        usage: (): readonly unknown[] => [...c, "usage"],
        /** The background tasks (also the prefix of their outputs: a change reads both). */
        background: (): readonly unknown[] => [...c, "background"],
        /** One background task's output tail. */
        backgroundOutput: (taskId: string): readonly unknown[] => [
          ...c,
          "background",
          taskId,
          "output",
        ],
        /** Every tool-info read of the conversation (an invalidation prefix). */
        toolInfoAll: (): readonly unknown[] => [...c, "toolInfo"],
        /** Tool info for `toolKeys`, sorted (the same set is one key whatever the order). */
        toolInfo: (toolKeys: readonly string[]): readonly unknown[] => [
          ...c,
          "toolInfo",
          [...toolKeys].sort(),
        ],
        /** A call's archived output: its size (`"size"`) or its text (`"text"`). */
        output: (outputId: string, part: "size" | "text"): readonly unknown[] => [
          ...c,
          "output",
          outputId,
          part,
        ],
        /** The shares of a file (every version of its source path) and the share policy. */
        fileShares: (fileId: string): readonly unknown[] => [...c, "fileShares", fileId],
        /** Every file's shares in the conversation (an invalidation prefix). */
        fileSharesAll: (): readonly unknown[] => [...c, "fileShares"],
        /** A file's extension previewers. */
        filePreviewers: (fileId: string): readonly unknown[] => [...c, "filePreviewers", fileId],
        /** A file's preview body by one previewer (`builtin` or `plugin/id`) and locale. */
        filePreview: (fileId: string, previewer: string, locale: string): readonly unknown[] => [
          ...c,
          "filePreview",
          fileId,
          previewer,
          locale,
        ],
      };
    },
  };
}
