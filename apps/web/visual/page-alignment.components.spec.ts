import { expect, type Page } from "@playwright/test";
import { pageOptions } from "../reference/pages";
import { capture, checkHovers, compareScreen, openScreen } from "./page-comparison";
import { checkFocus } from "./page-focus";
import { checkTargets } from "./page-targets";
import { test } from "./test";

const desktop = "page-test-controls";
const phone = "page-test-narrow-controls";
test.use({
  ...pageOptions(desktop),
  reducedMotion: "reduce",
  launchOptions: { args: ["--disable-partial-raster"] },
});

test("Tab shows focus across the design controls and the open dialog", async ({ page }) => {
  const ready = await openScreen(page, desktop, "light", "react");
  await checkFocus(page, desktop);
  await page.getByRole("button", { name: "确认", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await checkFocus(page, desktop);
  await ready();
});

test("Tab reaches the control after two iframe stops and a scrollport", async ({ page }) => {
  await page.setContent(
    '<iframe srcdoc="<button>A</button><button>B</button>"></iframe><div style="overflow:auto;height:20px;outline:none"><div style="height:80px"></div></div><button style="outline:none" data-part="last">Last</button>',
  );
  await expect(checkFocus(page, desktop)).rejects.toThrow(/last focus/);
});

test("Tab cannot silently miss every focusable control", async ({ page }) => {
  await page.setContent("<button>Blocked</button>");
  await page.evaluate(() => document.addEventListener("keydown", (e) => e.preventDefault()));
  await expect(checkFocus(page, desktop)).rejects.toThrow(/no control/);
});

for (const type of ["checkbox", "radio"]) {
  test(`rejects a missing ${type} sibling ring`, async ({ page }) => {
    await openScreen(page, desktop, "dark", "react");
    await page.addStyleTag({ content: `input[type=${type}]+span{outline:none!important}` });
    await expect(checkFocus(page, desktop)).rejects.toThrow(new RegExp(`${type} focus`));
  });
}

test("rejects a missing input halo", async ({ page }) => {
  await openScreen(page, desktop, "light", "react");
  await page.addStyleTag({
    content:
      "[data-part=input]:focus-within{border-color:transparent!important;box-shadow:none!important}",
  });
  await expect(checkFocus(page, desktop)).rejects.toThrow(/input-control focus/);
});

async function compareControls(page: Page, other: Page) {
  const ready = await Promise.all(
    [page, other].map((p) => openScreen(p, desktop, "light", "react")),
  );
  return async (part: string) => {
    const [a, b] = await Promise.all([
      capture(page, desktop, "hover"),
      capture(other, desktop, "hover"),
    ]);
    await compareScreen(other, `${desktop} hover ${part}`, a, b);
    await Promise.all(ready.map((check) => check()));
  };
}
test("checks primary hover even when a secondary button comes first", async ({ page, context }) => {
  const other = await context.newPage();
  const compare = await compareControls(page, other);
  await other.addStyleTag({
    content: "header button[data-variant=primary]:hover{background:red!important}",
  });
  await expect(checkHovers(page, other, compare)).rejects.toThrow(/hover button.*changed pixels/);
});
test("real controls match on hover without tooltip pixels", async ({ page, context }) => {
  const other = await context.newPage();
  const compare = await compareControls(page, other);
  let shown = false;
  await checkHovers(page, other, async (part) => {
    if (await page.getByRole("button", { name: "帮助" }).evaluate((el) => el.matches(":hover"))) {
      const tip = page.locator(".cb-tooltip");
      await tip.waitFor({ state: "attached" });
      expect(await tip.isVisible()).toBe(false);
      shown = true;
    }
    await compare(part);
  });
  expect(shown).toBe(true);
});

test("hover waits for the rendering commit before measuring", async ({ page }) => {
  await openScreen(page, desktop, "light", "react");
  const button = page.getByRole("button", { name: "确认", exact: true });
  await button.evaluate((e) =>
    e.addEventListener("mouseenter", () =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          e.style.backgroundColor = "red";
        }),
      ),
    ),
  );
  await button.hover();
  const { parts } = await capture(page, desktop, "hover");
  expect(
    parts.some((p) => !p.hidden && p.label === "确认" && p.backgroundColor === "rgb(255, 0, 0)"),
  ).toBe(true);
});

test.describe("touch design controls", () => {
  test.use(pageOptions(phone));
  test("removing a design button's touch extension fails", async ({ page }) => {
    await openScreen(page, phone, "light", "react");
    await page.addStyleTag({ content: "header button::after{content:none!important}" });
    await expect(checkTargets(page, phone)).rejects.toThrow(
      /button.*size: expected at least 44x44/,
    );
  });
  test("real touch targets and only visible editable text require mobile sizing", async ({
    page,
  }) => {
    const ready = await openScreen(page, phone, "light", "react");
    await page
      .locator("[data-ref-block]")
      .evaluate((el) =>
        el.insertAdjacentHTML("beforeend", '<input style="display:none;font-size:12px!important">'),
      );
    await checkTargets(page, phone);
    const input = page.getByRole("textbox", { name: "名称" });
    await input.evaluate((e) => e.style.setProperty("font-size", "14px", "important"));
    await expect(input).toHaveCSS("font-size", "14px");
    await expect(checkTargets(page, phone)).rejects.toThrow(
      /input-control font size: expected at least 16px, actual 14px/,
    );
    await ready();
  });
});

test("hover covers reference variants even with unrelated React classes", async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  const html =
    '<button data-part="button" class="btn sec">Cancel</button><button data-part="button" class="btn pri">OK</button>';
  await page.setContent(html);
  await other.setContent(html.replace("btn pri", "different"));
  const labels: string[] = [];
  await checkHovers(page, other, async () => {
    labels.push(await other.locator("button:hover").innerText());
  });
  expect(labels).toEqual(["Cancel", "OK"]);
});

test("a static ring or an unrelated landmark cannot supply focus", async ({ page }) => {
  await page.setContent(
    "<style>:root{--cb-accent:red}aside:focus-within,button{outline:2px solid red;outline-offset:2px}</style><aside><button>Save</button></aside>",
  );
  await expect(checkFocus(page, desktop)).rejects.toThrow(/button focus/);
});

test("Tab fails explicitly at the step limit", async ({ page }) => {
  await page.setContent(
    "<style>:root{--cb-accent:red}button:focus{outline:2px solid red;outline-offset:2px}</style><button>A</button><button>B</button>",
  );
  await expect(checkFocus(page, desktop, 1)).rejects.toThrow(/Tab step limit/);
});

test("tooltip content is suppressed only during hover comparison", async ({ page, context }) => {
  const other = await context.newPage();
  for (const p of [page, other])
    await p.setContent('<button>Help</button><div class="cb-tooltip">Hint</div>');
  await checkHovers(page, other, async () => {
    for (const p of [page, other]) expect(await p.locator(".cb-tooltip").isVisible()).toBe(false);
  });
  for (const p of [page, other]) expect(await p.locator(".cb-tooltip").isVisible()).toBe(true);
});

test("only a primary button can use an inward currentColor outline", async ({ page }) => {
  await page.setContent(
    '<style>button:focus{outline:2px solid currentColor;outline-offset:-2px}</style><button data-variant="primary">Save</button><button data-part="other">Cancel</button>',
  );
  await expect(checkFocus(page, desktop)).rejects.toThrow(/other focus/);
});

test("a revealed action is hovered only once", async ({ page, context }) => {
  const other = await context.newPage();
  const html =
    '<style>header:not(:hover) .action{visibility:hidden}</style><header><button class="a">A</button><button class="b">B</button><button class="action" data-part="action">C</button></header>';
  for (const p of [page, other]) await p.setContent(html);
  const visited: string[] = [];
  await checkHovers(page, other, async (part) => {
    visited.push(part);
  });
  expect(visited).toEqual(["button", "action", "button"]);
});
