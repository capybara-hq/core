import { expect, type Page } from "@playwright/test";

interface Overlay {
  foreground: "sidebar" | "dialog";
  scrim: string;
  point: [number, number];
}

const drawer: Overlay = {
  foreground: "sidebar",
  scrim: "sidebar-drawer-scrim",
  point: [370, 422],
};
const overlays: Record<string, Overlay> = {
  "page-chat-narrow-drawer": drawer,
  "page-direct-narrow-drawer": drawer,
  "page-direct-narrow-connect": { foreground: "dialog", scrim: "backdrop", point: [195, 780] },
};

// Only the dense groups in §9.10 have less than 44 px available. Both dimensions
// are minima, so an exception cannot shrink as long as it still clears 24 px.
const dense: Record<string, readonly [number, number]> = {
  "page-chat-narrow/task-row": [344, 38],
  "page-chat-narrow-new/item-row": [358, 34],
  "page-chat-narrow-drawer/nav-item": [303, 32],
  "page-chat-narrow-drawer/conversation-row": [303, 32],
  "page-chat-narrow-drawer/group-label": [303, 32],
  "page-chat-narrow-drawer/conversation-row/menu": [44, 32],
  "page-chat-narrow-drawer/group-label/menu": [44, 32],
  "page-chat-narrow-drawer/group-label/new": [34, 32],
  "page-chat-narrow-drawer/agent-row/new": [34, 54],
  "page-chat-narrow-drawer/agent-row/paired-menu": [44, 27],
  "page-chat-narrow-drawer/agent-row/paired-new": [34, 27],
  "page-chat-narrow-drawer/agent-toggle": [78, 27],
};

/** Inspect actual hit boxes and ask the browser which control gets the click.
 * A nested action owns its part of the row. No two sibling regions may intersect.
 */
export async function checkTargets(page: Page, id: string) {
  const overlay = overlays[id];
  // Both drawers use the same row geometry and inline actions.
  const layout = overlay?.foreground === "sidebar" ? "page-chat-narrow-drawer" : id;
  const errors = await page.evaluate(
    ({ id, dense, overlay, layout }) => {
      if (!navigator.maxTouchPoints || !matchMedia("(pointer: coarse)").matches)
        throw new Error(`${id} expected a touch context`);
      const failures = new Set<string>();
      const controls =
        'button, a[href], textarea, input, select, [role="button"], [role="switch"], [role="slider"], [role="tab"], [data-a]';
      const root = document.querySelector("[data-ref-block]");
      const scope = overlay ? root?.querySelector(`[data-part="${overlay.foreground}"]`) : root;
      if (!scope) throw new Error(`${id} missing touch scope`);
      const attr = (e: Element) => e.getAttribute("data-part") ?? e.localName;
      const isVisible = (el: Element) =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (overlay && root) {
        const scrim = root.querySelector(`[data-part="${overlay.scrim}"]`);
        const layer = overlay.foreground === "sidebar" ? "drawer" : "dialog";
        if (
          !scrim ||
          !isVisible(scrim) ||
          !scrim.contains(document.elementFromPoint(...overlay.point))
        )
          failures.add(`scrim: expected ${layer} dismissal, actual background`);
        // A single successful probe cannot rule out holes elsewhere in the scrim.
        for (const el of root.querySelectorAll(controls)) {
          if (scope.contains(el) || scrim?.contains(el) || !isVisible(el)) continue;
          const box = el.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
          const hit = document.elementFromPoint(x, y);
          if (!scope.contains(hit) && !scrim?.contains(hit))
            failures.add(`background ${attr(el)} is reachable at ${x},${y}`);
        }
      }
      // Keep the iOS zoom check in sync with the text-entry selector in base.css.
      for (const input of document.querySelectorAll(
        'textarea, select, [contenteditable]:not([contenteditable="false"]), input:not([type="checkbox"],[type="radio"],[type="range"],[type="color"],[type="file"],[type="button"],[type="submit"],[type="reset"],[type="image"],[type="hidden"])',
      )) {
        if (!input.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const size = getComputedStyle(input).fontSize;
        if (Number.parseFloat(size) < 16)
          failures.add(
            `${input.getAttribute("data-part") ?? input.localName} font size: expected at least 16px, actual ${size}`,
          );
      }
      function group(el: Element) {
        const row = el.parentElement?.closest(
          '[data-part="conversation-row"],[data-part="group-label"],[data-part="agent-row"]',
        );
        if (!row || attr(el) !== "icon-button") return attr(el);
        const paired = row.querySelector('[data-part="agent-toggle"]') ? "paired-" : "";
        const label = el.getAttribute("aria-label");
        if (label === "更多") return `${attr(row)}/${paired}menu`;
        if (
          (label === "新会话" && attr(row) === "group-label") ||
          (label === "新对话" && attr(row) === "agent-row") ||
          label === "新建"
        )
          return `${attr(row)}/${paired}new`;
        return attr(el);
      }
      function region(el: Element) {
        const hit = el.querySelector(":scope > [data-hit]");
        if (hit) return hit.getBoundingClientRect();
        // Design buttons extend the hit area with a translated absolute pseudo.
        // A stretched card link uses the card as its containing block.
        const pseudo = getComputedStyle(el, "::after");
        const box = el.getBoundingClientRect();
        if (
          pseudo.content === "none" ||
          pseudo.position !== "absolute" ||
          pseudo.pointerEvents === "none" ||
          !(el instanceof HTMLElement)
        )
          return box;
        const parent = getComputedStyle(el).position === "static" ? el.offsetParent : el;
        if (!parent) return box;
        const origin = parent.getBoundingClientRect();
        const offset = new DOMMatrixReadOnly(
          pseudo.transform === "none" ? undefined : pseudo.transform,
        );
        const width = Number.parseFloat(pseudo.width);
        const height = Number.parseFloat(pseudo.height);
        if (!(height > box.height || width > box.width)) return box;
        return new DOMRect(
          origin.left + parent.clientLeft + Number.parseFloat(pseudo.left) + offset.e,
          origin.top + parent.clientTop + Number.parseFloat(pseudo.top) + offset.f,
          width,
          height,
        );
      }
      const targets = [...scope.querySelectorAll(controls)]
        .filter((el) => isVisible(el) && (overlay || !el.closest('[data-part="sidebar"]')))
        .map((el, i) => ({ el, name: `${group(el)}#${i}`, box: region(el) }));
      if (!targets.length) throw new Error(`${id} has no touch targets`);
      function checkSize(el: Element, name: string, box: DOMRect) {
        const [w, h] = dense[`${layout}/${group(el)}`] ?? [44, 44];
        if (box.width < Math.max(w, 24) || box.height < Math.max(h, 24))
          failures.add(
            `${name} size: expected at least ${w}x${h}, actual ${box.width}x${box.height}`,
          );
      }
      function overlap(a: DOMRect, b: DOMRect) {
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      }
      for (const [i, a] of targets.entries()) {
        checkSize(a.el, a.name, a.box);
        for (const b of targets.slice(i + 1)) {
          if (!overlap(a.box, b.box)) continue;
          if (
            a.el.contains(b.el) &&
            ["agent-row", "group-label", "conversation-row", "list-row"].includes(attr(a.el))
          )
            continue;
          if (
            a.el.closest('[data-part="sidebar-scroll"]') ===
            b.el.closest('[data-part="sidebar-scroll"]')
          ) {
            failures.add(`${a.name} overlap: expected none, actual ${b.name}`);
            continue;
          }
          // A scroller clips rows behind fixed chrome. Compare each pair in its visible window.
          const visible = [a, b].map(({ el, box }) => {
            const clip = el.closest('[data-part="sidebar-scroll"]')?.getBoundingClientRect();
            if (!clip) return box;
            const y = Math.max(clip.top, box.top);
            return new DOMRect(
              box.x,
              y,
              box.width,
              Math.max(0, Math.min(clip.bottom, box.bottom) - y),
            );
          });
          const [l, r] = visible;
          if (l && r && l.height && r.height && overlap(l, r))
            failures.add(`${a.name} overlap: expected none, actual ${b.name}`);
        }
      }
      for (const { el, name } of targets) {
        // Include items initially below the fold, without relying on the CSS size alone.
        (el.querySelector(":scope > [data-hit]") ?? el).scrollIntoView({
          block: "center",
          inline: "nearest",
          behavior: "instant",
        });
        const r = region(el);
        const x = r.x + r.width / 2,
          y = r.y + r.height / 2;
        // Chromium hit-tests a CSS pixel square. At a fractional boundary the
        // later sibling gets that pixel. Probe the first and last pixel
        // inside the region, including corners on rectangular transparent extensions.
        const extended = el.querySelector(":scope > [data-hit]");
        for (const px of [Math.floor(r.left), x, Math.floor(r.right) - 1])
          for (const py of [Math.floor(r.top), y, Math.floor(r.bottom) - 1]) {
            if (!extended && px !== x && py !== y) continue;
            const owner = document.elementFromPoint(px, py)?.closest(controls);
            if (owner === el || (owner && el.contains(owner))) continue;
            failures.add(
              `${name} hit at ${px},${py}: expected own action, actual ${owner ? attr(owner) : "none"}`,
            );
          }
      }
      return [...failures];
    },
    { id, dense, overlay, layout },
  );
  if (errors.length) throw new Error(errors.map((f) => `${id} ${f}`).join("\n"));
  if (overlay) {
    await page.touchscreen.tap(...overlay.point);
    await expect(page.locator(`[data-part="${overlay.scrim}"]`)).toBeHidden();
    await expect(page.locator(`[data-part="${overlay.foreground}"]`)).not.toBeInViewport();
  }
}
