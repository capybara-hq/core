"use client";

import { useCallback, useState } from "react";
import { useConversationGroups, useDrawerRecent } from "./conversations";

export function useSidebarLists(
  orgId: string,
  pathname: string,
  accountId: string,
  onError: (error: unknown) => void,
) {
  // A drawer and a panel may briefly overlap. Only the last cleanup hides the list.
  const [lists, setLists] = useState(0);
  const onListMount = useCallback(() => {
    setLists((count) => count + 1);
    return () => setLists((count) => count - 1);
  }, []);
  const groupOptions = { onError, visible: lists > 0 };
  const groups = useConversationGroups(orgId, pathname, accountId, groupOptions);
  const conversations = { ...groups, onListMount };
  const recent = useDrawerRecent(orgId, pathname, { onError });
  return { conversations, recent };
}
