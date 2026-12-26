/**
 * The one-section-kind guard (spec §5.2, §5.3, §9.1): a page or tab draws its sections as one
 * kind. FormSections (a title beside a card, two columns from three sections) and ContentSections
 * (a title over a full-width card) are two page structures; mixed, the titles stand in two places
 * and the cards in two widths. The guard finds the ContentSections drawn among FormSections in a
 * rendered DOM tree (jsdom in the design and web tests). Overlays (a Dialog, a Sheet) are pages of
 * their own and are not counted with the page under them.
 */

const FORM = 'section[data-part="form-section"]';
const CONTENT = 'section[data-part="content-section"]';
const OVERLAYS = ".cb-dialog, .cb-sheet";

/** A ContentSection among FormSections. */
export type MixedSection = {
  /** The ContentSection, for a test's message. */
  element: Element;
};

/** The overlay that holds `el`, or null on the page ground (as seen from `root`). */
function overlayOf(el: Element, root: Element): Element | null {
  const o = el.closest(OVERLAYS);
  return o !== null && root.contains(o) && o !== root ? o : null;
}

/** Every ContentSection that shares its page (or overlay) with a FormSection, in document order. */
export function findMixedSections(root: Element): MixedSection[] {
  const forms = Array.from(root.querySelectorAll(FORM)).filter((f) => !f.closest("[hidden]"));
  const out: MixedSection[] = [];
  for (const el of Array.from(root.querySelectorAll(CONTENT))) {
    if (el.closest("[hidden]")) continue;
    const where = overlayOf(el, root);
    if (forms.some((f) => overlayOf(f, root) === where)) out.push({ element: el });
  }
  return out;
}

/** A finding as one line: `ContentSection among FormSections: <its title>`. */
export function describeMixedSection(f: MixedSection): string {
  const title = f.element.querySelector('[data-part="content-section-title"]')?.textContent;
  return `ContentSection among FormSections${title ? `: ${title.trim()}` : ""}`;
}
