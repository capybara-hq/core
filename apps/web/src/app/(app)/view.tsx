"use client";

import { ConversationPage } from "@capybara-hq/design";
import {
  NewConversationWorkspace,
  useNewConversationPage,
} from "../../components/conversation/NewConversation";

type Props = {
  preferredAgent: string | null;
  draft: string | null;
  fileIds: readonly string[];
};

export default function NewChatView(props: Props) {
  return (
    <NewConversationWorkspace>
      {(orgId) => <Composer orgId={orgId} {...props} />}
    </NewConversationWorkspace>
  );
}

function Composer({ orgId, preferredAgent, draft, fileIds }: Props & { orgId: string }) {
  return (
    <ConversationPage {...useNewConversationPage(orgId, preferredAgent, draft, fileIds, null)} />
  );
}
