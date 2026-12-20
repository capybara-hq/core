"use client";

import { ConversationPage } from "@capybara-hq/design";
import {
  NewConversationWorkspace,
  useNewConversationPage,
} from "../../components/conversation/NewConversation";

type Props = {
  preferredDevice?: string | null;
  preferredAgent: string | null;
  draft: string | null;
  fileIds: readonly string[];
};

export default function NewChatView(props: Props) {
  return (
    <NewConversationWorkspace>
      {(orgId) => (
        <Composer
          key={JSON.stringify([props.preferredAgent, props.preferredDevice])}
          orgId={orgId}
          {...props}
        />
      )}
    </NewConversationWorkspace>
  );
}

function Composer({
  orgId,
  preferredAgent,
  preferredDevice,
  draft,
  fileIds,
}: Props & { orgId: string }) {
  return (
    <ConversationPage
      {...useNewConversationPage(orgId, preferredAgent, draft, fileIds, null, preferredDevice)}
    />
  );
}
