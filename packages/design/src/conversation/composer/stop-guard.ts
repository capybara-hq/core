import { useLayoutEffect, useRef } from "react";

const GUARD_MS = 400;
const layer =
  '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-part$="scrim"]';

/** Ignore a repeat of a pointer send or a dismissing press, never a first click after Enter. */
export function useStopGuard(stopping: boolean) {
  const until = useRef(0);
  useLayoutEffect(() => {
    if (!stopping) return;
    let layers: Element[] = [];
    // Compare the layers on either side of dismissal. A permanent listbox cannot block Stop.
    const closed = () => {
      if (layers.some((node) => !node.isConnected || !node.matches(layer))) {
        until.current = Date.now() + GUARD_MS;
        layers = [];
      }
    };
    const observer = new MutationObserver(closed);
    const capture = () => {
      observer.disconnect();
      closed();
      layers = Array.from(document.querySelectorAll(layer));
      if (layers.length) observer.observe(document.body, { childList: true, subtree: true });
    };
    document.addEventListener("pointerdown", capture, true);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
    return () => {
      observer.disconnect();
      layers = [];
      document.removeEventListener("pointerdown", capture, true);
      document.removeEventListener("click", capture, true);
      document.removeEventListener("keydown", capture, true);
    };
  }, [stopping]);
  return {
    sent(detail: number) {
      until.current = detail > 0 ? Date.now() + GUARD_MS : 0;
    },
    canStop: (detail: number) => detail === 0 || Date.now() >= until.current,
  };
}
