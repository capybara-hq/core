"use client";

import { ConversationPage } from "@capybara-hq/design";
import { useContext, useRef } from "react";
import { ConnectionComposer } from "../../../../components/ConnectCard";
import type { ComposerControl } from "../../../../components/conversation/ComposerBar";
import { useConversationPage } from "../../../../components/conversation/ConversationView";
import { DirectContext } from "../../../../components/direct/DirectFrame";
import { DirectThread } from "../../../../components/direct/DirectThread";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { InitialPasswordContinuation } from "../../../../components/InitialPasswordReveal";
import { NoAccess } from "../../../../components/NoAccess";
import { conversationQuery } from "../../../../lib/query/conversation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

/**
 * `/chat/[conversationId]`: a conversation of the current org (ConversationPage), from the query
 * cache. A conversation the caller cannot read is the not-found state in the shell (HTTP 200,
 * spec §3.3). Keyed by the conversation id, so nothing of one conversation (panel, queue, drafts,
 * picks) shows under another.
 */
export default function ChatView({ conversationId }: { conversationId: string }) {
  const ws = useWorkspace();
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <Conversation
      key={`${ws.me.account.id}:${ws.orgId}:${conversationId}`}
      orgId={ws.orgId}
      conversationId={conversationId}
    />
  );
}

function Conversation({ orgId, conversationId }: { orgId: string; conversationId: string }) {
  const direct = useContext(DirectContext);
  const row = usePageQuery(conversationQuery(orgId, conversationId));
  if (row.kind === "notFound") return <NotFound />;
  if (row.kind === "error") return <ErrorFrame reset={row.retry} />;
  return (
    <>
      {direct === conversationId ? (
        <DirectThread orgId={orgId} id={conversationId} />
      ) : (
        <Loaded orgId={orgId} conversationId={conversationId} />
      )}
      {row.kind === "ready" && (
        <InitialPasswordContinuation orgId={orgId} conversationId={conversationId} />
      )}
    </>
  );
}

function Loaded({ orgId, conversationId }: { orgId: string; conversationId: string }) {
  const composer = useRef<ComposerControl>(null);
  const { page, dialogs } = useConversationPage(orgId, conversationId, composer);
  return (
    <>
      <ConnectionComposer.Provider value={composer}>
        <ConversationPage {...page} />
      </ConnectionComposer.Provider>
      {dialogs}
    </>
  );
}
