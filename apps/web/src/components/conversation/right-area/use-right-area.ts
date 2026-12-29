"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { replaceAddress } from "../../../lib/address";
import { formatRightHash, parseRightHash, type RightTarget } from "../../../lib/right-area";

/**
 * The right area's target, kept in the URL hash (a reload keeps it; another conversation's URL has
 * none, so nothing carries over). Opening one thing closes the other (spec §5.1). `back` leaves a
 * sub-agent for what was open before it (e.g. the properties panel it was opened from), else closes.
 * The agent map (`#agents…`, a dialog over the page) is kept in the hash too: what was open before
 * it stays drawn under it (`beneath`), and `closeMap` returns to it, as it was. A background
 * task's output opened from the finished list (`#bg`) goes back to it the same way.
 * `full`: the open panel is maximised inside the page (design `ConversationPage` `rightFull`); it
 * is page state, not in the hash, and ends when the panel closes or the properties open.
 */
export function useRightArea(): {
  target: RightTarget | null;
  open(t: RightTarget | null): void;
  back(): void;
  closeMap(): void;
  /** While the agent map is open: what stays open in the right area under it. */
  beneath: RightTarget | null;
  full: boolean;
  setFull(full: boolean): void;
  /** The background task now shown was opened from the finished list: its Back returns there. */
  fromList: boolean;
} {
  const [target, setTarget] = useState<RightTarget | null>(null);
  const [full, setFull] = useState(false);
  const [fromList, setFromList] = useState(false);
  const [beneath, setBeneath] = useState<RightTarget | null>(null);
  const current = useRef<RightTarget | null>(null);
  /** What was open before the sub-agent now shown (opening another sub-agent keeps it). */
  const previous = useRef<RightTarget | null>(null);
  /** What was open before the agent map (moving inside the map keeps it). */
  const beforeMap = useRef<RightTarget | null>(null);
  useEffect(() => {
    // Inbox and IM links name a sub-agent at any depth as `?subagent=<id>` (it waits for a person):
    // it opens in the agent map at its transcript, whose thread holds the approval, question or
    // connection card (the right panel takes only the conversation's own children).
    const url = new URL(window.location.href);
    const legacy = url.searchParams.get("subagent");
    if (legacy) {
      url.searchParams.delete("subagent");
      url.hash = formatRightHash({ kind: "agents", id: legacy, transcript: true });
      replaceAddress(url.pathname + url.search + url.hash);
    }
    const read = () => {
      const t = parseRightHash(window.location.hash);
      current.current = t;
      previous.current = null;
      beforeMap.current = null;
      setBeneath(null);
      setFull(false);
      setFromList(false);
      setTarget(t);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const show = useCallback((t: RightTarget | null) => {
    current.current = t;
    if (t === null || t.kind === "properties") setFull(false);
    setTarget(t);
    const { pathname, search } = window.location;
    replaceAddress(`${pathname}${search}${formatRightHash(t)}`);
  }, []);
  const open = useCallback(
    (t: RightTarget | null) => {
      if (t?.kind === "agents") {
        // the map lies over the page: what was open stays as it was for its close
        if (current.current?.kind !== "agents") {
          beforeMap.current = current.current;
          setBeneath(current.current);
        }
        show(t);
        return;
      }
      if (current.current?.kind === "agents") {
        beforeMap.current = null;
        setBeneath(null);
      }
      if (t?.kind === "subagent") {
        if (current.current?.kind !== "subagent") previous.current = current.current;
      } else if (t?.kind === "background") {
        // Back from a task's output returns to the finished list it was opened from
        previous.current = current.current?.kind === "backgroundList" ? current.current : null;
      } else {
        previous.current = null;
      }
      setFromList(t?.kind === "background" && previous.current !== null);
      show(t);
    },
    [show],
  );
  const back = useCallback(() => open(previous.current), [open]);
  const closeMap = useCallback(() => {
    const t = beforeMap.current;
    beforeMap.current = null;
    setBeneath(null);
    show(t);
  }, [show]);
  return { target, open, back, closeMap, beneath, full, setFull, fromList };
}
