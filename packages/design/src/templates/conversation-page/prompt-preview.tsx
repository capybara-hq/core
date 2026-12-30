import { useLayoutEffect, useRef, useState } from "react";
import { SkeletonText } from "../../display/skeleton";
import type { ConversationPageProps } from "./types";

// The focus-visible outline and its offset are each 2px (base.css, spec §2.5).
const FOCUS_CLEARANCE = 4;

/** The thread's placeholder turns (spec §5.4): a user bubble, then a prose block of two lines. */
export function LoadingThread() {
  return (
    <>
      <div className="cb-user-msg" data-part="loading-turn">
        <div className="cb-bubble-slot" data-part="loading-bubble">
          <SkeletonText width="100%" size="prose" />
        </div>
      </div>
      <div data-part="loading-turn">
        <SkeletonText width="100%" size="prose" />
      </div>
      <div data-part="loading-turn">
        <SkeletonText width="70%" size="prose" />
      </div>
    </>
  );
}

export function PromptPreview({
  unseen,
  prompt,
  scroll,
}: {
  unseen: boolean;
  prompt: NonNullable<ConversationPageProps["latestPrompt"]>;
  scroll: { current: HTMLDivElement | null };
}) {
  const box = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const el = scroll.current;
    const preview = box.current;
    const row = el?.querySelector("[data-prompt-key]");
    const center = el?.parentElement;
    if (!el || !center || !preview || !row || row.getAttribute("data-prompt-key") !== prompt.key)
      return;
    // Latest floats above the composer without changing the composer's dimensions.
    const latest = unseen ? el.nextElementSibling?.querySelector(".cb-conv-latest") : null;
    let disposed = false;
    let frame: number | undefined;
    const measure = () => {
      if (disposed) return;
      const view = el.getBoundingClientRect();
      const source = row.getBoundingClientRect();
      const strip = preview.getBoundingClientRect();
      const composer = el.nextElementSibling?.getBoundingClientRect();
      const end =
        composer && composer.height > 0 ? Math.min(view.bottom, composer.top) : view.bottom;
      const focus = document.activeElement;
      const overlaps = (node: Element | null | undefined) => {
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return (
          rect.top < strip.bottom + FOCUS_CLEARANCE &&
          rect.bottom > strip.top - FOCUS_CLEARANCE &&
          rect.left < strip.right + FOCUS_CLEARANCE &&
          rect.right > strip.left - FOCUS_CLEARANCE
        );
      };
      setVisible(
        el.contains(row) &&
          source.height > 0 &&
          source.width > 0 &&
          source.bottom <= view.top &&
          view.width > 0 &&
          strip.width > 0 &&
          strip.height > 0 &&
          end - strip.top >= strip.height * 2 &&
          !overlaps(latest) &&
          !(center.contains(focus) && overlaps(focus)),
      );
    };
    const schedule = () => {
      if (frame === undefined)
        frame = requestAnimationFrame(() => {
          frame = undefined;
          measure();
        });
    };
    // A jump can skip the viewport entirely. Observe the wrapper too for history and rail growth.
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    // Observe the viewport and floating cover directly, independent of the reserve padding.
    resize?.observe(el, { box: "border-box" });
    if (el.nextElementSibling) resize?.observe(el.nextElementSibling, { box: "border-box" });
    for (const node of [el.firstElementChild, row, preview, latest])
      if (node) resize?.observe(node);
    const crossing =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(measure, { root: el });
    crossing?.observe(row);
    // Nested output scrolling can move a focused control without bubbling or resizing.
    el.addEventListener("scroll", schedule, true);
    center.addEventListener("focusin", measure);
    center.addEventListener("focusout", schedule);
    measure();
    return () => {
      disposed = true;
      resize?.disconnect();
      crossing?.disconnect();
      el.removeEventListener("scroll", schedule, true);
      center.removeEventListener("focusin", measure);
      center.removeEventListener("focusout", schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scroll, prompt.key, unseen]);
  return (
    <div ref={box} className="cb-conv-prompt" aria-hidden="true">
      {visible ? prompt.text : null}
    </div>
  );
}

// iOS shrinks the available column after the editor receives focus. Keep the whole tray
// in sight if it fits, without scrolling the outer shell or taking over a long draft.
export function keepNewComposerVisible(view: HTMLDivElement | null) {
  const tray = view?.querySelector<HTMLElement>('[data-part="new-composer"]');
  if (!view || !tray || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => {
    if (!tray.contains(document.activeElement)) return;
    if (tray.offsetHeight > view.clientHeight) {
      // A landscape keyboard can leave room for only the editor and its actions.
      const field = tray.querySelector<HTMLElement>('[data-part="composer-field"]');
      if (!field?.contains(document.activeElement) || field.offsetHeight > view.clientHeight)
        return;
      const covered = field.getBoundingClientRect().bottom - view.getBoundingClientRect().bottom;
      if (covered > 0) view.scrollTop += covered;
      return;
    }
    if (tray.getBoundingClientRect().bottom > view.getBoundingClientRect().bottom) {
      view.scrollTop = view.scrollHeight;
    }
  });
  observer.observe(view);
  observer.observe(tray);
  return () => observer.disconnect();
}
