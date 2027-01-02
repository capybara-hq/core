import { createContext, type ReactNode } from "react";
import type { FailedRun, TimelineEntry } from "../../../lib/timeline";
import type { PendingSend } from "../PendingBubbles";

export const WorkspaceActions = createContext<{
  conversationId: string;
  blocked: boolean;
  pending: readonly PendingSend[];
  /** Event sequence of the committed answer displaying the handoff, by run. */
  handoffAnswers: ReadonlyMap<string, number>;
  afterReply(seq: number): ReactNode;
  afterUser(e: Extract<TimelineEntry, { kind: "user" }>): ReactNode;
  retry(run: FailedRun): void;
} | null>(null);
