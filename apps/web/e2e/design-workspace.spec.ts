import { expect, type Page, test } from "@playwright/test";

async function openTemplate(page: Page, name: string, width: number) {
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`/dev/ui/templates/${name}`);
  await expect(page.locator(".cb-body-frame")).toBeVisible();
  await expect(page.locator("[data-ref-pending]")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator(".cb-band-search")).not.toBeVisible();
}

test("visible siblings need both desktop width and room for the label column", async ({ page }) => {
  await openTemplate(page, "form", 840);
  const body = page.locator(".cb-body-content");
  // Exercise the two independent thresholds, including combinations the sidebar normally excludes.
  for (const width of [840, 841]) {
    await page.setViewportSize({ width, height: 800 });
    for (const available of [791, 792]) {
      await body.evaluate((e, w) => {
        Object.assign(e.style, {
          flex: "none",
          width: `${w}px`,
          overflow: "clip",
          scrollbarGutter: "auto",
          boxSizing: "content-box",
          maxWidth: "none",
        });
      }, available);
      for (const count of [3, 2, 1]) {
        const metrics = await body.evaluate((e, n) => {
          const sections = Array.from(e.querySelectorAll<HTMLElement>(".cb-form-section"));
          sections.forEach((s, i) => {
            s.hidden = i >= n;
          });
          const visible = sections.filter((s) => s.offsetWidth);
          return visible.map((s, i) => {
            const head = s.querySelector(".cb-form-section-head")?.getBoundingClientRect();
            const fields = s.querySelector(".cb-form-section-fields")?.getBoundingClientRect();
            const frame = e.querySelector(".cb-body-frame")?.getBoundingClientRect();
            if (!head || !fields || !frame) throw new Error("Missing form layout elements");
            return [
              frame.width,
              head.left - frame.left,
              fields.left - frame.left,
              frame.right - fields.right,
              i
                ? s.getBoundingClientRect().top -
                  (visible[i - 1]?.getBoundingClientRect().bottom ?? Number.NaN)
                : 0,
            ];
          });
        }, count);
        const inset = width === 841 && available === 792 && count === 3 ? 272 : 0;
        expect(metrics).toEqual(
          Array.from({ length: count }, (_, i) => [available, 0, inset, 0, i ? 24 : 0]),
        );
      }
    }
  }
});

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(colorScheme, () => {
    test.use({ colorScheme, reducedMotion: "reduce" });
    test("a long summary stays readable without displacing the page", async ({ page }) => {
      await openTemplate(page, "detail", 800);
      await page.setViewportSize({ width: 800, height: 500 });
      const summary = page.locator(".cb-pageheader-disclosure");
      await summary.locator('[data-part="page-header-description"]').evaluate((e) => {
        e.textContent = "长".repeat(4096);
      });
      await summary.press("Enter");
      await expect(summary).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("End");
      await expect
        .poll(() => summary.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight))
        .toBeLessThanOrEqual(1);
      await expect(page.locator(".cb-body-content")).toBeInViewport();
      await expect(page.locator(".cb-pageheader-actions")).toBeInViewport();
      await page.keyboard.press("Escape");
      await expect(summary).toHaveAttribute("aria-expanded", "false");
      await expect(summary).toBeFocused();
    });
    for (const width of [320, 1440]) {
      test(`selection preserves the first row at ${width}px`, async ({ page }) => {
        await openTemplate(page, "list", width);
        const table = page.locator(".cb-table").first();
        const row = table.locator(".cb-table-row").first();
        await expect(row).toBeVisible();
        const top = () =>
          row.evaluate(
            (e) =>
              e.getBoundingClientRect().top -
              (e.closest(".cb-table-box")?.getBoundingClientRect().top ?? Number.NaN),
          );
        const initial = await top();
        const slot = table.locator(".cb-table-actions");
        const height = width === 320 ? "52px" : "36px";
        await expect(slot).toHaveCSS("height", height);
        await table.getByRole("checkbox").first().click();
        await expect(table.locator(".cb-table-bulk")).toBeVisible();
        await expect(table.locator(".cb-table-toolbar")).toHaveCSS("opacity", "0");
        await expect(slot).toHaveCSS("height", height);
        expect(await top()).toBe(initial);
        await page.keyboard.press("Escape");
        await expect(table.locator(".cb-table-bulk")).toHaveCount(0);
        expect(await top()).toBe(initial);
        expect(await table.evaluate((t) => t.scrollWidth - t.clientWidth)).toBe(0);
        if (width === 1440) {
          expect(
            await row.evaluate((e) => Number.parseFloat(getComputedStyle(e).transitionDuration)),
          ).toBeLessThan(0.001);
          const pager = table.locator(".cb-pagination");
          await expect(pager).toHaveCSS("padding", "9px 12px");
          expect(
            await pager.evaluate(
              (p) =>
                (p.closest(".cb-list-records")?.getBoundingClientRect().bottom ?? Number.NaN) -
                p.getBoundingClientRect().bottom,
            ),
          ).toBe(1);
        }
      });
    }
  });
}

test("pinned and scrolling cells share the hover transition on entry and exit", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openTemplate(page, "list", 1440);
  const row = page.locator(".cb-table-row").first();
  await expect(row).toHaveCSS("transition-duration", "0.12s");
  for (const enter of [true, false]) {
    if (enter) await row.hover();
    else await page.mouse.move(1, 1);
    const samples = await row.evaluate(async (e) => {
      const pinned = e.querySelectorAll("td")[1];
      const adjacent = e.querySelectorAll("td")[2];
      if (!pinned || !adjacent) throw new Error("Expected pinned and scrolling cells");
      const frames = [];
      do {
        await new Promise(requestAnimationFrame);
        const ground = getComputedStyle(e).backgroundColor;
        frames.push([
          getComputedStyle(pinned).position,
          getComputedStyle(pinned).backgroundImage.includes(ground),
          getComputedStyle(adjacent).getPropertyValue("--cb-row-ground").trim() === ground,
        ]);
      } while (e.getAnimations().length);
      return frames;
    });
    for (const frame of samples) expect(frame).toEqual(["sticky", true, true]);
  }
});

for (const javaScriptEnabled of [false, true]) {
  test.describe(javaScriptEnabled ? "hydrated records" : "server records", () => {
    test.use({ javaScriptEnabled });
    test("one frame includes filters and table", async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/dev/ui/templates/list");
      const records = page.locator(".cb-list-records");
      await expect(records).toHaveCSS("border-left-width", "1px");
      await expect(records.locator(".cb-list-filters")).toHaveCSS("padding-left", "12px");
      await expect(records.locator(".cb-table-box")).toHaveCSS("border-left-width", "0px");
    });
  });
}
