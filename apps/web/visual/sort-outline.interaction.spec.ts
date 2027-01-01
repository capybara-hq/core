import { expect, type Locator } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

function geometry(button: Locator) {
  return button.evaluate((el) => {
    const label = document.createRange();
    const cell = el.closest("th");
    const arrow = el.querySelector("svg");
    if (!cell || !arrow || !el.firstChild) throw new Error("Missing sort header content");
    label.selectNodeContents(el.firstChild);
    return [
      cell.getBoundingClientRect(),
      el.getBoundingClientRect(),
      label.getBoundingClientRect(),
      arrow.getBoundingClientRect(),
    ].map(({ x, y, width, height }) => [x, y, width, height]);
  });
}

for (const [width, height] of [
  [640, 356],
  [1280, 713],
] as const) {
  for (const forcedColors of ["none", "active"] as const) {
    test(`sort focus fits the sticky header at ${width}px with forced colors ${forcedColors}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ forcedColors });
      await openInteractive(page, "/dev/ui/templates/list");
      const header = page.getByRole("columnheader", { name: "更新" });
      const button = header.getByRole("button");
      await expect(header).toHaveAttribute("aria-sort", "descending");
      await page.evaluate(() => document.fonts.ready);
      const resting = await geometry(button);
      await button.hover();
      expect(await geometry(button)).toEqual(resting);
      await page.mouse.move(0, 0);
      await page.keyboard.press("Tab");
      await button.focus();
      await expect(button).toBeFocused();
      expect(await geometry(button)).toEqual(resting);

      const ring = await button.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const scroll = el.closest(".cb-table-scroll")?.getBoundingClientRect();
        if (!scroll) throw new Error("Missing table scrollport");
        const style = getComputedStyle(el);
        const frame = getComputedStyle(el, "::after");
        const extent =
          style.outlineStyle === "none"
            ? 0
            : Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
        return {
          clippedTop: box.top - extent < scroll.top,
          anchored: style.position === "relative",
          content: frame.content,
          position: frame.position,
          visible:
            frame.borderColor !== "rgba(0, 0, 0, 0)" &&
            frame.borderColor !== getComputedStyle(el.closest("th") ?? el).backgroundColor,
          border: frame.borderWidth,
          style: frame.borderStyle,
          inset: frame.inset,
          fitsSides:
            box.left + Number.parseFloat(frame.left) >= scroll.left &&
            box.right - Number.parseFloat(frame.right) <= scroll.right,
        };
      });
      expect(ring).toEqual({
        clippedTop: false,
        anchored: true,
        content: '""',
        position: "absolute",
        visible: true,
        border: "2px",
        style: "solid",
        inset: "0px -4px",
        fitsSides: true,
      });

      await button.evaluate((el) => el.setAttribute("data-quiet-focus", "true"));
      await expect(button).toBeFocused();
      const frameContent = () => button.evaluate((el) => getComputedStyle(el, "::after").content);
      expect(await frameContent()).toBe("none");
      await button.evaluate((el) => el.removeAttribute("data-quiet-focus"));
      expect(await frameContent()).toBe('""');

      await page.keyboard.press("Enter");
      await expect(header).toHaveAttribute("aria-sort", "ascending");
      await page.keyboard.press("Space");
      await expect(header).toHaveAttribute("aria-sort", "descending");
    });
  }
}
