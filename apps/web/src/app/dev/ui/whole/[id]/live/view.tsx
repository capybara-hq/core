"use client";

import { useEffect } from "react";
import { AppFrame } from "../../../../../../components/shell/AppFrame";
import { usePathname } from "../../../../../../i18n/navigation";
import { replaceAddress } from "../../../../../../lib/address";
import { NO_FILTERS, pagedUrlOf } from "../../../../../../lib/paged-url";
import AutomationsView from "../../../../../(app)/automations/view";
import ChatView from "../../../../../(app)/chat/[conversationId]/view";
import InboxPageView from "../../../../../(app)/inbox/view";
import PluginsView from "../../../../../(app)/plugins/view";
import AppearanceSettingsView from "../../../../../(app)/settings/appearance/view";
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
  const view = workspacePage(current);
  if (!view) return null;
  return <AppFrame version="dev">{view}</AppFrame>;
}

function workspacePage(path: string) {
  switch (path) {
    case "/":
      return <NewChatView preferredAgent={null} draft={null} locationRef={null} fileIds={[]} />;
    case "/inbox":
      return <InboxPageView />;
    case "/automations":
      return (
        <AutomationsView
          initial={{ view: "list", range: "week", date: null, scope: "mine", rules: false }}
          listInitial={pagedUrlOf({}, NO_FILTERS)}
        />
      );
    case "/plugins":
      return <PluginsView staging={null} />;
    case "/settings/appearance":
      return <AppearanceSettingsView />;
    default:
      return path.startsWith("/chat/") ? <ChatView conversationId={path.slice(6)} /> : null;
  }
}
