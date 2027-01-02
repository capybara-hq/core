import { useEffect, useRef } from "react";
import { useSearchParams } from "../../../i18n/navigation";
import type { useConversation } from "../useConversation";

/** Follow a personal inbox link once, including when the request lies on an older page. */
export function useExternalRequestLink(
  conversationId: string,
  conv: ReturnType<typeof useConversation>,
) {
  const search = useSearchParams();
  const seq = Number(search.get("seq"));
  const requestId = search.get("requestId");
  const { events, history, loading } = conv;
  const external = conv.conversation?.kind === "external";
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!requestId || !Number.isSafeInteger(seq) || seq < 1) {
      shown.current = null;
      return;
    }
    const key = JSON.stringify([conversationId, seq, requestId]);
    if (!external || loading || shown.current === key) return;
    if (events[0] && events[0].seq > seq && history?.state === "more") {
      history.loadEarlier();
      return;
    }
    const frame = requestAnimationFrame(() => {
      const target = Array.from(
        document.querySelectorAll<HTMLElement>('[data-role="external-request"]'),
      ).find(
        ({ dataset }) =>
          dataset.conversationId === conversationId &&
          dataset.seq === String(seq) &&
          dataset.requestId === requestId,
      );
      if (!target) return;
      shown.current = key;
      target.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [conversationId, external, loading, seq, requestId, events, history]);
}
