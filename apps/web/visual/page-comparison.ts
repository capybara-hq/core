import type { BrowserContext, Page } from "@playwright/test";
import { pageViewport } from "../reference/pages";
import { observeRender } from "../reference/ready";
import { compareParts, partBoxes } from "./page-parts";
import { checkTargets } from "./page-targets";
import { blockIds, openWholePage, type Theme } from "./reference-page";
import { test } from "./test";

const reference = `http://127.0.0.1:${process.env.REFERENCE_PORT ?? "3200"}`;
const catalog = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

export async function openScreen(page: Page, id: string, theme: Theme, source: "design" | "react") {
  await page.setViewportSize(pageViewport(id));
  const ready = observeRender(page);
  if (source === "design") {
    const response = await page.goto(`${reference}/pages/${id}.html?theme=${theme}`);
    if (!response?.ok()) throw new Error(`${id}: HTTP ${response?.status()}`);
    await page.locator('body[data-ready="1"]').waitFor({ state: "attached" });
  } else {
    await openWholePage(page, id, theme, catalog);
  }
  await ready();
  const ids = await blockIds(page);
  if (ids.length !== 1 || ids[0] !== id)
    throw new Error(`${id} blocks: expected ${id}, actual ${ids}`);
  const actual = await page.locator("html").getAttribute("data-theme");
  if (actual !== theme) throw new Error(`${id} theme: expected ${theme}, actual ${actual}`);
  const box = await page.locator("[data-ref-block]").boundingBox();
  const { width, height } = pageViewport(id);
  if (box?.x !== 0 || box.y !== 0 || box.width !== width || box.height !== height)
    throw new Error(`${id} root: expected 0,0 ${width}x${height}, actual ${JSON.stringify(box)}`);
  return ready;
}

export async function capture(page: Page, id: string, pointer: "rest" | "hover" = "rest") {
  // Chromium can retain the pointer at (0, 0) across navigations. On phones that
  // pixel belongs to the sidebar toggle. Leave the viewport before measuring rest.
  if (pointer === "rest") await page.mouse.move(-1, -1);
  const parts = await partBoxes(page, id);
  for (const key of ["sidebar#0", "panel#0", "title-bar#0"]) {
    if (!parts.some((part) => part.key === key))
      throw new Error(`${id} ${key} presence: expected present, actual missing`);
  }
  const pixels = await page.screenshot({ animations: "disabled", caret: "hide", scale: "css" });
  return { parts, pixels };
}
type Capture = Awaited<ReturnType<typeof capture>>;

// Identical PNG bytes imply identical pixels. Otherwise decode both in the same Chromium
// context to ignore encoder metadata. The threshold is zero changed RGBA pixels.
export async function pixelDifference(page: Page, before: Buffer, after: Buffer) {
  if (before.equals(after)) return 0;
  return page.evaluate(
    async ([a, b]) => {
      async function decode(data: string) {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("No pixel reader");
        ctx.drawImage(image, 0, 0);
        return new Uint32Array(ctx.getImageData(0, 0, image.width, image.height).data.buffer);
      }
      const [left, right] = await Promise.all([decode(a), decode(b)]);
      let changed = 0;
      for (let i = 0; i < Math.max(left.length, right.length); i++)
        if (left[i] !== right[i]) changed++;
      return changed;
    },
    [before.toString("base64"), after.toString("base64")] as const,
  );
}

export async function compareScreen(page: Page, where: string, expected: Capture, actual: Capture) {
  const changed = await pixelDifference(page, expected.pixels, actual.pixels);
  const errors: string[] = [];
  if (changed) errors.push(`${where} viewport changed pixels: expected 0, actual ${changed}`);
  try {
    compareParts(where, expected.parts, actual.parts);
  } catch (error) {
    errors.push(String(error));
  }
  if (errors.length) throw new Error(errors.join("\n"));
}

export async function checkPair(
  context: BrowserContext,
  id: string,
  theme: Theme,
  source: "design" | "react",
) {
  // Both tabs start fresh. Reusing only the reference tab across themes can
  // change Chromium's compositing of the masked lake on the second navigation.
  const [page, other] = await Promise.all([context.newPage(), context.newPage()]);
  try {
    const [leftReady, rightReady] = await Promise.all([
      openScreen(page, id, theme, "design"),
      openScreen(other, id, theme, source),
    ]);
    async function match(hoverPart?: string) {
      const pointer = hoverPart ? "hover" : "rest";
      const [left, right] = await Promise.all([
        capture(page, id, pointer),
        capture(other, id, pointer),
      ]);
      await Promise.all([leftReady(), rightReady()]);
      const where = `${id} ${theme} ${hoverPart ? `hover ${hoverPart}` : "rest"}`;
      try {
        await compareScreen(other, where, left, right);
      } catch (error) {
        for (const [name, image] of [
          ["expected", left],
          ["actual", right],
        ] as const)
          await test
            .info()
            .attach(`${where} ${name}`, { body: image.pixels, contentType: "image/png" });
        throw error;
      }
    }
    await match();
    if (pageViewport(id).width === 390) await checkTargets(other, id);
    if (id === "page-chat-running") {
      for (const part of ["conversation-row", "agent-row", "convlist-section-label"]) {
        await Promise.all([page, other].map((p) => hoverSidebar(p, part)));
        await match(part);
      }
    }
  } finally {
    await Promise.all([page.close(), other.close()]);
  }
}

export async function hoverSidebar(page: Page, part: string) {
  const selector = `[data-part="sidebar"] [data-part="${part}"]`;
  const row = page.locator(selector).nth(part === "conversation-row" ? 1 : 0);
  await row.hover();
}
