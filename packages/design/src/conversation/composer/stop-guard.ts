import { useLayoutEffect, useRef } from "react";

const GUARD_MS = 400;
const layer =
  '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-part$="scrim"]';

/** Keep a click meant for Send or a closing layer from landing on Stop. */
export function useStopGuard(stopping: boolean) {
  const previous = useRef(stopping);
  const until = useRef(0);
  useLayoutEffect(() => {
    const protect = () => {
      until.current = Date.now() + GUARD_MS;
    };
    if (stopping && !previous.current) protect();
    previous.current = stopping;
    if (!stopping) return;
    // Capture before outside presses dismiss a portalled menu, including on touch.
    const capture = () => {
      if (document.querySelector(layer)) protect();
    };
    document.addEventListener("pointerdown", capture, true);
    document.addEventListener("click", capture, true);
    document.addEventListener("keydown", capture, true);
    return () => {
      document.removeEventListener("pointerdown", capture, true);
      document.removeEventListener("click", capture, true);
      document.removeEventListener("keydown", capture, true);
    };
  }, [stopping]);
  // Keyboard and assistive activation have no pointer click count.
  return (detail: number) => detail === 0 || Date.now() >= until.current;
}
