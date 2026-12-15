import { expect, type Page, test } from "@playwright/test";
import { openInteractive, waitForCatalogReady } from "./reference-page";

/**
 * Conversation-page interaction (design spec §6.11, §6.16.8–§6.16.9; §9.5): opening a tool line,
 * a group or a row grows its height over `motion.expand`, only when the viewer toggles it, and is
 * instant under reduced motion. Runs on the live `/dev/ui/reference/tool-group` blocks.
 */
const block = (page: Page, id: string) => page.locator(`[data-ref-block="${id}"]`);

async function open(page: Page) {
  await openInteractive(page, "/dev/ui/reference/tool-group");
}

const animation = (page: Page, sel: string) =>
  page
    .locator(sel)
    .first()
    .evaluate((e) => {
      const cs = getComputedStyle(e);
      return { name: cs.animationName, seconds: Number.parseFloat(cs.animationDuration) };
    });

test("no expand motion on first paint", async ({ page }) => {
  await open(page);
  const box = block(page, "tool-group-expanded").locator(".cb-expand").first();
  expect(await box.evaluate((e) => getComputedStyle(e).animationName)).toBe("none");
});

test("opening a single call animates its height over motion.expand", async ({ page }) => {
  await open(page);
  const b = block(page, "tool-group-single");
  const line = b.locator('[data-part="tool-line"]').first();
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  const sel = '[data-ref-block="tool-group-single"] .cb-expand';
  expect(await animation(page, sel)).toEqual({ name: "cb-expand", seconds: 0.16 });
  await expect
    .poll(() =>
      page
        .locator(sel)
        .first()
        .evaluate((e) => e.getBoundingClientRect().height),
    )
    .toBeGreaterThan(0);
});

test("opening a group and a row inside it animates both", async ({ page }) => {
  await open(page);
  const b = block(page, "tool-group-collapsed");
  const head = b.locator('[data-part="tool-line"]');
  await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  const sel = '[data-ref-block="tool-group-collapsed"] .cb-expand';
  expect((await animation(page, sel)).name).toBe("cb-expand");
  const e = block(page, "tool-group-expanded");
  const row = e.getByRole("button", { name: /\[get_file_metadata\] 调用返回了错误/ });
  await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
  const detail = e.locator('[data-part="tool-detail"][data-animate="true"]');
  await expect(detail).toHaveCount(1);
  expect(await detail.evaluate((x) => getComputedStyle(x).animationDuration)).toBe("0.16s");
});

test("reduced motion: opening is instant", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  const line = block(page, "tool-group-single").locator('[data-part="tool-line"]').first();
  await line.click();
  const { seconds } = await animation(page, '[data-ref-block="tool-group-single"] .cb-expand');
  expect(seconds * 1000).toBeLessThanOrEqual(0.01);
});

// ── The conversation template (design spec §5.4, §6.16.1, §6.16.18) ────────────────────────────

const TEMPLATE = "/dev/ui/templates/conversation";

async function openTemplate(page: Page, width = 1440, javaScriptEnabled = true) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(TEMPLATE);
  if (javaScriptEnabled) await waitForCatalogReady(page);
}

const titleButton = (page: Page, name: string) =>
  page.locator('[data-part="title-bar"]').getByRole("button", { name, exact: true });

test("opening a panel closes properties and vice versa", async ({ page }) => {
  await openTemplate(page);
  const panel = page.locator('[data-part="panel-slot"]');
  await expect(panel).toHaveCount(1);
  await titleButton(page, "属性面板").click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('[data-part="properties"]')).toBeVisible();
  await expect(titleButton(page, "属性面板")).toHaveAttribute("aria-pressed", "true");
  await titleButton(page, "待办").click();
  await expect(page.locator('[data-part="properties"]')).toHaveCount(0);
  await expect(panel).toHaveCount(1);
  await expect(titleButton(page, "待办")).toHaveAttribute("aria-pressed", "true");
  await expect(titleButton(page, "属性面板")).toHaveAttribute("aria-pressed", "false");
});

test("the resize handle moves by 16 with the arrow keys, is clamped and remembered", async ({
  page,
}) => {
  await openTemplate(page);
  await page.evaluate(() => localStorage.removeItem("cap.chat.panelWidth"));
  await page.reload();
  await waitForCatalogReady(page);
  const handle = page.getByRole("separator", { name: "调整右侧面板宽度" });
  const panel = page.locator('[data-part="panel-slot"]');
  const width = () => panel.evaluate((e) => Math.round(e.getBoundingClientRect().width));
  // 1440 − sidebar 256 = 1184 of content: the default 560 fits.
  await expect.poll(width).toBe(560);
  await handle.focus();
  await page.keyboard.press("ArrowLeft");
  await expect.poll(width).toBe(576);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect.poll(width).toBe(544);
  // Clamped to layout.panel-min…
  for (let i = 0; i < 14; i++) await page.keyboard.press("ArrowRight");
  await expect.poll(width).toBe(360);
  // …and to the content width minus layout.chat-min (1184 − 480).
  await page.keyboard.press("End");
  await expect.poll(width).toBe(704);
  await page.reload();
  await waitForCatalogReady(page);
  await expect.poll(width).toBe(704);
});

test("below 1280 the panel is a sheet; Esc closes it and focus returns to the icon", async ({
  page,
}) => {
  await openTemplate(page, 1100);
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  const files = titleButton(page, "文件");
  await files.click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(files).toBeFocused();
});

// A phone (spec §5.4): the middle column has no minimum, so the composer (and its send button)
// sits inside the window's 16 px gutters instead of running past the right edge.
test("390: the composer stays inside the 16 px gutters", async ({ page }) => {
  await openTemplate(page, 390);
  // the demo opens the file panel, a pushed page on a phone: go back to the conversation
  await page.getByRole("button", { name: "返回" }).click();
  const box = await page.locator('[data-part="composer"]').first().boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  expect(box.x).toBeGreaterThanOrEqual(16 - 1);
  expect(box.x + box.width).toBeLessThanOrEqual(390 - 16 + 1);
});

// AC3 fix round 1: the fullest control row of a phone (model, effort, quick actions, the agents
// chip) fits the composer: the chip is the dot and the count, the send button stays inside.
test("390: with the agents chip the send button stays inside the composer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openInteractive(page, "/dev/ui/reference/agents-chip");
  const b = page.locator('[data-ref-block="agents-chip-narrow"]');
  const composer = await b.locator('[data-part="composer"]').boundingBox();
  const send = await b.locator('[data-part="send"]').boundingBox();
  expect(composer).not.toBeNull();
  expect(send).not.toBeNull();
  if (!composer || !send) return;
  expect(send.x + send.width).toBeLessThanOrEqual(composer.x + composer.width + 0.5);
  expect(composer.x + composer.width).toBeLessThanOrEqual(390 - 16 + 1);
  const chip = b.locator('[data-part="agents-chip"]');
  await expect(chip.locator('[data-part="agents-chip-label"]')).toBeHidden();
  await expect(chip.locator('[data-part="agents-chip-count"]')).toHaveText("3");
  await expect(chip.locator('[data-part="agent-dot"]')).toBeVisible();
  await expect(chip).toHaveAttribute("aria-label", "3 个智能体，1 个运行中，1 个等待中");
  await expect(b.locator('[data-part="quick-actions"]')).toBeVisible();
});

// The server render and hydration cannot know the window: `useMediaQuery` reads false there, so
// the right area is drawn inline until the first client render makes it a sheet below 1280. The
// layout before that render must not overflow either (it used to, by the panel's width, and the
// check above failed whenever it sampled before that render under load).
test.describe("before hydration (JS off)", () => {
  test.use({ javaScriptEnabled: false });
  for (const width of [959, 640]) {
    test(`no horizontal page scroll at ${width}`, async ({ page }) => {
      await openTemplate(page, width, false);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

test("reduced motion: opening a sub-agent group is instant", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openInteractive(page, "/dev/ui/reference/subagent-group");
  const head = block(page, "subagent-group-done").locator('[data-part="tool-line"]');
  await head.click();
  await expect(head).toHaveAttribute("aria-expanded", "true");
  const { seconds } = await animation(page, '[data-ref-block="subagent-group-done"] .cb-expand');
  expect(seconds * 1000).toBeLessThanOrEqual(0.01);
});

test("the skill bubble's disclosure chevron is muted like its label (§6.16.6)", async ({
  page,
}) => {
  await openInteractive(page, "/dev/ui/reference/user-bubble");
  const details = block(page, "user-bubble-skill").locator(".cb-bubble-details");
  // the details line is `muted` (size table); its chevron takes the same color, as in the reference
  const colors = await details.evaluate((d) => {
    const caret = d.querySelector(".cb-row-caret");
    return { caret: caret ? getComputedStyle(caret).color : null, want: getComputedStyle(d).color };
  });
  expect(colors.caret).toBe(colors.want);
});

// ── The conversation per size class (mobile layout spec §5.4, §7.2) ────────────────────────────

/** Which form the right area takes: inline beside the thread, a side sheet, or a pushed page. */
async function rightForm(page: Page): Promise<"inline" | "sheet" | "pushed" | "none"> {
  if ((await page.locator('[data-part="pushed"]').count()) > 0) return "pushed";
  if ((await page.getByRole("dialog").count()) > 0) return "sheet";
  if ((await page.locator('[data-part="panel-slot"]').count()) > 0) return "inline";
  return "none";
}

test("resize keeps the right area", async ({ page }) => {
  await openTemplate(page, 1300);
  await page.goto(`${TEMPLATE}#properties`);
  await expect(page.locator('[data-part="properties"]')).toBeVisible();
  const expected: [number, "inline" | "sheet" | "pushed"][] = [
    [1300, "inline"],
    [900, "sheet"],
    [700, "sheet"],
    [500, "pushed"],
    [1300, "inline"],
  ];
  for (const [width, form] of expected) {
    await page.setViewportSize({ width, height: 900 });
    // properties is inline as its own column (data-part="properties"), else the sheet / pushed page
    await expect.poll(() => rightForm(page)).toBe(form === "inline" ? "none" : form);
    if (form === "inline") await expect(page.locator('[data-part="properties"]')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("#properties");
  }
});

test("the pushed right area goes back and clears the hash", async ({ page }) => {
  await openTemplate(page, 500);
  await page.goto(`${TEMPLATE}#properties`);
  await expect(page.locator('[data-part="properties"]')).toBeVisible();
  const pushed = page.locator('[data-part="pushed"]');
  await expect(pushed).toBeVisible();
  // inside the shell the one back is the top bar's, and the page fills the content area
  const box = await pushed.boundingBox();
  expect(box?.width).toBe(500);
  expect(box?.height).toBeGreaterThan(500);
  await expect(pushed.getByRole("button", { name: "关闭" })).toHaveCount(0);
  await page.getByRole("button", { name: "返回" }).click();
  await expect(pushed).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
});

for (const width of [1440, 1279, 959, 841, 840, 640, 600, 390, 382]) {
  test(`no horizontal page scroll at ${width}`, async ({ page }) => {
    await openTemplate(page, width);
    for (const hash of ["", "#properties", "#panel=files"]) {
      if (hash) await page.goto(`${TEMPLATE}${hash}`);
      const area = hash === "#properties" ? "properties" : "right-panel";
      await expect(page.locator(`[data-part="${area}"]`)).toBeVisible();
      const overflow = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        body: document.body.scrollWidth - document.body.clientWidth,
      }));
      expect(overflow, `hash ${hash || "(none)"}`).toEqual({ doc: 0, body: 0 });
    }
  });
}

for (const width of [320, 360, 720, 1280]) {
  test(`agent map at ${width}: deep rows fit and support keyboard selection`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openInteractive(page, "/dev/ui/reference/agent-map");
    const title = await block(page, "agent-map-tree")
      .locator('[data-depth="0"] [data-part="agent-node-name"]')
      .innerText();
    await page.locator('button[data-part="button"]').filter({ hasText: title }).click();
    const dialog = page.locator('[data-part="agent-map-dialog"]:not([data-inline])');
    const rows = dialog.locator('button[data-part="agent-node"]');
    await expect(rows).toHaveCount(5);
    await rows.first().focus();
    for (let i = 0; i < 5; i++) {
      const row = rows.nth(i);
      await expect(row).toBeFocused();
      const sizes = await row.evaluate((el) => {
        const part = (name: string) =>
          el.querySelector<HTMLElement>(`[data-part="agent-node-${name}"]`)!;
        return {
          name: part("name").clientWidth,
          action: part("action").clientWidth,
          fits: ["tokens", "time"].every(
            (key) =>
              part(key).scrollWidth <= part(key).clientWidth &&
              part(key).getBoundingClientRect().right <= el.getBoundingClientRect().right + 1,
          ),
          overflow: el.scrollWidth - el.clientWidth,
        };
      });
      expect(sizes.name).toBeGreaterThan(125);
      expect(sizes.action).toBeGreaterThan(48);
      expect(sizes.fits).toBe(true);
      expect(sizes.overflow).toBeLessThanOrEqual(1);
      await page.keyboard.press(i % 2 ? "Space" : "Enter");
      await expect(row).toHaveAttribute("aria-current", "true");
      if (i < 4) await page.keyboard.press("Tab");
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
}
