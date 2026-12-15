import { expect, type Locator, type Page, test } from "@playwright/test";
import { openInteractive } from "./reference-page";

/**
 * The composer frame's even inset and the place tray (spec §6.16.2, maintainer review
 * 2026-11-28), measured in the browser on the `/dev/ui/reference/composer` blocks: every corner
 * object sits space.2 (8) from both edges of the field it touches, the text starts 16 in, the
 * tray shows 32 above the field, which overlaps it by radius.md (8), its pickers' text 16 in like
 * the field's, and on a phone send is 6 from
 * the pill's end and bottom edges (concentric with its round end).
 */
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

test("1280: the corner controls sit 8 from the field's edges and the text starts 16 in", async ({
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
  expect(editor.left - field.left).toBeCloseTo(16, 0);
  // the field's padding (8) and the text's own space.1 above it
  expect(editor.top - field.top).toBeCloseTo(12, 0);
});

test("1280: the tray shows 32 above the field, overlapped by 8, its pickers' text 16 in", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "place");
  const tray = await box(b.locator('[data-part="composer-place"]'));
  const field = await box(b.locator('[data-part="composer-field"]'));
  const editor = await box(b.locator('[data-part="composer-editor"]'));
  const deviceButton = b.locator('[data-part="composer-place-full"]').getByRole("button").first();
  const device = await box(deviceButton);
  const text = await box(deviceButton.locator('[data-part="picker-value"]'));
  // a sibling as wide as the field, above it; the field covers its lower 8, 32 show (maintainer
  // decision 2026-11-29)
  expect(tray.left).toBeCloseTo(field.left, 0);
  expect(tray.right).toBeCloseTo(field.right, 0);
  expect(tray.bottom - field.top).toBeCloseTo(8, 0);
  expect(field.top - tray.top).toBeCloseTo(32, 0);
  // the device picker's pill: control.dense (24), 4 from the tray's start and top and from the
  // field's top edge
  expect(device.bottom - device.top).toBeCloseTo(24, 0);
  expect(device.left - tray.left).toBeCloseTo(4, 0);
  expect(device.top - tray.top).toBeCloseTo(4, 0);
  expect(field.top - device.bottom).toBeCloseTo(4, 0);
  // its text starts 16 in (insets count from the field's inner border edge, 1 in from the frame's
  // outer edge; the picker's own 1px border matches it), where the field's text starts
  expect(text.left - (tray.left + 1)).toBeCloseTo(16, 0);
  expect(text.left).toBeCloseTo(editor.left, 0);
  // the hover pill is the selected ground over the whole 24 high box
  await deviceButton.hover();
  await expect(deviceButton).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("1280: a locked tray keeps the text 16 in", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "place-locked");
  const tray = await box(b.locator('[data-part="composer-place"]'));
  const field = await box(b.locator('[data-part="composer-field"]'));
  const editor = await box(b.locator('[data-part="composer-editor"]'));
  const text = await box(b.locator('[data-part="composer-place-full"] .cb-picker-value').first());
  expect(field.top - tray.top).toBeCloseTo(32, 0);
  expect(text.left).toBeCloseTo(editor.left, 0);
});

test("1280: the attachment strip takes the field's top start corner", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "attachments");
  const field = await inner(b.locator('[data-part="composer-field"]'));
  const strip = await box(b.locator(".cb-attachment-strip"));
  expect(strip.left - field.left).toBeCloseTo(8, 0);
  expect(strip.top - field.top).toBeCloseTo(8, 0);
});

test("390: send is 6 from the pill's end and bottom edges", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const b = block(page, "compact-place");
  const pill = await box(b.locator('[data-part="composer-box"]'));
  const send = await box(b.locator('[data-part="send"]'));
  expect(pill.right - send.right).toBeCloseTo(6, 0);
  expect(pill.bottom - send.bottom).toBeCloseTo(6, 0);
  // no tray: the strip has no ground of its own on the chip row
  const ground = await b
    .locator('[data-part="composer-place"]')
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(ground).toBe("rgba(0, 0, 0, 0)");
});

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
