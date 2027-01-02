"use client";

import { useLayoutEffect, useRef, useState } from "react";
import {
  directDraftKey,
  directDraftPrefix,
  readDirectDraft,
  saveDirectDraft,
} from "../../lib/direct-draft";
import { useSession } from "../shell/session";

export function firstDraftKey(account: string, orgId: string, id: string) {
  return directDraftPrefix + JSON.stringify([account, orgId, "new", id]);
}

export function useDirectDraft(orgId: string, id: string, first = false) {
  const account = useSession().me.account.id;
  const key = first ? firstDraftKey(account, orgId, id) : directDraftKey(account, orgId, id);
  const [text, setText] = useState("");
  const current = useRef("");
  const target = useRef(key);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    target.current = key;
    const parts = readDirectDraft(key);
    const initial = parts.map((s) => (typeof s === "string" ? s : `@${s.label}`)).join("");
    current.current = initial;
    setText(initial);
    return () => {
      mounted.current = false;
    };
  }, [key]);
  function change(next: string) {
    current.current = next;
    setText(next);
    saveDirectDraft(target.current, next ? [next] : []);
  }
  function transfer(conversationId: string) {
    target.current = directDraftKey(account, orgId, conversationId);
    const latest = mounted.current ? [current.current] : readDirectDraft(key);
    if (latest.some(Boolean)) saveDirectDraft(target.current, latest);
    saveDirectDraft(key, []);
  }
  return { key, text, current, change, transfer, mounted };
}
