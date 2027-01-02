import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { isCompositionKey } from "../../controls/activation";

const REPLACEMENT_MS = 600;
const SETTLED = "capybara-approval-settled";

function grant(target: EventTarget) {
  return target instanceof Element ? target.closest("button[data-approval-grant]") : null;
}

/** Track what is actually pending, including local decisions and refreshed reads.
 * Delay the removal signal until the commit finishes so a StrictMode effect replay
 * cannot pause a card on its first render. */
export function useApprovalPresence(pending: boolean) {
  const present = useRef(false);
  useLayoutEffect(() => {
    if (!pending) return;
    present.current = true;
    return () => {
      present.current = false;
      queueMicrotask(() => {
        if (!present.current) document.dispatchEvent(new Event(SETTLED));
      });
    };
  }, [pending]);
}

/** Keep the owner outside the keyed controls. A new request must not inherit a
 * focused button, a pointer press, or a held Space/Enter from the previous one. */
export function ApprovalGuard({
  id,
  children,
  inbox = false,
}: {
  id: string;
  children: ReactNode;
  inbox?: boolean;
}) {
  const previous = useRef(id);
  const until = useRef(0);
  const press = useRef<{ button: Element; pointer: number; released: boolean } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const pause = useCallback(() => {
    until.current = performance.now() + REPLACEMENT_MS;
    press.current = null;
  }, []);
  useLayoutEffect(() => {
    if (previous.current && previous.current !== id) pause();
    previous.current = id;
    if (inbox) return;
    const doc = root.current?.ownerDocument;
    doc?.addEventListener(SETTLED, pause);
    return () => doc?.removeEventListener(SETTLED, pause);
  }, [id, inbox, pause]);

  function down(e: PointerEvent) {
    const button = grant(e.target);
    press.current =
      button && performance.now() >= until.current
        ? { button, pointer: e.pointerId, released: false }
        : null;
  }
  function up(e: PointerEvent) {
    const p = press.current;
    if (p && p.button === grant(e.target) && p.pointer === e.pointerId) p.released = true;
    else press.current = null;
  }
  function key(e: KeyboardEvent) {
    if (!grant(e.target) || (e.key !== "Enter" && e.key !== " ")) return;
    if (e.repeat || isCompositionKey(e.nativeEvent) || performance.now() < until.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
  function click(e: MouseEvent) {
    const button = grant(e.target);
    const p = press.current;
    press.current = null;
    if (e.target instanceof Element && e.target.closest("button[data-approval-expand]")) pause();
    if (!button) return;
    // Native keyboard and assistive clicks have no pointer and detail zero.
    if (
      performance.now() < until.current ||
      (e.detail > 0 && (!p?.released || p.button !== button))
    ) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
  return (
    <div
      className="cb-approval-guard"
      ref={root}
      onPointerDownCapture={down}
      onPointerUpCapture={up}
      onPointerCancelCapture={() => {
        press.current = null;
      }}
      onKeyDownCapture={key}
      onClickCapture={click}
    >
      <div className="cb-approval-guard" key={inbox ? undefined : id}>
        {children}
      </div>
    </div>
  );
}
