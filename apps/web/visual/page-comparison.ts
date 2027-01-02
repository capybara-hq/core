import type { BrowserContext, Page } from "@playwright/test";
import { pageViewport } from "../reference/pages";
import { checkReducedMotion, observeRender } from "../reference/ready";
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
  if (pointer === "hover")
    await page.evaluate(async () => {
      await Promise.all(
        document
          .getAnimations()
          .filter((a) => a instanceof CSSTransition)
          .map((a) => a.finished),
      );
    });
  const parts = await partBoxes(page, id);
  for (const key of ["sidebar#0", "panel#0", "title-bar#0"]) {
    if (!parts.some((part) => part.key === key))
      throw new Error(`${id} ${key} presence: expected present, actual missing`);
  }
  await checkReducedMotion(page, id);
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
    else await checkHovers(page, other, match);
    if (source === "react") await checkFocus(other, id);
    await Promise.all([leftReady(), rightReady()]);
  } finally {
    await Promise.all([page.close(), other.close()]);
  }
}

export async function hoverSidebar(page: Page, part: string) {
  const selector = `[data-part="sidebar"] [data-part="${part}"]`;
  const row = page.locator(selector).nth(part === "conversation-row" ? 1 : 0);
  await row.hover();
}

// Use the reference hit points on both sides. A modal or scroller can cover a
// control even when it still has a layout box. Section headings expose actions.
function hoverTargets(page: Page) {
  return page.evaluate(() => {
    const selector =
      'button, a[href], input, textarea, select, [contenteditable="true"], [data-a], [role="button"], [role="switch"], [role="tab"], [role="menuitem"], [data-part="convlist-section-label"]';
    const visible = (el: Element) =>
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    return [...document.querySelectorAll(selector)].flatMap((el, index) => {
      if (!visible(el)) return [];
      const part = el.getAttribute("data-part") ?? el.localName;
      const box = el.getBoundingClientRect();
      const x = Math.floor((Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2);
      const y = Math.floor((Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2);
      if (!el.contains(document.elementFromPoint(x, y))) return [];
      const reveals = [...el.querySelectorAll(selector)].some((child) => !visible(child));
      return [{ part, x, y, index, reveals }];
    });
  });
}

async function checkHovers(page: Page, other: Page, match: (part: string) => Promise<void>) {
  const initial = await hoverTargets(page);
  const seen = new Set<string>();
  async function hover(target: (typeof initial)[number]) {
    const { part, x, y } = target;
    await Promise.all([page.mouse.move(x, y), other.mouse.move(x, y)]);
    await match(part);
  }
  for (const target of initial) {
    const kind = target.part + (target.reveals ? "/actions" : "");
    if (seen.has(kind)) continue;
    seen.add(kind);
    await hover(target);
    // A revealed button has its own hover style even when another button
    // with that data-part was already visible at rest.
    for (const action of await hoverTargets(page)) {
      if (!initial.some((el) => el.index === action.index)) await hover(action);
    }
  }
}

async function checkFocus(page: Page, id: string) {
  await page.mouse.move(-1, -1);
  const seen = await page.evaluateHandle(() => new Set<Element>());
  try {
    // Follow the browser's tab order, including focus traps, until it cycles.
    for (;;) {
      await page.keyboard.press("Tab");
      const result = await page.evaluate(async (visited) => {
        const el = document.activeElement;
        if (!el || visited.has(el)) return "done";
        visited.add(el);
        if (
          el === document.body ||
          !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        )
          return;
        // base.css keeps a 0.01ms transition on reduced-motion controls.
        await Promise.all(
          el
            .getAnimations()
            .filter((a) => a instanceof CSSTransition)
            .map((a) => a.finished),
        );
        const css = getComputedStyle(el);
        const row = el.matches('[role="row"], [role="option"], [role="listitem"], tr, li');
        const probe = document.createElement("span");
        probe.style.color = "var(--cb-accent)";
        document.body.append(probe);
        const accent = getComputedStyle(probe).color;
        probe.remove();
        const width = row ? "1px" : "2px";
        const offset = row ? "-1px" : "2px";
        if (
          el.matches(":focus-visible") &&
          css.outlineStyle === "solid" &&
          css.outlineWidth === width &&
          css.outlineColor === accent &&
          css.outlineOffset === offset
        )
          return;
        return `${el.getAttribute("data-part") ?? el.localName} focus: expected ${width} solid ${accent} offset ${offset}, actual ${css.outline} offset ${css.outlineOffset}`;
      }, seen);
      if (result === "done") return;
      if (result) throw new Error(`${id} ${result}`);
    }
  } finally {
    await seen.dispose();
  }
}
