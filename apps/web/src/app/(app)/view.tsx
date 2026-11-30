"use client";

import { ConversationPage } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useNewConversationPage } from "../../components/conversation/NewConversation";
import { NoAccess } from "../../components/NoAccess";
import { setupReady } from "../../lib/agents";
import { readinessQuery } from "../../lib/query/shell";
import { useWorkspace } from "../../lib/query/workspace";

/**
 * The workspace home shows the new conversation composer once the org can run. The person
 * can edit any text draft or attached library files before the first send creates the conversation.
 */
type Props = {
  preferredAgent: string | null;
  draft: string | null;
  draftSource: "onboarding" | null;
  fileIds: readonly string[];
};

export default function NewChatView(props: Props) {
  const ws = useWorkspace({ setup: "home" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <NewChat key={ws.orgId} orgId={ws.orgId} {...props} />;
}

function NewChat({ orgId, ...props }: Props & { orgId: string }) {
  const readiness = useQuery(readinessQuery(orgId)).data;
  if (readiness === undefined || !setupReady(readiness)) return null;
  return <Composer orgId={orgId} {...props} />;
}

function Composer({
  orgId,
  preferredAgent,
  draft,
  draftSource,
  fileIds,
}: Props & { orgId: string }) {
  return (
    <ConversationPage
      {...useNewConversationPage(orgId, preferredAgent, draft, fileIds, draftSource)}
    />
  );
}
