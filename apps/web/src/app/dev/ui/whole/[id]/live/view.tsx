"use client";

import { useEffect } from "react";
import { AppFrame } from "../../../../../../components/shell/AppFrame";
import { usePathname } from "../../../../../../i18n/navigation";
import { replaceAddress } from "../../../../../../lib/address";
import ChatView from "../../../../../(app)/chat/[conversationId]/view";
import NewChatView from "../../../../../(app)/view";

// Only the document route is simulated. The actual shell and views read their
// session, permissions, sidebar, model choices and event log over HTTP.
export default function LiveDirect({ id }: { id: string }) {
  const current = usePathname();
  const chat = id === "page-direct-chat" || id === "page-direct-needs-computer";
  const path = chat ? "/chat/c1" : "/";
  useEffect(() => {
    const frame = requestAnimationFrame(() => replaceAddress(path));
    return () => cancelAnimationFrame(frame);
  }, [path]);
  if (current !== path) return null;
  return (
    <AppFrame version="dev">
      {chat ? (
        <ChatView conversationId="c1" />
      ) : (
        <NewChatView preferredAgent={null} draft={null} locationRef={null} fileIds={[]} />
      )}
    </AppFrame>
  );
}
