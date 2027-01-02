"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { blank, type ComposerDraft } from "./draft";

type Handoff = { accountId: string; orgId: string; conversationId: string; draft: ComposerDraft };

// Only the next navigation after creation. Keep uploads and tokens in this tab's memory.
const next = new WeakMap<QueryClient, Handoff>();

export function carryNextDraft(
  client: QueryClient,
  accountId: string,
  orgId: string,
  conversationId: string,
  draft: ComposerDraft | undefined,
) {
  next.delete(client);
  if (draft && (!blank(draft.segments) || draft.files.length)) {
    next.set(client, { accountId, orgId, conversationId, draft });
  }
}

export function useNextDraft(accountId: string, orgId: string, conversationId: string) {
  const client = useQueryClient();
  const entry = next.get(client);
  // Consume on mount, never during render (including a discarded Strict Mode render).
  useEffect(() => {
    if (entry && next.get(client) === entry) next.delete(client);
  }, [client, entry]);
  if (
    entry?.accountId === accountId &&
    entry.orgId === orgId &&
    entry.conversationId === conversationId
  )
    return entry.draft;
}
