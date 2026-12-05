import { useEffect, useRef } from "react";
import { edgeAttrs, useScrollEdges } from "../display/tabs";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import type { SettingsNavGroup } from "./settings-page";

/**
 * A page's section sub-nav (spec §5, T5 Settings; workspace nav spec §3): a 200 px column of
 * links in mono-labelled groups beside the content from 841 up (30 px items, the current one on
 * `sidebar-active`, mono counts; an item that cannot open yet is drawn disabled with its reason),
 * above the content from 600 to 840, and one horizontally scrolling row of its items below 600
 * (no group labels, 40 px tap targets), the current item scrolled into view. A switch replaces
 * the history entry (sibling views of one page add no back step). `SettingsPage` and a
 * `ListPage` with `sectionNav` draw it.
 */
export function SectionNav({ nav, activeNav }: { nav: SettingsNavGroup[]; activeNav: string }) {
  const Link = useDesignLink();
  const t = useDesignT();
  // On phones the sub-nav is one scrolling row, sticky above the content: keep the current item
  // in view (on first paint and whenever the current item changes). The nav is sticky, so it is
  // its items' offset parent; measure with the client rects instead.
  const navRef = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: rerun when the current item changes
  useEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !current || nav.scrollWidth <= nav.clientWidth) return;
    const box = nav.getBoundingClientRect();
    const item = current.getBoundingClientRect();
    // the edges fade over space.6 (the scroll hint, spec §6.4): an item under a fade is out of view
    const fade = 24;
    if (item.left < box.left + fade || item.right > box.right - fade) {
      nav.scrollLeft += item.left + item.width / 2 - (box.left + box.width / 2);
    }
  }, [activeNav]);
  const edges = useScrollEdges(navRef, nav.length);
  return (
    <nav
      ref={navRef}
      className="cb-settings-nav"
      data-part="settings-nav"
      data-sticky="true"
      {...edgeAttrs(edges)}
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
