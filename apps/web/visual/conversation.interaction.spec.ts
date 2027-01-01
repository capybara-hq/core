import { expect, type Locator, type Page } from "@playwright/test";
import { openInteractive, waitForCatalogReady } from "./reference-page";
import { test } from "./test";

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

for (const forcedColors of ["none", "active"] as const) {
  test(`the spreadsheet keeps its keyboard focus ring inside the scrollport (forced colors: ${forcedColors})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 400, height: 276 });
    await page.emulateMedia({ forcedColors, reducedMotion: "reduce" });
    await openInteractive(page, TEMPLATE);
    const tab = page.getByRole("tab", { selected: true });
    const preview = page.locator(".cb-preview-scroll:has([data-part=preview-table])");
    await tab.focus();
    await page.keyboard.press("Tab");
    await expect(preview).toBeFocused();
    await expect(preview).toHaveCSS("outline-style", "solid");
    await expect(preview).toHaveCSS("outline-width", "2px");
    await expect(preview).toHaveCSS("outline-offset", "-2px");
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => preview.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Shift+Tab");
    await expect(tab).toBeFocused();
  });
}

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
  await expect(chip).toHaveAttribute("aria-label", "智能体图，3 个智能体，1 个运行中，1 个等待中");
  await expect(b.locator('[data-part="quick-actions"]')).toBeVisible();
});

for (const width of [390, 768, 1280]) {
  for (const locale of ["zh", "en"]) {
    test(`agent map entry states and task rows at ${width} in ${locale}`, async ({
      page,
      context,
      baseURL,
    }) => {
      if (!baseURL) throw new Error("Missing catalog origin");
      await page.setViewportSize({ width, height: 844 });
      const url = new URL(baseURL).origin;
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url },
        { name: "cb-theme", value: locale === "zh" ? "dark" : "light", url },
      ]);
      await openInteractive(page, "/dev/ui/reference/agents-chip");
      for (const [state, zh, en] of [
        ["empty", "智能体图", "Agent map"],
        ["tasks", "智能体图，1 个任务", "Agent map, 1 task"],
        [
          "mixed",
          "智能体图，3 个智能体，2 个任务，0 个运行中",
          "Agent map, 3 agents, 2 tasks, 0 running",
        ],
        ["default", "智能体图，3 个智能体，0 个运行中", "Agent map, 3 agents, 0 running"],
      ] as const) {
        const chip = block(page, `agents-chip-${state}`).locator('[data-part="agents-chip"]');
        await expect(chip).toHaveAccessibleName(locale === "zh" ? zh : en);
        await expect(chip).toBeEnabled();
      }
      if (width === 390) {
        const mixed = block(page, "agents-chip-compact-mixed");
        const composer = mixed.locator('[data-part="composer"]');
        const send = mixed.locator('[data-part="send"]');
        await expect(send).toBeVisible();
        const bounds = await composer.boundingBox();
        const button = await send.boundingBox();
        if (!bounds || !button) throw new Error("Missing compact controls");
        expect(button.x + button.width).toBeLessThanOrEqual(bounds.x + bounds.width + 0.5);
        expect(bounds.width).toBeLessThanOrEqual(width - 32 + 1);
      }
      const mixed = block(page, width === 390 ? "agents-chip-compact-mixed" : "agents-chip-mixed");
      const picker =
        width === 390
          ? mixed.locator('button[data-part="composer-options"]')
          : mixed.locator('button[data-part="picker"]:visible:enabled').first();
      await picker.focus();
      await page.keyboard.press("Enter");
      const choice =
        width === 390
          ? page.getByRole("dialog").locator('button[data-part="options-model"]')
          : page.locator('[data-part="menu-item"]:visible').first();
      await expect(choice).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(choice).toBeHidden();
      await expect(picker).toBeFocused();
      // Stress the layout without changing the catalog's reviewed label or the menu selection.
      await picker
        .locator(width === 390 ? '[data-part="options-model"]' : '[data-part="picker-value"]')
        .evaluate((el) => {
          el.textContent = "Model-大模型-".repeat(24);
        });
      const composer = mixed.locator('[data-part="composer"]');
      expect(await composer.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
        1,
      );
      await expect(mixed.locator('[data-part="send"]')).toBeVisible();
      await openInteractive(page, "/dev/ui/reference/agent-map");
      for (const [state, tasks] of [
        ["empty", 0],
        ["agents", 0],
        ["tasks", 2],
        ["tree", 2],
        ["child-task", 1],
      ] as const) {
        const view = block(page, `agent-map-${state}`);
        await expect(view.locator('button[data-part="agent-task"]')).toHaveCount(tasks);
        await expect(view.locator('button[data-root="true"]')).toHaveCount(0);
      }
      await expect(
        block(page, "agent-map-empty").locator('[data-root="true"] [data-part="agent-dot"]'),
      ).toHaveCount(0);
      await expect(
        block(page, "agent-map-child-task").locator('[data-part="agent-task"]'),
      ).toContainText("同步 ERP 付款流水");
    });
  }
}

// The server render and hydration cannot know the window: `useMediaQuery` reads false there, so
// the right area is drawn inline until the first client render makes it a sheet below 1280. The
// layout before that render must not overflow either (it used to, by the panel's width, and the
// check above failed whenever it sampled before that render under load).
test.describe("before hydration (JS off)", () => {
  test.use({ javaScriptEnabled: false });
  test("agent map entry and send fit together on the first compact paint", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/dev/ui/reference/agents-chip");
    const mixed = block(page, "agents-chip-compact-mixed");
    const composer = mixed.locator('[data-part="composer"]');
    const chip = mixed.locator('[data-part="agents-chip"]');
    const send = mixed.locator('[data-part="send"]');
    await expect(chip).toBeVisible();
    await expect(send).toBeVisible();
    const [box, left, right] = await Promise.all([
      composer.boundingBox(),
      chip.boundingBox(),
      send.boundingBox(),
    ]);
    if (!box || !left || !right) throw new Error("Missing server-rendered controls");
    expect(left.x).toBeGreaterThanOrEqual(box.x);
    expect(left.x + left.width).toBeLessThanOrEqual(right.x + 0.5);
    expect(right.x + right.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  });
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
        const part = (name: string) => {
          const found = el.querySelector<HTMLElement>(`[data-part="agent-node-${name}"]`);
          if (!found) throw new Error(`missing agent-node-${name}`);
          return found;
        };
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

async function expectCodeFocus(code: Locator) {
  await expect(code).toBeFocused();
  // Even the reduced-motion transition can expose the previous outline for one frame.
  await expect(code).toHaveCSS("outline-offset", "-2px");
  await expect(code).toHaveCSS("outline-width", "2px");
  // A classic scrollbar can leave less than one outline's width beside the code.
  const ring = await code.evaluate((pre) => {
    const style = getComputedStyle(pre);
    const width = Number.parseFloat(style.outlineWidth);
    const outset = width + Number.parseFloat(style.outlineOffset);
    const rect = pre.getBoundingClientRect();
    let left = 0;
    let right = window.innerWidth;
    for (let el = pre.parentElement; el; el = el.parentElement) {
      if (getComputedStyle(el).overflowX === "visible") continue;
      const start = el.getBoundingClientRect().left + el.clientLeft;
      left = Math.max(left, start);
      right = Math.min(right, start + el.clientWidth);
    }
    return {
      visible: pre.matches(":focus-visible"),
      outset,
      clearance: Math.min(rect.left - left, right - rect.right) - outset,
    };
  });
  expect(ring.visible).toBe(true);
  expect(ring.outset).toBe(0);
  expect(ring.clearance).toBeGreaterThanOrEqual(0);
}

const flowPath = "/dev/ui/templates/conversation";
const flowRequests = new WeakMap<Page, string[]>();

for (const width of [390, 768, 1280]) {
  for (const theme of ["light", "dark"]) {
    const compact = width === 390;
    const locale = theme === "light" ? "en" : "zh";
    test.describe(`conversation flow at ${width} in ${theme} (${locale})`, () => {
      test.use({
        viewport: { width, height: 844 },
        hasTouch: compact,
        serviceWorkers: "block",
        reducedMotion: "reduce",
      });

      test.beforeEach(async ({ page, context, baseURL }) => {
        if (!baseURL) throw new Error("Missing catalog origin");
        const origin = new URL(baseURL).origin;
        const blocked: string[] = [];
        flowRequests.set(page, blocked);
        await context.route("**/*", (route) => {
          const request = route.request();
          const url = new URL(request.url());
          if (
            url.origin === origin &&
            request.method() === "GET" &&
            (url.pathname === flowPath ||
              url.pathname.startsWith("/_next/static/") ||
              ["image", "font", "stylesheet"].includes(request.resourceType())) &&
            !/^\/api(?:\/|$)/.test(url.pathname)
          )
            return route.continue();
          blocked.push(`${request.method()} ${url.pathname}`);
          return route.abort();
        });
        await context.addCookies([
          { name: "cb-theme", value: theme, url: origin },
          { name: "NEXT_LOCALE", value: locale, url: origin },
        ]);
        await openInteractive(page, `${flowPath}?state=flow`);
        await expect(page.locator('[data-flow="start"]')).toHaveCount(1);
        await expect(
          page.locator('[data-part="thread"] [role="log"] [data-entry="process"]'),
        ).toHaveCount(1);
        await page.evaluate(() => document.fonts.ready);
      });

      test.afterEach(async ({ page }) => {
        expect(flowRequests.get(page)).toEqual([]);
      });

      test("bounds long code and tables, keeps reply actions still and exposes the saved summary", async ({
        page,
      }) => {
        if (compact) await page.setViewportSize({ width: 320, height: 844 });
        await page.keyboard.press("Control+Alt+p");
        const log = page.getByRole("log");
        const reply = log.locator('[data-part="reply"]');
        await expect(reply).toHaveCount(1);
        await expect(reply.locator(".cb-md-chip")).toHaveCount(0);
        await expect(reply.locator(".cb-md-code")).toHaveText("reports/not-an-output.md");
        const copy = reply.locator('[data-part="code-block-copy"]');
        const code = reply.locator(".cb-code-pre");
        await copy.focus();
        await page.keyboard.press("Tab");
        await expectCodeFocus(code);
        await page.keyboard.press("ArrowRight");
        expect(await code.evaluate((pre) => pre.scrollLeft)).toBeGreaterThan(0);
        await expectCodeFocus(code);
        await page.keyboard.press("ArrowLeft");
        expect(await code.evaluate((pre) => pre.scrollLeft)).toBe(0);
        await page.keyboard.press("Shift+Tab");
        await expect(copy).toBeFocused();
        expect(
          await reply.locator(".cb-md-table-wrap").evaluate((el) => {
            el.scrollLeft = 50;
            return el.scrollLeft;
          }),
        ).toBeGreaterThan(0);
        const actions = reply.locator('[data-part="reply-actions"]');
        const before = await reply.evaluate((el) => el.clientHeight);
        if (!compact) await actions.locator("button").focus();
        await expect(actions).toHaveCSS("opacity", "1");
        await expect(actions.locator("time")).toBeVisible();
        expect(await reply.evaluate((el) => el.clientHeight)).toBe(before);
        const divider = log.locator('[data-part="run-divider"][data-kind="compacted"]');
        await expect(divider.locator('[data-part="divider-rule"]')).toHaveCount(2);
        const trigger = divider.getByRole("button");
        expect(
          await trigger.evaluate((el) => {
            const button = el.getBoundingClientRect();
            const outer = el.closest('[data-part="run-divider"]')?.getBoundingClientRect();
            return outer && button.left >= outer.left && button.right <= outer.right;
          }),
        ).toBe(true);
        if (compact) await trigger.tap();
        else await trigger.press("Enter");
        await expect(log.locator('[data-part="divider-summary"]')).toContainText("summary-");
        for (const el of [log, reply, divider, log.locator('[data-part="divider-summary"]')]) {
          expect(
            await el.evaluate((node) => node.scrollWidth - node.clientWidth),
          ).toBeLessThanOrEqual(1);
        }
      });

      test("keyboard toggles keep the process summary in view", async ({ page }) => {
        await page.keyboard.press("Control+Alt+f");
        await expect(page.locator('[data-flow="finish"]')).toHaveCount(1);
        const summary = page.locator('[data-part="process-head"] button[data-part="tool-line"]');
        await expect(summary).toHaveAttribute("aria-expanded", "false");
        for (const key of ["Enter", "Space"]) {
          await summary.press(key);
          await expect(summary).toHaveAttribute("aria-expanded", String(key === "Enter"));
          await expect(summary).toBeFocused();
          await expect(summary).toBeInViewport({ ratio: 1 });
          const visible = await summary.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            );
          });
          expect(visible).toBe(true);
        }
      });

      test("keyboard toggles keep older messages steady during later output", async ({ page }) => {
        await page.keyboard.press("Control+Alt+f");
        await expect(page.locator('[data-flow="finish"]')).toHaveCount(1);
        const summary = page.locator('[data-part="process-head"] button[data-part="tool-line"]');
        await summary.press("Enter");
        await expect(summary).toBeInViewport({ ratio: 1 });
        await page.locator(".cb-conv-scroll").evaluate(async (view) => {
          view.scrollTop = -view.scrollHeight;
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        });
        await expect(summary).toBeFocused();
        await expect(summary).not.toBeInViewport();
        const first = page
          .getByRole("log")
          .locator(".cb-stack")
          .first()
          .locator(":scope > *")
          .first();
        const top = () => first.evaluate((row) => row.getBoundingClientRect().top);
        const before = await top();
        await summary.evaluate((el) => {
          const output = document.createElement("p");
          output.textContent = "Output fragment ".repeat(200);
          el.closest('[data-part="process-head"]')?.parentElement?.after(output);
        });
        await expect(page.getByText(/^Output fragment/)).toHaveCount(1);
        await expect.poll(top).toBeCloseTo(before, 0);
      });

      test("keeps a focused step until blur and reverses history in place", async ({ page }) => {
        const log = page.getByRole("log");
        const steps = log.locator('[data-part="rail-step"]');
        const fold = log.locator('[data-part="process-fold"]');
        await expect(steps).toHaveCount(4);
        await expect(fold).toContainText("2");
        await expect(steps.first()).toHaveCSS("padding-bottom", "4px");
        await expect(steps.first()).toContainText("check");
        await expect(steps.last()).toContainText("options");
        await expect(steps.first().locator('[data-part="tool-line"]').first()).toHaveAttribute(
          "aria-expanded",
          "false",
        );
        await fold.press("Enter");
        await expect(steps).toHaveCount(6);
        await expect(fold).toBeFocused();
        await expect(log).not.toContainText(/old-result|parallel-result/);
        await fold.press("Space");
        await expect(steps).toHaveCount(4);
        await expect(fold).toBeFocused();
        const group = steps.nth(2).locator('[data-part="tool-line"]').first();
        await group.focus();
        await page.keyboard.press("Control+Alt+g");
        await expect(fold).toContainText("3");
        await expect(log).not.toContainText("growth-result");
        await expect(group).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(steps).toHaveCount(4);
        await fold.press("Enter");
        await expect(log).toContainText("growth-result");
        await fold.press("Space");
        await page.keyboard.press("Control+Alt+v");
        await expect(fold).toContainText("117");
        await fold.press("Enter");
        await expect(fold).toBeFocused();
        await fold.press("Space");
        await expect(fold).toBeFocused();
        await expect(steps).toHaveCount(4);
      });

      test("expands command, omitted lines and wrapped output independently", async ({ page }) => {
        const log = page.getByRole("log");
        const steps = log.locator('[data-part="rail-step"]');
        const fold = log.locator('[data-part="process-fold"]');
        await fold.press("Enter");
        await expect(steps).toHaveCount(6);
        const extra = steps.nth(3);
        await expect(extra).not.toContainText(/private-flag|extra-result/);
        await expect(extra.getByRole("button").first()).not.toHaveAccessibleName(/private-flag/);
        const extraLine = extra.locator('[data-part="tool-line"]');
        await expect(extraLine).toHaveAttribute("aria-expanded", "false");
        await extraLine.click();
        await expect(extra).toContainText("extra-result");
        await extraLine.click();
        const detail = steps.nth(4);
        const divider = detail.locator('[data-io="in"] + [data-io="out"]');
        await expect(divider).toHaveCSS("border-top-style", "solid");
        await expect(divider).toHaveCSS("border-top-width", "1px");
        const command = detail.locator('[data-part="tool-command"]');
        const output = detail.locator('[data-part="tool-output"]');
        await expect(command).toContainText(/cmd-1.*cmd-2.*cmd-3/s);
        await expect(command).not.toContainText("cmd-4");
        await expect(output).toContainText(/out-1.*out-2.*out-3.*out-8.*out-9.*out-10/s);
        await expect(output).not.toContainText(/out-[4567]/);
        const gap = output.getByRole("button");
        await expect(gap).toHaveAccessibleName(
          locale === "en" ? "Show 4 hidden lines" : "展开 4 行输出",
        );
        if (compact) await gap.tap();
        else await gap.click();
        await expect(output).toContainText(/out-4.*out-5/s);
        await expect(command).not.toContainText("cmd-4");
        await detail.locator('[data-io="in"]').getByRole("button").press("Enter");
        await expect(command).toContainText("cmd-4");
        await gap.press("Space");
        await expect(command).toContainText("cmd-4");
        await expect(output).not.toContainText("out-4");
        const wrapped = steps.last().locator('[data-io="out"]');
        const toggle = wrapped.getByRole("button");
        await expect(toggle).toHaveAccessibleName(
          locale === "en" ? "Show full output" : "展开输出",
        );
        for (const io of ["in", "out"]) {
          const box = steps.last().locator(`[data-io="${io}"]`);
          const overlap = await box.evaluate((el) => {
            const viewport = el.querySelector("[data-viewport]");
            const control = el.querySelector("button");
            if (!viewport || !control) throw new Error("Missing detail viewport or toggle");
            const rect = control.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(viewport);
            return Array.from(range.getClientRects()).some(
              (line) => line.top < rect.bottom && line.bottom > rect.top && line.right > rect.left,
            );
          });
          expect(overlap).toBe(false);
        }
        const height = await wrapped.evaluate((el) => el.clientHeight);
        await toggle.click();
        await expect.poll(() => wrapped.evaluate((el) => el.clientHeight)).toBeGreaterThan(height);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await detail.locator('[data-part="tool-line"]').first().press("Enter");
        await expect(output).toHaveCount(0);
        await fold.press("Space");
        await page.keyboard.press("Control+Alt+f");
        const head = log.locator('[data-part="process-head"] button').first();
        await expect(log.locator('[data-part="process-block"]')).toHaveAttribute(
          "data-state",
          "finished",
        );
        await expect(
          log.locator('[data-part="process-head"] [data-part="tool-errors"]'),
        ).toBeVisible();
        if ((await head.getAttribute("aria-expanded")) === "false") await head.click();
        await expect(steps).toHaveCount(4);
        await expect(steps.nth(2).locator('[data-part="tool-line"]').first()).toHaveAttribute(
          "aria-expanded",
          "false",
        );
      });

      test("marks only covered interjections, including an attachment without prose", async ({
        page,
      }) => {
        await page.keyboard.press("Control+Alt+i");
        const rows = page.getByRole("log").locator("[data-interjection]");
        await expect(rows).toHaveCount(2);
        const first = rows.first().locator(".cb-bubble");
        const second = rows.last().locator(".cb-bubble-atts");
        await expect(rows.first()).toContainText("Check totals");
        await expect(rows.last()).toContainText("notes.txt");
        for (const row of [rows.first(), rows.last()]) {
          await expect(row).toHaveAttribute("data-interjection", "uncovered");
          await expect(row).toContainText(locale === "en" ? "Pending" : "待处理");
        }
        for (const box of [first, second]) {
          await expect(box).toHaveCSS("border-top-style", "dashed");
          await expect(box).toHaveCSS("border-top-width", "1px");
        }
        await page.keyboard.press("Control+Alt+j");
        await expect(first).toHaveCSS("border-top-style", "solid");
        await expect(second).toHaveCSS("border-top-style", "dashed");
        await page.keyboard.press("Control+Alt+k");
        await expect(rows).toHaveCount(2);
        for (const row of [rows.first(), rows.last()]) {
          await expect(row).toHaveAttribute("data-interjection", "included");
          await expect(row).toContainText(
            locale === "en" ? "Included in a model request" : "已计入模型请求",
          );
        }
        for (const box of [first, second]) {
          await expect(box).toHaveCSS("border-top-style", "solid");
          await expect(box).toHaveCSS("border-top-width", "1px");
        }
      });

      test("pins only above the viewport and selects a supplied attachment name", async ({
        page,
      }) => {
        const pin = page.locator(".cb-conv-center > .cb-conv-prompt");
        const source = page.getByRole("log").locator("[data-prompt-key]");
        const scroll = page.locator(".cb-conv-center > .cb-conv-scroll");
        await expect(pin).toContainText("Review inventory");
        await expect(pin).toHaveAttribute("aria-hidden", "true");
        await expect(pin).toHaveCSS("pointer-events", "none");
        expect(await pin.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
        await source.evaluate((el) => {
          const view = el.closest(".cb-conv-scroll");
          if (!view) throw new Error("Missing viewport");
          view.scrollTop +=
            el.getBoundingClientRect().bottom - view.getBoundingClientRect().top - 12;
        });
        await expect(source).toBeInViewport();
        await expect(pin).toBeHidden();
        await scroll.hover();
        await page.mouse.wheel(0, 60);
        await expect(pin).toContainText("Review inventory");
        await scroll.evaluate((el) => {
          el.scrollTop = -el.scrollHeight;
        });
        await expect(pin).toBeHidden();
        await expect(source).not.toBeInViewport();
        await page.keyboard.press("Control+Alt+u");
        await expect(page.locator('[data-flow="unnamed"]')).toHaveCount(1);
        await expect(source).toHaveCount(0);
        await expect(pin).toHaveCount(0);
        await scroll.evaluate((el) => {
          el.scrollTop = 0;
        });
        await page.keyboard.press("Control+Alt+m");
        await expect(pin).toHaveText("inventory.csv");
        await expect(source).toContainText("inventory.csv");
      });

      test("keeps a detached reader in place until Latest is activated", async ({ page }) => {
        const pin = page.locator(".cb-conv-prompt");
        const latest = page.locator('[data-part="latest"] button');
        const anchor = page
          .getByRole("log")
          .getByText("Section 24 reconciled.", { exact: true })
          .last();
        await anchor.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await expect(anchor).toBeInViewport();
        await expect(pin).toContainText("Review inventory");
        const top = () => anchor.evaluate((el) => el.getBoundingClientRect().top);
        const before = await top();
        await page.keyboard.press("Control+Alt+h");
        await expect(page.getByRole("log")).toContainText("Review last year.");
        await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
        await expect(latest).toHaveCount(0);
        await page.keyboard.press("Control+Alt+n");
        await expect(latest).toBeVisible();
        await expect(pin).toBeHidden();
        await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
        await latest.click();
        await expect(page.getByRole("log").locator("[data-prompt-key]")).toBeInViewport();
        await expect(latest).toHaveCount(0);
      });

      if (compact) {
        test("clears the pin over focus and leaves Latest usable in a short window", async ({
          page,
        }) => {
          const pin = page.locator(".cb-conv-prompt");
          const fold = page.locator('[data-part="process-fold"]');
          const latest = page.locator('[data-part="latest"] button');
          await expect(pin).toBeVisible();
          // Reveal the two long outputs so the rail can scroll past the pinned prompt.
          await fold.press("Enter");
          await expect(fold).toHaveAttribute("aria-expanded", "true");
          await fold.evaluate((el) => {
            const view = el.closest(".cb-conv-scroll");
            const strip = document.querySelector(".cb-conv-prompt");
            if (!view || !strip) throw new Error("Missing prompt geometry");
            view.scrollTop += el.getBoundingClientRect().top - strip.getBoundingClientRect().top;
          });
          await expect(fold).toBeFocused();
          await expect(pin).toBeHidden();
          expect(
            await fold.evaluate((el) => {
              const strip = document.querySelector(".cb-conv-prompt")?.getBoundingClientRect();
              const rect = el.getBoundingClientRect();
              return strip && rect.top < strip.bottom && rect.bottom > strip.top;
            }),
          ).toBe(true);
          await page.keyboard.press("Tab");
          await expect(pin).toBeVisible();
          const anchor = page
            .getByRole("log")
            .getByText("Section 24 reconciled.", { exact: true })
            .last();
          await anchor.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await expect(anchor).toBeInViewport();
          await page.keyboard.press("Control+Alt+a");
          await expect(latest).toBeVisible();
          await expect(pin).toBeVisible();
          const shortHeight = await latest.evaluate((button) => {
            const strip = document.querySelector(".cb-conv-prompt");
            if (!strip) throw new Error("Missing prompt");
            return Math.round(
              window.innerHeight -
                button.getBoundingClientRect().top +
                strip.getBoundingClientRect().top +
                4,
            );
          });
          await page.setViewportSize({ width, height: shortHeight });
          await expect(pin).toBeHidden();
          await expect(latest).toBeInViewport();
          expect(
            await latest.evaluate((button) => button.getBoundingClientRect().height),
          ).toBeGreaterThanOrEqual(44);
          await latest.tap();
          await expect(latest).toHaveCount(0);
          await expect
            .poll(() => page.locator(".cb-conv-scroll").evaluate((el) => el.scrollTop))
            .toBe(0);
          await page.setViewportSize({ width, height: 844 });
          await expect(pin).toContainText("Review inventory");
        });
      }
    });
  }
}

for (const state of ["new", "thread"]) {
  test(`desktop skip link clears the window controls and focuses ${state} content`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as { capybaraShell: unknown }).capybaraShell = {
        version: 1,
        kind: "desktop",
        platform: "macos",
        on: () => () => {},
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
        controls: { x: 0, y: 0, width: 92, height: 48 },
        capabilities: {},
      };
    });
    await openInteractive(page, `/dev/ui/templates/conversation?state=${state}`);
    await expect(page.locator("html")).toHaveAttribute("data-shell", "desktop");
    const skip = page.locator(".cb-skip-link");
    for (const width of [841, 600, 480]) {
      await page.setViewportSize({ width, height: 760 });
      await skip.focus();
      await expect(skip).toBeFocused();
      await expect(skip).toBeInViewport({ ratio: 1 });
      const box = await skip.boundingBox();
      expect(box && (box.y >= 48 || box.x >= 92)).toBe(true);
    }
    await skip.press("Enter");
    await expect(page.locator(".cb-shell-main")).toBeFocused();
  });
}

test("reduced motion keeps the thread aligned on the first resized frame", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openInteractive(page, "/dev/ui/templates/conversation?state=thread");
  const offsets = await page.locator(".cb-conv-center").evaluate(async (center) => {
    const thread = center.querySelector('[data-part="thread"]');
    const composer = center.querySelector('[data-part="composer"]');
    if (!thread || !composer) throw new Error("Missing conversation columns");
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const results = [];
    for (const width of [1016, 791, 792, 590, 900]) {
      await frame();
      center.style.flex = `0 0 ${width}px`;
      // Flush layout so a transition from the previous width is visible on the next frame.
      void center.clientWidth;
      await frame();
      const actual = center.clientWidth;
      const text = thread.getBoundingClientRect();
      const input = composer.getBoundingClientRect();
      results.push({
        width,
        actual,
        left: text.left - input.left,
        right: text.right - input.right,
      });
    }
    return results;
  });
  for (const { width, actual, left, right } of offsets) {
    expect(actual).toBe(width);
    expect(Math.max(Math.abs(left), Math.abs(right)), `center width ${width}`).toBeLessThanOrEqual(
      1,
    );
  }
});
