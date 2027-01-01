import { expect, type Page } from "@playwright/test";
import { PAGE_IDS, pageBlockIds, pageViewport } from "../reference/pages";
import { ACCEPTED_PAGES, UNIMPLEMENTED_PAGES } from "./page-acceptance";
import { compareParts, partBoxes } from "./page-parts";
import { blockIds, openReference, THEMES, type Theme } from "./reference-page";
import { test } from "./test";

const reference = `http://127.0.0.1:${process.env.REFERENCE_PORT ?? "3200"}`;
const catalog = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

test.use({ reducedMotion: "reduce" });

test("every page block has exactly one acceptance status", () => {
  const listed = [...ACCEPTED_PAGES, ...UNIMPLEMENTED_PAGES].sort();
  expect(PAGE_IDS.length).toBeGreaterThan(0);
  expect(pageBlockIds()).toEqual(PAGE_IDS);
  expect(listed).toEqual(PAGE_IDS);
});

async function openDesign(page: Page, id: string, theme: Theme) {
  await page.setViewportSize(pageViewport(id));
  const response = await page.goto(`${reference}/pages/${id}.html?theme=${theme}`);
  expect(response?.ok(), id).toBe(true);
  expect(await blockIds(page)).toEqual([id]);
  await expect(page.locator("body")).toHaveAttribute("data-ready", "1");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.evaluate(() => document.fonts.ready);
  const parts = await partBoxes(page, id);
  expect(
    parts.map((p) => p.key),
    id,
  ).toEqual(expect.arrayContaining(["sidebar#0", "panel#0", "title-bar#0"]));
  expect(parts[0], id).toMatchObject(pageViewport(id));
  return parts;
}

for (const id of PAGE_IDS) {
  test(`${id} matches an independent render in both themes`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (res) => {
      if (!res.ok()) errors.push(`${res.status()} ${res.url()}`);
    });
    for (const theme of THEMES) {
      const expected = await openDesign(page, id, theme);
      compareParts(`${id} ${theme}`, expected, await openDesign(page, id, theme));
    }
    expect(errors).toEqual([]);
  });
}

for (const id of ACCEPTED_PAGES) {
  for (const theme of THEMES) {
    test(`${id} real components match the ${theme} design`, async ({ page }) => {
      const expected = await openDesign(page, id, theme);
      const component = id.split("-").slice(0, 2).join("-");
      await openReference(page, component, theme, catalog);
      compareParts(`${id} ${theme}`, expected, await partBoxes(page, id));
    });
  }
}

const sample = "page-chat-running";

const mutations = [
  ["narrow sidebar", "sidebar", "width:256px", "width"],
  ["tall row", "nav-item", "height:34px", "height"],
  ["monospace navigation", "nav-item", "font-family:monospace", "fontFamily"],
  ["larger title", "title", "font-size:14px", "fontSize"],
  ["wrong indentation", "nav-item", "padding-left:11px", "textX"],
  ["smaller corners", "composer", "border-radius:8px", "borderRadius"],
  ["wrong color", "agent-name", "color:red", "color"],
] as const;

for (const [name, part, style, property] of mutations) {
  test(`detects ${name}`, async ({ page }) => {
    const before = await openDesign(page, sample, "dark");
    await page.addStyleTag({ content: `[data-part="${part}"]{${style} !important}` });
    const after = await partBoxes(page, sample);
    expect(() => compareParts(sample, before, after)).toThrow(
      new RegExp(`${sample} ${part}#0 ${property}: expected .+, actual .+`),
    );
  });
}

for (const [name, expected] of [
  ["missing", "send#0 presence: expected present, actual missing"],
  ["extra", "send#1 presence: expected missing, actual present"],
  ["reordered", "nav-item#0 index:"],
  ["swapped rows", "nav-item#0 label:"],
] as const) {
  test(`detects ${name} parts`, async ({ page }) => {
    const before = await openDesign(page, sample, "dark");
    const send = page.locator('[data-part="send"]');
    if (name === "missing") await send.evaluate((el) => el.remove());
    if (name === "extra") await send.evaluate((el) => el.after(el.cloneNode(true)));
    const first = page.locator('[data-part="nav-item"]').first();
    if (name === "reordered") await first.evaluate((el) => el.parentElement?.prepend(el));
    if (name === "swapped rows") await first.evaluate((el) => el.nextElementSibling?.after(el));
    const after = await partBoxes(page, sample);
    expect(() => compareParts(sample, before, after)).toThrow(`${sample} ${expected}`);
  });
}
