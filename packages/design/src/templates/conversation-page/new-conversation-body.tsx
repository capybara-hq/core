import type { ReactNode } from "react";
import { AgentRowLoading } from "../../conversation/agent-row";
import { Lake, LakeSky } from "../../conversation/lake";
import { useBrand } from "../../provider";
import { keepNewComposerVisible } from "./prompt-preview";
import type { ConversationPageProps } from "./types";

export function NewConversationCenter({
  newConversation,
  loadingAgents,
  composerNode,
}: {
  newConversation: NonNullable<ConversationPageProps["newConversation"]>;
  loadingAgents: boolean;
  composerNode: ReactNode;
}) {
  const brand = useBrand();
  const lake = newConversation.greeting != null && newConversation.scene !== false && !brand;
  return (
    <div className="cb-conv-center">
      {lake ? <Lake /> : null}
      <div ref={keepNewComposerVisible} className="cb-conv-scroll" data-center="true">
        {lake ? <LakeSky /> : null}
        <div
          className="cb-conv-new"
          data-part="new-conversation-body"
          data-start={
            newConversation.greeting || newConversation.agents || loadingAgents ? "true" : undefined
          }
          data-quick={newConversation.quickActions ? "true" : undefined}
        >
          {newConversation.greeting ?? (
            <>
              {newConversation.agentName ? (
                <h2 className="cb-conv-new-name">{newConversation.agentName}</h2>
              ) : null}
              {newConversation.description ? (
                <p className="cb-conv-new-desc">{newConversation.description}</p>
              ) : null}
            </>
          )}
          {loadingAgents ? <AgentRowLoading /> : (newConversation.agents ?? null)}
          {newConversation.quickActions ? (
            <div className="cb-conv-new-quick" data-part="new-quick-actions">
              {newConversation.quickActions}
            </div>
          ) : null}
          <div className="cb-conv-new-composer" data-part="new-composer">
            {lake ? (
              <span className="cb-lake-mascot" data-part="lake-mascot" aria-hidden="true" />
            ) : null}
            {composerNode}
          </div>
        </div>
      </div>
    </div>
  );
}
