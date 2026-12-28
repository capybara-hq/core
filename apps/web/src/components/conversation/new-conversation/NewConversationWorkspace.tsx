"use client";

import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { setupReady } from "../../../lib/agents";
import { readinessQuery } from "../../../lib/query/shell";
import { useWorkspace } from "../../../lib/query/workspace";
import { NoAccess } from "../../NoAccess";

/** The new composer belongs to the current workspace and only mounts once the org can run. */
export function NewConversationWorkspace({ children }: { children: (orgId: string) => ReactNode }) {
  const ws = useWorkspace({ setup: "home" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <ReadyConversation key={ws.orgId} orgId={ws.orgId}>
      {children}
    </ReadyConversation>
  );
}

function ReadyConversation({
  orgId,
  children,
}: {
  orgId: string;
  children: (orgId: string) => ReactNode;
}) {
  const readiness = useQuery(readinessQuery(orgId)).data;
  return readiness !== undefined && setupReady(readiness) ? children(orgId) : null;
}
