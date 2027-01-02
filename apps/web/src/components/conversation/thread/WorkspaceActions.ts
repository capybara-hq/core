import { createContext, type ReactNode } from "react";
import type { FailedRun, TimelineEntry } from "../../../lib/timeline";

export const WorkspaceActions = createContext<{
  conversationId: string;
  afterUser(e: Extract<TimelineEntry, { kind: "user" }>): ReactNode;
  retry(run: FailedRun): void;
} | null>(null);
