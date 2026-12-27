"use client";

import { ConversationPage } from "@capybara-hq/design";
import {
  NewConversationWorkspace,
  useNewConversationPage,
} from "../../components/conversation/NewConversation";
import type { LocationRef } from "../../lib/conversations";

type Props = {
  locationRef: LocationRef | null;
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
          key={JSON.stringify([props.preferredAgent, props.preferredDevice, props.locationRef])}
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
  locationRef,
  draft,
  fileIds,
}: Props & { orgId: string }) {
  return (
    <ConversationPage
      {...useNewConversationPage(
        orgId,
        preferredAgent,
        draft,
        fileIds,
        null,
        preferredDevice,
        locationRef,
      )}
    />
  );
}
