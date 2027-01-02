import type { ReactNode } from "react";
import type { ThreadHistoryProps } from "../../conversation/thread-history";
import type { TitleBarProps } from "../../conversation/title-bar";

export type ConversationPageProps = {
  /** The workspace supplies its own title bar. */
  workspace?: boolean;
  titleBar: TitleBarProps;
  /**
   * A new conversation (nothing created yet; spec §5.4, agent profile design §4): top to bottom
   * the greeting (else the agent's name and description), the agents row and the composer (the
   * selected agent's quick actions stay in flow on compact). The complete group can scroll when
   * the keyboard or a long draft leaves too little room to center it.
   */
  newConversation?: {
    /** Disable the built-in lake for theme plugins, including palette-only themes. */
    scene?: boolean;
    agentName?: string;
    description?: string;
    /** `Greeting` (§6.16.25); replaces the name and description. */
    greeting?: ReactNode;
    /** `AgentRow` (§6.16.26), under the greeting. */
    agents?: ReactNode;
    /**
     * `QuickActionList` (§6.16.27): the selected agent's quick actions listed between the agents
     * row and the composer, below 600 only (a phone, where the composer has no `zap` button);
     * 600 and up the composer's `zap` menu offers them. Absent when the agent has none.
     */
    quickActions?: ReactNode;
  };
  /** The thread; it follows the bottom while the reader is at the bottom. */
  thread?: ReactNode;
  /** Plain display text and the conversation-scoped data-prompt-key of its original row. */
  latestPrompt?: { key: string; text: string };
  /**
   * The thread's top edge while its history loads in pages (`ThreadHistory`, §5.4 "Thread
   * scrolling"): above the thread, absent when the whole history is shown without paging.
   */
  history?: ThreadHistoryProps;
  /**
   * The working line (§6.16.24) after the thread, where the run's first output will appear. The
   * page decides when (from the log and its pending messages); at most one per conversation.
   */
  working?: boolean;
  /** The queued messages (§6.16.14), after the thread and the working line. */
  queue?: ReactNode;
  /**
   * The composer. A function receives `{ sendDisabled }`, true while the thread loads: the
   * composer stays mounted and editable, and only sending is blocked (pass it to the composer's
   * `send.disabled`).
   */
  composer: ReactNode | ((state: { sendDisabled: boolean }) => ReactNode);
  /**
   * The run state in words (idle / running / waiting / stopped / failed), announced politely: a
   * visually hidden `role="status"` in the middle column, the page's one live status (the thread
   * itself announces messages). None on a new conversation.
   */
  announce?: string;
  /** Shown when `right` is "properties". */
  properties?: ReactNode;
  /** Shown when `right` is "panel". */
  panel?: ReactNode;
  right: "none" | "properties" | "panel";
  onCloseRight(): void;
  /**
   * The open right panel is maximised inside the page (spec §6.16.18): it takes the content area
   * under the title bar (the thread, the composer and the properties give way; the app sidebar
   * and the title bar stay), in either layout. Its full-screen button then reads
   * "Exit full screen", and Esc asks `onRightFullChange(false)`. Only with
   * `right="panel"`.
   */
  rightFull?: boolean;
  onRightFullChange?(full: boolean): void;
  /**
   * The right area as a sheet ("sheet") or beside the thread ("inline"); "auto" (default) follows
   * the window: a sheet below 1280.
   */
  layout?: "auto" | "sheet" | "inline";
  /**
   * Parts whose data is on the way (spec §5.4, §7.1). `thread`: three placeholder turns in the
   * thread column; the composer stays real and editable, only sending is blocked (see `composer`).
   * `title`: a bar in the title's place (the path and every icon stay real). `rightArea` (`true`,
   * or `{ title }`, the open panel's title): the open right area draws its own loading state (the
   * right panel's `loading`, or one loading Context section) instead of `panel` / `properties`; a closed area stays closed. One announcement
   * for all of it. `agents` (a new conversation only): `AgentRowLoading` in the row's place.
   */
  loading?: {
    thread?: boolean;
    title?: boolean;
    rightArea?: boolean | { title?: string };
    /** A new conversation's agents are on the way: the row draws its placeholder chips. */
    agents?: boolean;
  };
  /** The reference set only: the sheet drawn in its positioned box, not over the window. */
  reference?: boolean;
};
