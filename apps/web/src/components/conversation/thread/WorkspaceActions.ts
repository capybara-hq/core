import { createContext, type ReactNode } from "react";
import type { FailedRun, TimelineEntry } from "../../../lib/timeline";
import type { PendingSend } from "../PendingBubbles";

export const WorkspaceActions = createContext<{
  conversationId: string;
  blocked: boolean;
  pending: readonly PendingSend[];
  afterReply(seq: number): ReactNode;
  afterUser(e: Extract<TimelineEntry, { kind: "user" }>): ReactNode;
  retry(run: FailedRun): void;
} | null>(null);
