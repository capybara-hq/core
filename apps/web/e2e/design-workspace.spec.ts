import { expect, type Locator, type Page, test } from "@playwright/test";

async function expectTouchEdges(control: Locator) {
  // Wait for the responsive shell to settle before centering an item in its scrollport.
  await control.scrollIntoViewIfNeeded();
  await control.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await expect(control).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      control.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return [-21, 21].every((dy) =>
          el.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2 + dy),
          ),
        );
      }),
    )
    .toBe(true);
}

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
        await body.evaluate((e, n) => {
          e.querySelectorAll<HTMLElement>(".cb-form-section").forEach((s, i) => {
            s.hidden = i >= n;
          });
        }, count);
        // The container and its child grid can finish transitioning on different frames.
        const metrics = () =>
          body.evaluate((e) => {
            const visible = Array.from(e.querySelectorAll<HTMLElement>(".cb-form-section")).filter(
              (s) => s.offsetWidth,
            );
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
          });
        const inset = width === 841 && available === 792 && count === 3 ? 272 : 0;
        await expect
          .poll(metrics)
          .toEqual(Array.from({ length: count }, (_, i) => [available, 0, inset, 0, i ? 24 : 0]));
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
      const offsets = () =>
        page
          .locator('[data-part="page-header-avatar"] > *, .cb-pageheader-actions')
          .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().top));
      const initial = await offsets();
      expect(initial).toHaveLength(2);
      await summary.press("Enter");
      await expect(summary).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("End");
      await expect
        .poll(() => summary.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight))
        .toBeLessThanOrEqual(1);
      await expect(page.locator(".cb-body-content")).toBeInViewport();
      await expect(page.locator(".cb-pageheader-actions")).toBeInViewport();
      expect(await offsets()).toEqual(initial);
      await page.keyboard.press("Escape");
      await expect(summary).toHaveAttribute("aria-expanded", "false");
      await expect(summary).toBeFocused();
    });
    for (const hasTouch of [false, true]) {
      test.describe(hasTouch ? "touch" : "mouse", () => {
        test.use({ hasTouch });
        for (const width of hasTouch ? [320] : [320, 1440]) {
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
            const height = hasTouch ? "52px" : "36px";
            await expect(slot).toHaveCSS("height", height);
            const selectAll = table.getByRole("checkbox").first();
            if (hasTouch) await selectAll.tap();
            else await selectAll.click();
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
                await row.evaluate((e) =>
                  Number.parseFloat(getComputedStyle(e).transitionDuration),
                ),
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
  });
}

test("pinned and scrolling cells share the hover transition on entry and exit", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openTemplate(page, "list", 1440);
  const row = page.locator(".cb-table-row").first();
  await expect(row).toHaveCSS("transition-duration", "0.12s");
  const idle = await row.evaluate((e) => getComputedStyle(e).backgroundColor);
  for (const enter of [true, false]) {
    const start = await row.evaluate((e, entering) => {
      const color = getComputedStyle(e).backgroundColor;
      // Freeze on the event itself so a slow worker cannot miss the 120 ms transition.
      e.addEventListener(
        entering ? "pointerenter" : "pointerleave",
        () => {
          for (const animation of e.getAnimations()) animation.pause();
        },
        { once: true },
      );
      return color;
    }, enter);
    if (enter) await row.hover();
    else await page.mouse.move(1, 1);
    const sample = await row.evaluate((e) => {
      const pinned = e.querySelectorAll("td")[1];
      const adjacent = e.querySelectorAll("td")[2];
      if (!pinned || !adjacent) throw new Error("Expected pinned and scrolling cells");
      const animation = e
        .getAnimations()
        .find((a) => a instanceof CSSTransition && a.transitionProperty === "--cb-row-ground");
      if (!animation) throw new Error("Missing row transition");
      animation.currentTime = 60;
      const mid = getComputedStyle(e).backgroundColor;
      const sticky = getComputedStyle(pinned).position;
      const layer = getComputedStyle(pinned).backgroundImage;
      const other = getComputedStyle(adjacent).getPropertyValue("--cb-row-ground").trim();
      animation.finish();
      return { mid, sticky, layer, other, end: getComputedStyle(e).backgroundColor };
    });
    expect(sample.sticky).toBe("sticky");
    expect(sample.layer).toContain(sample.mid);
    expect(sample.other).toBe(sample.mid);
    expect(sample.mid).not.toBe(start);
    expect(sample.mid).not.toBe(sample.end);
    expect(sample.end).not.toBe(start);
    if (!enter) expect(sample.end).toBe(idle);
  }
});

for (const width of [390, 840]) {
  test(`list facet focus follows the visible rail and Filter button at ${width}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openTemplate(page, "list", 1440);
    const filter = page.locator('.cb-body [data-rail-fit="button"] button');
    const rail = page.locator('.cb-body [data-rail-fit="inline"]');
    const sheet = page.getByRole("dialog");
    const draft = (root: Locator) => root.getByRole("checkbox", { name: "草稿" });
    await draft(rail).press("Space");
    await expect(draft(rail)).toBeChecked();
    await page.setViewportSize({ width, height: 800 });
    await expect(filter).toBeVisible();
    await expect(filter).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(draft(sheet)).toBeChecked();
    await draft(sheet).focus();
    await page.setViewportSize({ width: 1440, height: 800 });
    await expect(rail).toBeVisible();
    await expect(draft(sheet)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(draft(rail)).toBeFocused();
    await expect(draft(rail)).toBeChecked();
  });

  test(`list facet focus stays in the open Filter sheet when resizing to ${width}`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openTemplate(page, "list", width === 390 ? 840 : 390);
    const filter = page.locator('.cb-body [data-rail-fit="button"] button');
    const sheet = page.getByRole("dialog");
    const draft = sheet.getByRole("checkbox", { name: "草稿" });
    await filter.press("Enter");
    await draft.press("Space");
    await page.setViewportSize({ width, height: 800 });
    await expect(sheet).toHaveClass(width === 390 ? /cb-bsheet/ : /cb-sheet/);
    await expect(draft).toBeFocused();
    await expect(draft).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(filter).toBeVisible();
    await expect(filter).toBeFocused();
  });
}

test("list facet focus can tab back to Filter while its nonmodal sheet stays open", async ({
  page,
  browserName,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openTemplate(page, "list", 840);
  const filter = page.locator('.cb-body [data-rail-fit="button"] button');
  const sheet = page.getByRole("dialog");
  const scope = page.getByRole("combobox", { name: "来源" });
  await filter.press("Enter");
  await expect(sheet).toBeVisible();
  await scope.focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(filter).toBeFocused();
  await expect(sheet).toBeVisible();
});

test("list facet focus follows the inline choice while a nonmodal sheet stays open", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openTemplate(page, "list", 840);
  const filter = page.locator('.cb-body [data-rail-fit="button"] button');
  const rail = page.locator('.cb-body [data-rail-fit="inline"]');
  const sheet = page.getByRole("dialog");
  const scope = page.getByRole("combobox", { name: "来源" });
  const draft = (root: Locator) => root.getByRole("checkbox", { name: "草稿" });

  await filter.press("Enter");
  await expect(sheet).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 800 });
  await draft(rail).press("Space");
  await expect(draft(rail)).toBeFocused();
  await page.setViewportSize({ width: 840, height: 800 });
  await expect(rail).toBeHidden();
  await expect(draft(sheet)).toBeFocused();
  await expect(draft(sheet)).toBeChecked();

  await scope.focus();
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(rail).toBeVisible();
  await expect(scope).toBeFocused();
  await page.setViewportSize({ width: 840, height: 800 });
  await expect(rail).toBeHidden();
  await expect(scope).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(filter).toBeFocused();
});

test("list facets survive reopening the sheet and switching between sheet and rail", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openTemplate(page, "list", 840);
  const filter = page.locator('.cb-body [data-rail-fit="button"] button');
  const sheet = page.getByRole("dialog");
  const rail = page.locator('.cb-body [data-rail-fit="inline"]');
  const draft = (root: Locator) => root.getByRole("checkbox", { name: "草稿" });

  await filter.click();
  await draft(sheet).press("Space");
  await expect(draft(sheet)).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await filter.click();
  await expect(draft(sheet)).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(draft(rail)).toBeChecked();
  await rail.getByRole("checkbox", { name: "已停用" }).press("Space");
  await page.setViewportSize({ width: 390, height: 800 });
  await filter.click();
  await expect(draft(sheet)).toBeChecked();
  await expect(sheet.getByRole("checkbox", { name: "已停用" })).toBeChecked();
});

for (const javaScriptEnabled of [false, true]) {
  test.describe(javaScriptEnabled ? "hydrated records" : "server records", () => {
    test.use({ javaScriptEnabled });
    test("one frame includes filters and table", async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/dev/ui/templates/list");
      if (javaScriptEnabled) await expect(page.locator("[data-ref-pending]")).toHaveCount(0);
      const records = page.locator(".cb-list-records");
      await expect(records).toHaveCSS("border-left-width", "1px");
      await expect(records.locator(".cb-list-filters")).toHaveCSS("padding-left", "12px");
      await expect(records.locator(".cb-table-box")).toHaveCSS("border-left-width", "0px");

      const body = page.locator(".cb-body");
      const rail = body.locator('[data-rail-fit="inline"]');
      const filter = body.locator('[data-rail-fit="button"] button');
      // Zoom can leave a fractional CSS pixel between the last two integer widths.
      for (const width of [791, 791.5, 792]) {
        await body.evaluate((el, w) => {
          el.style.width = `${w}px`;
        }, width);
        await expect(body).toHaveCSS("width", `${width}px`);
        await expect(width < 792 ? filter : rail).toBeVisible();
        await expect(width < 792 ? rail : filter).toBeHidden();
      }
    });
  });
}

test("pinned headers do not cover the page loading indicator", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/dev/ui/reference/table");
  const bar = page.locator(
    '[data-ref-block="table-paged-loading"] [data-part="table-loading-bar"]',
  );
  await bar.scrollIntoViewIfNeeded();
  const visible = await bar.evaluate((e) => {
    // Include the non-interactive indicator in hit testing without changing its stacking order.
    const previous = e.style.pointerEvents;
    e.style.pointerEvents = "auto";
    try {
      const rect = e.getBoundingClientRect();
      return [0.05, 0.5, 0.95].map(
        (f) => document.elementFromPoint(rect.left + rect.width * f, rect.top + 1) === e,
      );
    } finally {
      e.style.pointerEvents = previous;
    }
  });
  expect(visible).toEqual([true, true, true]);
});

test("a resizing WebView keeps the focused field above sticky actions", async ({ page }) => {
  await openTemplate(page, "form", 402);
  const field = page.locator(".cb-body-frame textarea").first();
  await field.focus();
  await page.setViewportSize({ width: 402, height: 477 });
  await expect(field).toBeFocused();
  await expect
    .poll(() =>
      field.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const row = document.querySelector(".cb-actionrow")?.getBoundingClientRect();
        return row !== undefined && box.top >= 0 && box.bottom < row.top;
      }),
    )
    .toBe(true);
});

test("list search stays visible when the keyboard shrinks the layout viewport", async ({
  page,
}) => {
  await openTemplate(page, "list", 402);
  const search = page.locator(".cb-table-toolbar input").first();
  await search.focus();
  await page.setViewportSize({ width: 402, height: 477 });
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-head-primary="true"] > .cb-btn')).not.toHaveCSS(
    "position",
    "fixed",
  );
});

test("a tall editor keeps its first line below the compact title", async ({ page }) => {
  await openTemplate(page, "form", 402);
  const editor = page.locator(".cb-body-frame textarea").last();
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.rows = 16;
    el.setSelectionRange(0, 0);
    el.focus();
  });
  await page.setViewportSize({ width: 402, height: 477 });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect
    .poll(() => editor.evaluate((el) => el.getBoundingClientRect().top))
    .toBeGreaterThan(40);
});

test("compact Web keeps navigation in flow and the list primary in the page header", async ({
  page,
}) => {
  await openTemplate(page, "list", 390);
  const primary = page.locator('[data-head-primary="true"] > .cb-btn');
  await expect(primary).toBeVisible();
  await expect(primary).not.toHaveCSS("position", "fixed");
  const path = page.locator('[data-part="web-path"]');
  await expect(path).toBeVisible();
  const row = page.locator(".cb-shell-float");
  await expect(row).toHaveCSS("position", "static");
  await expect(page.locator(".cb-shell-main")).toHaveCSS("animation-name", "none");
  for (const width of [320, 390, 599]) {
    await page.setViewportSize({ width, height: 800 });
    const title = await page.locator(".cb-pageheader-title").first().boundingBox();
    const action = await primary.boundingBox();
    expect(
      title &&
        action &&
        title.y < action.y + action.height &&
        title.y + title.height > action.y &&
        action.x + action.width <= width,
    ).toBe(true);
  }
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(path).toBeHidden();
});

test("compact list reserves the loading action only where it stays in flow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/dev/ui/reference/page-header");
  const slots = page.locator(
    '[data-ref-block="page-header-narrow-loading"] .cb-pageheader-actions',
  );
  // Let React finish hydrating before changing the shared fixture's child list.
  await expect(page.locator("[data-ref-pending]")).toHaveCount(0);
  // Exercise the list form with only its primary slot on the shared loading fixture.
  await slots.evaluate((el) => {
    el.setAttribute("data-form", "fab");
    el.querySelector('.cb-class-form[data-class-form="compact"] > :first-child')?.remove();
  });
  const primary = slots.locator('[data-class-form="compact"] .cb-skeleton-box');
  await expect(primary).toHaveCount(1);
  await expect(primary).toBeVisible();
  for (const attr of ["data-native-nav", "data-shell"]) {
    await page.evaluate((key) => document.documentElement.setAttribute(key, "desktop"), attr);
    await expect(primary).toBeHidden();
    await expect(slots).toHaveCSS("display", "contents");
    await page.evaluate((key) => document.documentElement.removeAttribute(key), attr);
    await expect(primary).toBeVisible();
  }
});

test("a compact project card keeps the short title, attention and status readable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 804 });
  await page.goto("/dev/ui/reference/card-grid");
  const block = page.locator('[data-ref-block="card-grid-narrow-attention"]');
  const head = block.locator(".cb-object-card-head").first();
  await expect(head).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [390, 375, 320]) {
    await page.setViewportSize({ width, height: 804 });
    // The catalog block has a fixed width. Exercise the available width of a real page.
    await block.evaluate((el, w) => {
      el.style.width = `${w}px`;
    }, width);
    const parts = head.locator(".cb-object-card-name, .cb-object-chip, .cb-object-card-state");
    await expect(parts).toHaveCount(4);
    for (const part of await parts.all()) {
      expect.soft(await part.evaluate((el) => el.clientWidth >= el.scrollWidth)).toBe(true);
    }
    expect.soft(await head.evaluate((el) => el.clientWidth >= el.scrollWidth)).toBe(true);
  }
});

test("compact page header retains one baseline under its scrolling tabs", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 804 });
  await page.goto("/dev/ui/reference/page-header");
  const row = page.locator('[data-ref-block="page-header-narrow"] .cb-pageheader-tabs');
  await expect(row).toHaveCSS("border-bottom-width", "1px");
  await expect(row.getByRole("tablist")).toHaveCSS("border-bottom-width", "0px");
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "touch" : "mouse", () => {
    test.use({ hasTouch, reducedMotion: "reduce" });

    for (const rotate of hasTouch ? [false, true] : [false]) {
      const scenario = rotate ? "rotation and Back" : "a narrow resize and Escape";
      test(`an open select keeps its filter visible through ${scenario}`, async ({ page }) => {
        const compact = { width: 320, height: 640 };
        const landscape = { width: 640, height: 320 };
        await page.setViewportSize(rotate ? compact : { width: 1440, height: 844 });
        await page.goto("/dev/ui/components");
        const select = page.locator('button.cb-select[value="model-80"]');
        await expect(select).toBeVisible();
        await expect(page.locator("[data-ref-pending]")).toHaveCount(0);
        await page.evaluate(() => document.fonts.ready);
        await select.evaluate((el) => el.scrollIntoView({ block: "center" }));
        const filter = page.locator("input.cb-cmenu-filter");
        if (hasTouch) {
          await select.tap();
          await expect(page.getByRole("option", { selected: true })).toBeFocused();
          await filter.tap();
        } else {
          await select.press("Enter");
        }
        await expect(filter).toBeFocused();
        await page.keyboard.type("080");
        await expect(page.getByRole("option")).toHaveCount(1);

        for (const size of rotate ? [landscape, compact] : [compact]) {
          await page.setViewportSize(size);
          if (hasTouch) {
            // Leaving compact releases the overlay entry and can restore its old scroll position.
            await expect
              .poll(() => page.evaluate(() => !!history.state?.cbOverlay))
              .toBe(size === compact);
          }
          await expect(select).toBeInViewport({ ratio: 1 });
          await expect(filter).toBeInViewport({ ratio: 1 });
          await expect(filter).toBeFocused();
          await expect(filter).toHaveValue("080");
        }

        if (rotate) await page.evaluate(() => history.back());
        else await page.keyboard.press("Escape");
        if (hasTouch)
          await expect.poll(() => page.evaluate(() => !!history.state?.cbOverlay)).toBe(false);
        await expect(select).toBeFocused();
        await expect(select).toBeInViewport({ ratio: 1 });
        await expect(select).toHaveAttribute("aria-expanded", "false");
        await expect(select).toHaveAttribute("value", "model-80");
      });
    }

    test("the focused field stays visible when the form changes scroll containers", async ({
      page,
    }) => {
      await openTemplate(page, "form", 390);
      const field = page.locator("main .cb-stepper input");
      if (hasTouch) await field.tap();
      else await field.click();
      for (const width of [720, 1440, 390, 600, 599]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(page.locator(".cb-shell").first()).toHaveAttribute(
          "data-cap-state",
          width < 600 ? /size=compact/ : width <= 840 ? /size=medium/ : /size=expanded/,
        );
        await expect(field).toBeFocused();
        await expect(field).toBeInViewport({ ratio: 1 });
        await expect
          .poll(() =>
            field.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              return [rect.top + 1, rect.bottom - 1].every(
                (y) => document.elementFromPoint(rect.x + rect.width / 2, y) === el,
              );
            }),
          )
          .toBe(true);
      }
    });

    test("the focused field stays visible for custom controls across scroll containers", async ({
      page,
    }) => {
      await openTemplate(page, "form", 390);
      for (const role of ["combobox", "slider"] as const) {
        const field = page.getByRole("main").getByRole(role).first();
        await field.focus();
        for (const width of [600, 390]) {
          await page.setViewportSize({ width, height: 360 });
          await expect(page.locator(".cb-shell").first()).toHaveAttribute(
            "data-cap-state",
            width < 600 ? /size=compact/ : /size=medium/,
          );
          await expect(field).toBeFocused();
          await expect
            .poll(() =>
              field.evaluate((el) => {
                const rect = el.getBoundingClientRect();
                return [rect.top + 1, rect.bottom - 1].every((y) =>
                  el.contains(document.elementFromPoint(rect.left + rect.width / 2, y)),
                );
              }),
            )
            .toBe(true);
        }
      }
    });

    test("form fields preserve touch targets without stretching their visible borders", async ({
      page,
    }) => {
      await openTemplate(page, "form", 320);
      const fields = page.locator("main .cb-field :is(.cb-input, .cb-select, .cb-stepper)");
      await expect(fields).toHaveCount(4);
      for (const width of [320, 720, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(page.locator(".cb-shell").first()).toHaveAttribute(
          "data-cap-state",
          width < 600 ? /size=compact/ : width <= 840 ? /size=medium/ : /size=expanded/,
        );
        if (width >= 720) {
          await expect(
            page.locator("main .cb-pageheader-actions .cb-btn:not(.cb-icon-btn)").first(),
          ).toHaveCSS("height", hasTouch ? "32px" : "28px");
        }
        if (hasTouch) {
          await expect(page.locator("main .cb-slider-number")).toHaveCSS("height", "32px");
        }
        for (const field of await fields.all()) {
          await expect(field).toHaveCSS("height", hasTouch ? "32px" : "28px");
          if (!hasTouch) continue;
          const target = field.locator("input");
          if (await target.count()) {
            await expect(target).toHaveCSS("font-size", "16px");
            await expectTouchEdges(target);
          } else {
            await expectTouchEdges(field);
          }
        }
      }
    });

    if (hasTouch) {
      test("sheet header icon links stay square beside the close button", async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto("/dev/ui/overlays/sheet");
        const actions = page.locator(".cb-sheet-actions");
        const link = actions.locator(".cb-sheet-open");
        await expect(link).toBeVisible();
        for (const width of [390, 720, 1440]) {
          await page.setViewportSize({ width, height: 844 });
          await expect(link).toHaveCSS("width", "44px");
          await expect(link).toHaveCSS("height", "44px");
          await expect(actions.getByRole("button")).toHaveCSS("height", "44px");
        }
      });

      test("number fields keep the focus and disabled paint inside their touch area", async ({
        page,
      }) => {
        await openTemplate(page, "form", 390);
        const slider = page.locator("main .cb-slider-number");
        const input = slider.locator("input");
        await input.tap();
        await expect(input).toBeFocused();
        await expect(slider).not.toHaveCSS("box-shadow", "none");
        await input.blur();
        await input.evaluate((el: HTMLInputElement) => {
          el.disabled = true;
        });
        await expect(input).toBeDisabled();
        await expect(slider).toHaveCSS(
          "background-color",
          await page
            .locator("main .cb-input[data-state=disabled]")
            .evaluate((el) => getComputedStyle(el).backgroundColor),
        );
        await expect(input).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(slider).toHaveCSS("height", "32px");
        const controls = page.locator(
          "main .cb-field :is(.cb-slider, .cb-slider-input, .cb-stepper-btn)",
        );
        await expect(controls).toHaveCount(4);
        for (const control of await controls.all()) {
          await expectTouchEdges(control);
        }
      });
    }

    for (const name of ["form", "wizard"]) {
      test(`${name} keeps short Web actions on one line across the compact breakpoint`, async ({
        page,
      }) => {
        await openTemplate(page, name, 320);
        const actions = page.locator(".cb-actionrow").getByRole("button");
        await expect(actions).toHaveCount(3);
        for (const width of [320, 390, 599, 600, 720]) {
          await page.setViewportSize({ width, height: 620 });
          await expect
            .poll(() =>
              actions.evaluateAll((buttons, touch) => {
                const rects = buttons.map((button) => button.getBoundingClientRect());
                const offset = touch ? 21 : 12;
                return (
                  buttons.length === 3 &&
                  buttons.every((button, i) => {
                    const rect = rects[i];
                    const prev = rects[i - 1];
                    return (
                      rect?.height === 28 &&
                      rect.top === rects[0]?.top &&
                      (!prev || prev.right < rect.left) &&
                      [-offset, offset].every((dy) =>
                        button.contains(
                          document.elementFromPoint(
                            rect.x + rect.width / 2,
                            rect.y + rect.height / 2 + dy,
                          ),
                        ),
                      )
                    );
                  })
                );
              }, hasTouch),
            )
            .toBe(true);
        }
      });
    }

    if (hasTouch) {
      test("the inbox action bar leaves the full height of each touch target reachable", async ({
        page,
      }) => {
        for (const width of [1440, 320]) {
          await page.setViewportSize({ width, height: 800 });
          await page.goto("/dev/ui/templates/inbox");
          await expect(page.locator('[data-template="InboxPage"]')).toBeVisible();
          await page.evaluate(() => document.fonts.ready);
          const actions = page.locator(".cb-actionrow:visible").getByRole("button");
          const row = page.locator(".cb-ld-row").nth(1);
          if (width === 320) {
            await row.tap();
            const detail = page.locator('[data-part="detail-pane"]');
            await expect(detail.getByText("doc.sign", { exact: true })).toBeVisible();
            await expect(detail.getByText(/客户申请退款/)).toHaveCount(0);
          }
          await expect(actions).toHaveCount(3);
          await expect
            .poll(() =>
              actions.evaluateAll(
                (buttons) =>
                  buttons.length === 3 &&
                  buttons.every((button) => {
                    const rect = button.getBoundingClientRect();
                    return [-21, 21].every((dy) =>
                      button.contains(
                        document.elementFromPoint(
                          rect.x + rect.width / 2,
                          rect.y + rect.height / 2 + dy,
                        ),
                      ),
                    );
                  }),
              ),
            )
            .toBe(true);
          if (width === 320) {
            await page.getByRole("button", { name: /^(返回|Back)$/ }).tap();
            await expect(row).toBeVisible();
            await expect(actions).toHaveCount(0);
          }
        }
      });
    }

    test("settings keeps Cancel and Save together and reachable across the compact breakpoint", async ({
      page,
    }) => {
      await openTemplate(page, "settings", 320);
      const row = page.locator(".cb-actionrow");
      const actions = row.getByRole("button");
      await expect(actions).toHaveCount(2);
      for (const width of [320, 599, 600, 720]) {
        await page.setViewportSize({ width, height: 620 });
        await expect
          .poll(() =>
            actions.evaluateAll((buttons, touch) => {
              const [cancel, save] = buttons.map((button) => button.getBoundingClientRect());
              if (!cancel || !save) return false;
              return (
                cancel.top === save.top &&
                cancel.right < save.left &&
                buttons.every((button) => {
                  const rect = button.getBoundingClientRect();
                  const x = rect.left + rect.width / 2;
                  const y = rect.top + rect.height / 2;
                  const offset = touch ? 21 : 12;
                  return (
                    rect.height === 28 &&
                    [-offset, offset].every((dy) =>
                      button.contains(document.elementFromPoint(x, y + dy)),
                    )
                  );
                })
              );
            }, hasTouch),
          )
          .toBe(true);
      }
      await page.setViewportSize({ width: 320, height: 620 });
      const label = actions.last().locator(".cb-btn-body");
      await label.evaluate((body) => {
        const text = body.firstChild;
        if (text?.nodeType !== Node.TEXT_NODE) throw new Error("Expected the button label");
        text.nodeValue = "Save changes and keep editing the current organization";
      });
      await expect(label).toBeInViewport({ ratio: 1 });
      await expect
        .poll(() =>
          row.evaluate((element) => {
            const buttons = Array.from(element.querySelectorAll("button"));
            return (
              (buttons.at(-1)?.offsetHeight ?? 0) > 28 &&
              buttons.every((button) => {
                // The invisible hit area extends outside the button. Check the label itself.
                const body = button.querySelector<HTMLElement>(".cb-btn-body");
                return (
                  body &&
                  body.scrollHeight <= button.clientHeight &&
                  body.scrollWidth <= body.clientWidth &&
                  button.scrollWidth <= button.clientWidth
                );
              }) &&
              element.scrollWidth <= element.clientWidth
            );
          }),
        )
        .toBe(true);
    });

    test("web conversation title clears the transcript and keeps its menu reachable", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 780 });
      const header = page.locator('[data-part="title-bar"]');
      const title = header.locator('[data-part="title"]');
      const more = header.locator('[data-part="title-overflow"] button');
      for (const state of ["flow", "new", "thread"]) {
        await page.goto(`/dev/ui/templates/conversation?state=${state}`);
        await expect(page.locator('.cb-shell[data-surface="chat"]')).toBeVisible();
        // The server starts on the file panel. Wait for the long transcript before measuring it.
        if (state === "flow")
          await expect(page.locator("[data-prompt-key]").first()).toBeAttached();
        if (state === "thread")
          await expect(page.locator(".cb-conv-page")).toHaveAttribute("data-right", "none");
        if (state === "new") await expect(header).toHaveAttribute("data-new", "true");
        await expect(page.locator('[data-part="pushed"]')).toHaveCount(0);
        await expect(header).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        for (const width of [320, 390, 599, 600]) {
          await page.setViewportSize({ width, height: 780 });
          await expect(title).toBeVisible();
          await expect(title).toHaveCSS("box-shadow", "none");
          // Resizing crosses the shell and conversation breakpoints in separate frames.
          const metrics = () =>
            page.locator(".cb-conv-main").evaluate((main) => {
              const bar = main.querySelector(".cb-title-bar")?.getBoundingClientRect();
              const scroll = main.querySelector(".cb-conv-scroll")?.getBoundingClientRect();
              if (!bar || !scroll) throw new Error("Missing conversation layout");
              return [scroll.top - bar.bottom, main.scrollWidth - main.clientWidth];
            });
          await expect.poll(async () => (await metrics())[0]).toBeGreaterThanOrEqual(0);
          await expect.poll(async () => (await metrics())[1]).toBe(0);
          if (state === "new" || width >= 600) {
            await expect(more).toBeHidden();
            continue;
          }
          await expect(more).toBeInViewport({ ratio: 1 });
          await expect(more).toHaveCSS("box-shadow", "none");
          if (state !== "flow") continue;
          if (width === 320) {
            await page.evaluate(() => {
              document.documentElement.style.setProperty("--cb-shell-inset-top", "21px");
            });
            await expect(header).toHaveCSS("margin-top", "21px");
            await title.locator(".cb-title-text").evaluate((node) => {
              node.textContent = "UnbrokenTitle".repeat(32);
            });
            const titleBounds = await title.boundingBox();
            const moreBounds = await more.boundingBox();
            if (!titleBounds || !moreBounds) throw new Error("Missing title or overflow action");
            expect(titleBounds.y).toBe(21);
            expect(moreBounds.y).toBe(titleBounds.y);
            expect(moreBounds.height).toBeGreaterThanOrEqual(44);
            expect(titleBounds.x + titleBounds.width).toBeLessThanOrEqual(moreBounds.x);
            if (hasTouch) await title.tap();
            else await title.press("Enter");
            await expect(title).toHaveAttribute("aria-expanded", "true");
            await page.keyboard.press("Escape");
            await expect(title).toHaveAttribute("aria-expanded", "false");
            if (!hasTouch) await expect(title).toBeFocused();
          }
          if (hasTouch) await more.tap();
          else await more.press("Enter");
          const properties = page.getByText("属性面板", { exact: true }).filter({ visible: true });
          await expect(properties).toBeVisible();
          await properties.click();
          await expect(page.locator('[data-part="pushed"]')).toBeVisible();
          await page.getByRole("button", { name: "返回" }).click();
          await expect(page.locator('[data-part="pushed"]')).toHaveCount(0);
          await expect(more).toBeVisible();
        }
      }
    });
  });
}

test.describe("narrow trace labels", () => {
  test.use({ locale: "en" });

  test("nested spans leave room for a recognizable name beside status and time", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/dev/ui/templates/trace");
    const tree = page.locator(".cb-waterfall");
    await expect(tree).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const model = tree.locator('[data-span="m1"]');
      await expect(model).toHaveAccessibleName(/model-fake.*9,214/);
      await expect(model.locator(".cb-waterfall-meta")).toHaveAttribute("title", "↑9,214 ↓312");
      const name = model.locator(".cb-waterfall-label");
      // Keep the model family readable even when the version needs an ellipsis.
      expect(await name.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(64);
      const waits = tree.locator('[data-kind="wait"] .cb-waterfall-label');
      await expect(waits).toHaveCount(2);
      expect(
        await waits.evaluateAll((labels) => labels.every((el) => el.scrollWidth <= el.clientWidth)),
      ).toBe(true);
      const rows = tree.getByRole("treeitem");
      await expect(rows.first()).toBeVisible();
      expect(
        await rows.evaluateAll((items) =>
          items.every(
            (row) =>
              row instanceof HTMLElement &&
              row.offsetHeight === 44 &&
              row.scrollWidth <= row.clientWidth,
          ),
        ),
      ).toBe(true);
    }
  });
});

for (const [catalog, selector] of [
  ["provider-list", '[data-ref-block="provider-list-compact-providers"] .cb-item-list-title'],
  [
    "item-list",
    '[data-ref-block="item-list-rows"] .cb-item-list-row:has(.cb-item-list-status) .cb-item-list-title',
  ],
  [
    "card-grid",
    '[data-ref-block="card-grid-narrow-attention"] .cb-object-card-link .cb-object-card-name',
  ],
] as const) {
  test(`long service names stay readable beside state in ${catalog}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 740 });
    await page.goto(`/dev/ui/reference/${catalog}`);
    const title = page.locator(selector).first();
    await expect(title).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const result = await title.evaluate((el) => {
      const block = el.closest<HTMLElement>("[data-ref-block]");
      const row = el.closest<HTMLElement>(".cb-item-list-row, .cb-object-card-head");
      if (!block || !row) throw new Error("Missing reference row");
      block.style.width = "320px";
      const state = row.querySelector(".cb-object-card-state");
      if (state) {
        // Model a service card using the linked reference card without project chips.
        row.querySelector(".cb-object-card-chips")?.remove();
        state.textContent = "Deployment configuration missing";
      }
      el.textContent = "ModelStudioInternationalServiceName · 模型服务";
      const slots = [...block.querySelectorAll(".cb-provider-switch")];
      const edges = slots.map((slot) => slot.getBoundingClientRect().right);
      return {
        reserved: !state || el.clientWidth >= row.clientWidth * 0.35 - 1,
        aligned:
          !row.matches(".cb-provider-row") ||
          (edges.length > 1 && Math.max(...edges) - Math.min(...edges) <= 1),
        clipped: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
        overflow: row.scrollWidth > row.clientWidth + 1,
      };
    });
    expect(result).toEqual({ clipped: false, overflow: false, reserved: true, aligned: true });
    if (catalog === "provider-list") {
      const first = page
        .locator('[data-ref-block="provider-list-compact-providers"] .cb-provider-row')
        .first();
      await first.locator('[data-part="provider-menu"]').click({ trial: true });
      await first.getByRole("switch").click({ trial: true });
    }
  });
}

test("Escape closes the filter sheet without leaving an external search field", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openTemplate(page, "list", 840);
  await page.locator('.cb-body [data-rail-fit="button"] button').press("Enter");
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  const search = page.locator(".cb-table-toolbar input").first();
  await search.focus();
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(search).toBeFocused();
});
