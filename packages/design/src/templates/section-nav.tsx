import { useEffect, useRef } from "react";
import { edgeAttrs, useScrollEdges } from "../display/tabs";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import type { SettingsNavGroup } from "./settings-page";

// Keep the link and its focus ring clear of the row's space.6 scroll hints (§6.4).
function revealLink(nav: HTMLElement, link: HTMLElement) {
  if (nav.scrollWidth <= nav.clientWidth) return;
  const box = nav.getBoundingClientRect();
  const item = link.getBoundingClientRect();
  const fade = 24;
  if (item.left < box.left + fade || item.right > box.right - fade) {
    nav.scrollLeft += item.left + item.width / 2 - (box.left + box.width / 2);
  }
}

/**
 * A page's section sub-nav (spec §5, T5 Settings; workspace nav spec §3): a 200 px column of
 * links in mono-labelled groups beside the content from 841 up (30 px items, the current one on
 * `sidebar-active`, mono counts; an item that cannot open yet is drawn disabled with its reason;
 * sticky at the top of the body's scroller while the content scrolls, scrolling on its own when
 * taller than it); where it stacks above the content (600 to 840, or a frame too narrow) one
 * sticky row of its items that scrolls sideways (no group labels, 30 px items), and below 600 that
 * row at the touch sizes (40 px tap targets); the current item scrolled into view in a row. A switch replaces
 * the history entry (sibling views of one page add no back step). `SettingsPage` and a
 * `ListPage` with `sectionNav` draw it.
 */
export function SectionNav({ nav, activeNav }: { nav: SettingsNavGroup[]; activeNav: string }) {
  const Link = useDesignLink();
  const t = useDesignT();
  // Stacked above the content the sub-nav is one scrolling row, sticky: keep the current item
  // in view (on first paint and whenever the current item changes). The nav is sticky, so it is
  // its items' offset parent; measure with the client rects instead.
  const navRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: rerun when the current item changes
  useEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !current) return;
    // The column can turn into a row without a route change. Ignore height-only
    // updates so exploring other sections by hand does not snap back.
    let width = -1;
    let contentWidth = -1;
    const reveal = () => {
      if (width === nav.clientWidth && contentWidth === nav.scrollWidth) return;
      width = nav.clientWidth;
      contentWidth = nav.scrollWidth;
      const focus = nav.querySelector<HTMLElement>(".cb-settings-nav-item:focus-visible");
      revealLink(nav, focus ?? current);
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    // Font loading and the touch-size transition can resize the links after the row settles.
    for (const link of nav.querySelectorAll(".cb-settings-nav-item")) observer.observe(link);
    return () => observer.disconnect();
  }, [activeNav]);
  // Beside the content the column is sticky in the body's scroller and scrolls on its own past
  // the scroller's height (templates.css, #1772): give it that room, the scroller's height less
  // its bottom padding, kept current as the window or the head changes (the row ignores it).
  useEffect(() => {
    const el = navRef.current;
    const scroller = el?.closest<HTMLElement>(".cb-body-content");
    if (!el || !scroller || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const bottom = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      el.style.setProperty(
        "--cb-settings-nav-room",
        `${Math.max(0, scroller.clientHeight - bottom)}px`,
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, []);
  const edges = useScrollEdges(navRef, nav.length);
  return (
    <nav
      ref={navRef}
      className="cb-settings-nav"
      data-part="settings-nav"
      data-sticky="true"
      {...edgeAttrs(edges)}
      onFocus={(event) => {
        if (event.target.matches(".cb-settings-nav-item:focus-visible")) {
          revealLink(event.currentTarget, event.target);
        }
      }}
      aria-label={t("settings.nav")}
    >
      {nav.map((g) => (
        <div key={g.group} className="cb-settings-nav-section">
          <span className="cb-settings-nav-group">{g.group}</span>
          {g.items.map((n) =>
            n.disabled !== undefined ? (
              // Not a link: the page cannot open yet. A disabled link, so its name and reason are
              // still read; an <a> without href has no link role.
              // biome-ignore lint/a11y/useSemanticElements: a disabled link has no href, so no <a>
              <span
                key={n.id}
                role="link"
                aria-disabled="true"
                aria-label={t("settings.navDisabled")
                  .replace("{label}", n.label)
                  .replace("{reason}", n.disabled)}
                tabIndex={0}
                className="cb-settings-nav-item"
                data-disabled="true"
              >
                <span className="cb-settings-nav-text">
                  <span>{n.label}</span>
                  <span className="cb-settings-nav-reason" data-part="settings-nav-reason">
                    {n.disabled}
                  </span>
                </span>
              </span>
            ) : (
              <Link
                key={n.id}
                href={n.href}
                // the items are sibling views of one page (on phones a row of tabs): a switch
                // replaces the entry, so back leaves the page instead of retracing every switch
                replace
                className="cb-settings-nav-item"
                data-current={n.id === activeNav ? "true" : undefined}
                {...(n.id === activeNav ? { "aria-current": "page" as const } : {})}
              >
                <span>{n.label}</span>
                {n.count !== undefined ? (
                  <span className="cb-settings-nav-count">{n.count}</span>
                ) : null}
                <LinkPendingMark />
              </Link>
            ),
          )}
        </div>
      ))}
    </nav>
  );
}
