import {
  createContext,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useCompactScroll } from "../../shell/compact-scroll";
import { useRegisterScrolledTitle } from "../../shell/shell-page";
import { assertSectionGroups } from "../section-layout";

/** What a template's root gives the head inside it: where to report the title element. */
export type TemplateScroll = { setTitle(el: HTMLElement | null): void; barHidden: boolean };
export const TemplateScrollContext = createContext<TemplateScroll | null>(null);

/**
 * The root of a pushed template (`.cb-template`) and its compact one scroller (responsive system
 * spec §2.6, D7; design spec §6.65). Below 600 the root itself is the page's one scroller, head
 * included (`data-scroll="one"`; templates.css), starting under the shell's floating row
 * (shell.css pulls it up by `--cb-float-row` and pads it back down, so the head's title sits below
 * the row and slides under it). Medium and expanded keep the fixed head over the body's scroller.
 *
 * The frame watches its scroll with {@link useCompactScroll}: the title element is the one the
 * {@link TemplateHead} inside it reports (the title line), and the frame registers `titleAway`
 * with the shell (`useRegisterScrolledTitle`), so the floating row draws the title once it has
 * scrolled under the row. `bar` is the quick-return bar (ListPage: the search and scopes block, a
 * direct child of the scroller), kept by the template in state through a callback ref; while it
 * is scrolled away the root carries `data-bar-hidden="true"` (for the bar's CSS) and
 * {@link useTemplateScroll} reports `barHidden` to the frame's children. `rootRef` reaches the
 * root element too (FormPage focuses its first field through it). `title` overrides the head's
 * report with the element that is the page's visible name (a band DetailPage's name band; `null`
 * while there is none, so the title is never away). Other `data-*` attributes go on the root as
 * they are.
 *
 * Every frame registers `{ titleAway }` on layer 0, also `false` and also on medium and expanded:
 * the shell merges registrations field by field and keeps the title layer's `titleAway`, so a
 * frame nested in another frame's page registers too and the later registration (the outer frame,
 * whose layout effect runs after its children's) wins.
 */
export function TemplateFrame({
  template,
  bar,
  rootRef,
  title: titleOverride,
  children,
  ...data
}: {
  template: string;
  bar?: HTMLElement | null;
  title?: HTMLElement | null;
  rootRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
} & { [attr: `data-${string}`]: string | undefined }) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const [title, setTitle] = useState<HTMLElement | null>(null);
  const { titleAway, barHidden } = useCompactScroll(
    scroller,
    titleOverride !== undefined ? titleOverride : title,
    bar,
  );
  useRegisterScrolledTitle(titleAway);
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      setScroller(el);
      if (typeof rootRef === "function") rootRef(el);
      else if (rootRef) rootRef.current = el;
    },
    [rootRef],
  );
  const scroll = useMemo(() => ({ setTitle, barHidden }), [barHidden]);
  // Columns by count (spec §5.3): the stylesheet counts sibling sections, so a page that splits
  // three or more across wrappers is told in development and tests (after every render).
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" && scroller !== null) assertSectionGroups(scroller);
  });
  return (
    <TemplateScrollContext.Provider value={scroll}>
      <div
        ref={ref}
        className="cb-template"
        data-template={template}
        data-width="content"
        data-scroll="one"
        data-bar-hidden={barHidden ? "true" : undefined}
        {...data}
      >
        {children}
      </div>
    </TemplateScrollContext.Provider>
  );
}

/**
 * Inside a {@link TemplateFrame}: whether its quick-return bar is scrolled away (always false
 * outside compact, without a bar, or outside a frame).
 */
export function useTemplateScroll(): { barHidden: boolean } {
  return { barHidden: useContext(TemplateScrollContext)?.barHidden ?? false };
}
