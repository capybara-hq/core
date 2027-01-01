import { expect, type Locator, type Page } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

// Measure the real frame and the shared leading edge of place icons, uploads and draft.
const block = (page: Page, id: string) => page.locator(`[data-ref-block="composer-${id}"]`);

async function box(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("no box");
  return { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height };
}

/** The field's padding box: its border box less the 1px border. */
async function inner(field: Locator) {
  const b = await box(field);
  return { left: b.left + 1, top: b.top + 1, right: b.right - 1, bottom: b.bottom - 1 };
}

test("1280: the corner controls sit 8 from the field's edges and the text starts 12 in", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "place");
  const field = await inner(b.locator('[data-part="composer-field"]'));
  const attach = await box(b.getByRole("button", { name: "添加附件" }));
  const send = await box(b.locator('[data-part="send"]'));
  const editor = await box(b.locator('[data-part="composer-editor"]'));
  expect(attach.left - field.left).toBeCloseTo(8, 0);
  expect(field.bottom - attach.bottom).toBeCloseTo(8, 0);
  expect(field.right - send.right).toBeCloseTo(8, 0);
  expect(field.bottom - send.bottom).toBeCloseTo(8, 0);
  expect(editor.left - field.left).toBeCloseTo(12, 0);

  expect(editor.top - field.top).toBeCloseTo(8, 0);
});

for (const width of [320, 390, 1280]) {
  test(`${width}: the place tray wraps the field and aligns its first icon to the draft`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await openInteractive(page, "/dev/ui/reference/composer");
    const b = block(page, width < 600 ? "compact-place" : "place");
    if (width === 320)
      await b.locator(".cb-composer").evaluate((el) => {
        el.style.maxWidth = "288px";
      });
    const frame = await box(b.locator('[data-part="composer"]'));
    const tray = await box(b.locator('[data-part="composer-place"]'));
    const field = await box(b.locator('[data-part="composer-field"]'));
    const editor = await box(b.locator('[data-part="composer-editor"]'));
    const deviceButton = b.locator('[data-part="composer-place-full"]').getByRole("button").first();
    const device = await box(deviceButton);
    const icon = await box(deviceButton.locator(".cb-icon").first());
    expect(field.left - frame.left).toBeCloseTo(3, 0);
    expect(frame.right - field.right).toBeCloseTo(3, 0);
    expect(frame.bottom - field.bottom).toBeCloseTo(3, 0);
    expect(field.top - tray.top).toBeCloseTo(32, 0);
    expect(device.bottom - device.top).toBeCloseTo(24, 0);
    expect(device.left - frame.left).toBeCloseTo(9, 0);
    expect(device.top - tray.top).toBeCloseTo(field.top - device.bottom, 0);
    expect(icon.left).toBeCloseTo(editor.left, 0);
    expect(icon.left - frame.left).toBeCloseTo(16, 0);
    if (width === 1280) {
      await deviceButton.hover();
      await expect(deviceButton).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
  });
}

test("1280: a locked device keeps its icon aligned with the draft", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "place-locked");
  const editor = await box(b.locator('[data-part="composer-editor"]'));
  const icon = await box(b.locator('[data-part="composer-place-full"] .cb-icon').first());
  expect(icon.left).toBeCloseTo(editor.left, 0);
});

test("1280: the attachment strip takes the field's top start corner", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "attachments");
  const field = await inner(b.locator('[data-part="composer-field"]'));
  const strip = await box(b.locator(".cb-attachment-strip"));
  expect(strip.left - field.left).toBeCloseTo(12, 0);
  expect(strip.top - field.top).toBeCloseTo(8, 0);
});

for (const width of [320, 390]) {
  test(`${width}: model, mode and send share the lower edge without overlap`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openInteractive(page, "/dev/ui/reference/composer");
    const b = block(page, "compact");
    if (width === 320)
      await b.locator(".cb-composer").evaluate((el) => {
        el.style.maxWidth = "288px";
      });
    const field = await inner(b.locator('[data-part="composer-field"]'));
    const editor = await box(b.locator('[data-part="composer-editor"]'));
    const send = await box(b.locator('[data-part="send"]'));
    const controls = b.locator(
      ".cb-composer-attach,.cb-composer-options,.cb-composer-usage,.cb-context-meter,.cb-mode-button",
    );
    const boxes = await Promise.all((await controls.all()).map(box));
    expect(boxes).toHaveLength(4);
    expect(field.right - send.right).toBeCloseTo(8, 0);
    const extras = await box(b.locator(".cb-composer-extras"));
    expect(field.bottom - extras.bottom).toBeCloseTo(8, 0);
    expect(extras.top - send.bottom).toBeCloseTo(6, 0);
    let x = field.left;
    for (const current of [...boxes, send]) {
      expect(current.left).toBeGreaterThanOrEqual(x);
      expect(current.top).toBeGreaterThanOrEqual(editor.bottom);
      expect(current.top + current.bottom).toBeCloseTo(send.top + send.bottom, 0);
      x = current.right;
    }
  });
}

for (const width of [390, 720, 1280]) {
  test(`effort belongs to the model at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openInteractive(page, "/dev/ui/reference/composer");
    const b = block(
      page,
      width === 390 ? "compact-place" : width === 720 ? "place-medium" : "place",
    );
    const mode = b.locator('[data-part="mode-button"]');
    if (width === 390) {
      const options = b.locator('[data-part="composer-options"]');
      await expect(options.locator('[data-part="options-effort"]')).toBeVisible();
      await options.click();
      const sheet = page.getByRole("dialog").filter({ has: page.locator('[data-group="effort"]') });
      await expect(sheet.locator('[data-group="effort"]')).toBeVisible();
      await expect(sheet.locator('[data-group="permission"]')).toHaveCount(0);
    } else {
      const model = b.locator('[data-part="composer-pickers"] button');
      expect((await box(model)).right).toBeLessThanOrEqual((await box(mode)).left);
      await model.click();
      await expect(
        page.locator('[role="menu"] [data-part="menu-segments"]:visible').first(),
      ).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await mode.click();
    const menu = page
      .locator('[role="menu"]:visible')
      .filter({ has: page.locator('[data-part="menu-item"]') });
    await expect(menu.first()).toBeVisible();
    await expect(menu.locator('[data-part="menu-segments"]')).toHaveCount(0);
  });
}

test("320: the running hint clears the stop action and does not overflow the field", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "running");
  const composer = b.locator(".cb-composer");
  await composer.evaluate((el) => {
    el.style.maxWidth = "288px";
  });
  const field = await inner(b.locator('[data-part="composer-field"]'));
  const hint = await box(b.locator(".cb-composer-editor-placeholder"));
  const stop = await box(b.locator('[data-part="stop"]'));
  expect(field.right - stop.right).toBeCloseTo(8, 0);
  expect(field.bottom - stop.bottom).toBeCloseTo(8, 0);
  expect(stop.top - hint.bottom).toBeGreaterThanOrEqual(8);
  expect(await composer.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});

// Render the controlled component against the live catalog styles, without changing
// the reviewed examples or relying on a particular target being available.
const selected = "Review and approve each individual update before any changes";
async function targetFrame(
  page: Page,
  width: number,
  model = false,
  effort = false,
  mapCount?: "idle" | "agents" | "tasks",
) {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AgentsChip, ComposerBox, DesignProvider } = await import("@capybara-hq/design");
  const choice = (label: string, value: string, locked: boolean) => ({
    label,
    selectedId: "target",
    options: [{ id: "target", label: value }],
    ...(locked ? { disabledReason: "Managed by device" } : {}),
    onSelect: async () => ({ status: "applied" as const }),
  });
  const host = block(page, "place");
  const html = renderToStaticMarkup(
    createElement(DesignProvider, {
      locale: "en",
      children: createElement(ComposerBox, {
        segments: [],
        onSubmit() {},
        onChange() {},
        placeholder: "Draft",
        onAttach() {},
        pickers: {},
        ...(mapCount !== undefined
          ? {
              agents: createElement(AgentsChip, {
                count: mapCount === "agents" ? 3 : 0,
                taskCount: mapCount === "tasks" ? 2 : 0,
                running: 0,
                onOpen() {},
              }),
            }
          : {}),
        place: {
          device: { label: "Device", value: "Dev sandbox", groups: [], onPick() {} },
          project: {
            label: "Project",
            value:
              mapCount === undefined
                ? "capybara-core"
                : "capybara-very-long-project-for-a-small-screen",
            groups: [],
            onPick() {},
          },
        },
        selection: {
          scopeKey: "target",
          model: choice("Model", "DeepSeek-V4.1-Flash", model),
          effort: choice("Effort", "Maximum extended thinking", effort),
          mode: { kind: "cloud", ...choice("Mode", selected, false) },
        },
        usage: { context: { pct: 40, over: false } },
        send: { mode: "stop", onClick() {} },
      }),
    }),
  );
  await host.evaluate(
    (el, { markup, size }) => {
      el.innerHTML = markup;
      el.querySelector<HTMLElement>(".cb-composer")?.style.setProperty("width", `${size}px`);
    },
    { markup: html, size: width },
  );
  return host.locator(".cb-composer");
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [320, 390, 1280]) {
    test(`${theme} ${width}: long target labels leave usage and stop reachable`, async ({
      page,
      baseURL,
    }) => {
      await page
        .context()
        .addCookies([{ name: "cb-theme", value: theme, url: baseURL ?? page.url() }]);
      await page.setViewportSize({ width, height: 844 });
      await openInteractive(page, "/dev/ui/reference/composer");
      const frame = await targetFrame(page, Math.min(width - 16, 550));
      await frame.scrollIntoViewIfNeeded();
      const model = frame.locator(
        width < 600 ? '[data-part="options-model"]' : ".cb-composer-pickers .cb-picker-value",
      );
      const controls = frame.locator(
        ".cb-composer-attach,.cb-composer-usage,.cb-mode-button,.cb-stop",
      );
      await expect(controls).toHaveCount(4);
      if (width < 600) {
        for (const button of await controls.all()) {
          const hits = await button.evaluate((el) => {
            const b = el.getBoundingClientRect();
            return [-21, 0, 21].flatMap((x) =>
              [-21, 0, 21].map((y) =>
                el.contains(
                  document.elementFromPoint(b.x + b.width / 2 + x, b.y + b.height / 2 + y),
                ),
              ),
            );
          });
          expect.soft(hits.every(Boolean), (await button.getAttribute("class")) ?? "").toBeTruthy();
        }
      }
      const label = await box(model);
      expect(label.right - label.left).toBeGreaterThan(30);
      const usage = await box(frame.locator(".cb-composer-usage"));
      const mode = await box(frame.locator(".cb-mode-button"));
      const stop = await box(frame.locator(".cb-stop"));
      expect(label.right).toBeLessThanOrEqual(usage.left);
      expect(usage.right).toBeLessThanOrEqual(mode.left);
      expect(mode.right).toBeLessThanOrEqual(stop.left);
      expect(await frame.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    });
  }
}

test("550: controlled model and effort locks cannot displace the selected mode or stop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  for (const [model, effort] of [
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ] as const) {
    const frame = await targetFrame(page, 550, model, effort);
    expect(await frame.evaluate((el) => el.clientWidth)).toBe(550);
    await expect(
      frame.locator('.cb-composer-pickers span.cb-picker[data-locked="true"]'),
    ).toHaveCount(Number(model) + Number(effort));
    await expect(frame.locator(".cb-mode-button")).toHaveAccessibleName(`Mode: ${selected}`);
    for (const item of await frame
      .locator('.cb-composer-pickers span.cb-picker[data-locked="true"]')
      .all()) {
      await expect(item).toHaveAttribute("title", `${await item.innerText()}: Managed by device`);
    }
    const meter = await box(frame.locator(".cb-composer-usage"));
    const mode = await box(frame.locator(".cb-mode-button"));
    const stop = await box(frame.locator(".cb-stop"));
    expect(meter.right).toBeLessThanOrEqual(mode.left);
    expect(mode.right).toBeLessThanOrEqual(stop.left);
    expect(await frame.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
});

for (const width of [320, 390]) {
  test(`${width}: idle map shares the place tray and an active count stays below the controls`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await openInteractive(page, "/dev/ui/reference/composer");
    for (const count of ["idle", "agents", "tasks"] as const) {
      const frame = await targetFrame(page, width - 32, false, false, count);
      await frame.scrollIntoViewIfNeeded();
      const chip = frame.locator('[data-part="agents-chip"]');
      await chip.focus();
      await expect(chip).toBeFocused();
      const map = await box(chip);
      const tray = await box(frame.locator('[data-part="composer-place"]'));
      const field = await box(frame.locator('[data-part="composer-field"]'));
      expect(await frame.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      if (count !== "idle") {
        expect(map.top).toBeGreaterThan((await box(frame.locator(".cb-stop"))).bottom);
        continue;
      }
      expect(map.top).toBeCloseTo(tray.top, 0);
      expect(map.right - map.left).toBeGreaterThanOrEqual(44);
      expect(map.bottom - map.top).toBeGreaterThanOrEqual(44);
      expect(map.bottom).toBeLessThanOrEqual(field.top);
      expect((await box(frame.locator(".cb-composer-place-full"))).right).toBeLessThanOrEqual(
        map.left,
      );
      expect(
        await chip.evaluate((el) => {
          const b = el.getBoundingClientRect();
          return [2, 22, 42].every((x) =>
            [2, 22, 42].every((y) => el.contains(document.elementFromPoint(b.left + x, b.top + y))),
          );
        }),
      ).toBe(true);
    }
  });
}

test("a short model menu keeps its model and last effort reachable by keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 780, height: 400 });
  await openInteractive(page, "/dev/ui/reference/composer");
  await block(page, "place-medium").locator('[data-part="composer-pickers"] button').click();
  const menu = page
    .locator('[role="menu"]:visible')
    .filter({ has: page.locator(".cb-cmenu-segments") });
  const list = menu.locator(".cb-cmenu-list");
  await expect(list).toBeVisible();
  // Reproduce the space left above a multiline composer in a short window.
  await menu.evaluate((el) =>
    el.style.setProperty("--radix-dropdown-menu-content-available-height", "92px"),
  );
  // A target with no default opens at the first provider heading.
  await list.evaluate((el) => {
    if (!el.querySelector(".cb-cmenu-label")) {
      const heading = document.createElement("div");
      heading.className = "cb-cmenu-label";
      heading.textContent = "Provider";
      el.prepend(heading);
    }
    el.scrollTop = 0;
  });
  await expect(list.locator('[role="menuitemradio"]').first()).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("End");
  const last = menu.locator(".cb-cmenu-segment:not([data-disabled])").last();
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("Home");
  await expect(list.locator('[role="menuitemradio"]:focus')).toBeInViewport({ ratio: 0.99 });
});
