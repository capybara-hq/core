import { expect, type Page } from "@playwright/test";
import { CATALOG_ROUTES, TEMPLATE_ROUTES } from "../src/dev/catalog/routes";
import { openInteractive } from "./reference-page";
import { heightFor, MATRIX_WIDTHS, SHORT_WINDOW } from "./size-matrix";
import { test, VISUAL_NOW } from "./test";

const THEMES = ["dark", "light"] as const;
type Theme = (typeof THEMES)[number];

/** 额外在窄屏各截一张的路由（Inspector → Sheet、Rail → 筛选按钮的断点）。 */
const NARROW: Record<string, number[]> = {
  "templates/list": [1279, 959],
  "templates/form": [959],
  "templates/detail": [1024, 900],
};

/**
 * Every template's page is drawn at the width matrix of mobile layout spec §11.1 (382, 390, 768,
 * 951 and 1440, each at its own height) and once at the short window of §3.2 (844 x 390). The
 * 1440 shot keeps its name; the others carry the width (and `short`) as a suffix.
 */
const TEMPLATES = new Set<string>(TEMPLATE_ROUTES);
const matrixWidths = (route: string) =>
  TEMPLATES.has(route) ? MATRIX_WIDTHS.filter((w) => w !== 1440) : [];

const shotName = (route: string, theme: Theme, suffix = "") =>
  `${route.replaceAll("/", "-")}${suffix}-${theme}.png`;

async function open(
  page: Page,
  route: string,
  theme: Theme,
  width = 1440,
  height = heightFor(width),
) {
  await page.context().addCookies([
    {
      name: "cb-theme",
      value: theme,
      url: `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`,
    },
  ]);
  await page.setViewportSize({ width, height });
  if (route === "overlays/toast") await page.clock.install({ time: VISUAL_NOW });
  await openInteractive(page, `/dev/ui/${route}`);
  await page.evaluate(() => document.fonts.ready);
  await prepare(page, route);
}

/** 只能靠交互打开的浮层，在截图前打开；需要定格的计时在此暂停。 */
async function prepare(page: Page, route: string) {
  if (route.startsWith("overlays/") && route !== "overlays/menu" && route !== "overlays/toast") {
    await expect(page.getByRole("dialog").first()).toBeVisible();
  }
  if (route === "overlays/menu") {
    await page.getByRole("button", { name: "行操作" }).first().click();
    await expect(page.getByRole("menu")).toBeVisible();
  }
  if (route === "overlays/toast") {
    await expect(page.getByRole("alert").filter({ hasText: "终止失败" })).toBeVisible();
    // 成功 Toast 4s 后自动消失：把假时钟停在当前时刻，截图期间不再触发计时器。
    // 假时钟在读时间与暂停之间仍在走，机器慢时目标时刻可能已过去，失败就重读再试。
    for (let attempt = 1; ; attempt++) {
      try {
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 50));
        break;
      } catch (e) {
        if (attempt >= 5) throw e;
      }
    }
  }
}

for (const theme of THEMES) {
  test.describe(theme, () => {
    for (const route of CATALOG_ROUTES) {
      test(route, async ({ page }) => {
        await open(page, route, theme);
        await expect(page).toHaveScreenshot(shotName(route, theme), { fullPage: true });
        for (const width of [...matrixWidths(route), ...(NARROW[route] ?? [])]) {
          await page.setViewportSize({ width, height: heightFor(width) });
          await page.evaluate(() => document.fonts.ready);
          await expect(page).toHaveScreenshot(shotName(route, theme, `-${width}`), {
            fullPage: true,
          });
        }
        if (TEMPLATES.has(route)) {
          await page.setViewportSize(SHORT_WINDOW);
          await page.evaluate(() => document.fonts.ready);
          await expect(page).toHaveScreenshot(shotName(route, theme, "-short"), {
            fullPage: true,
          });
        }
      });
    }

    // 悬停 / 焦点 / 按下等交互态无法静态渲染，裁剪到元素截图。
    // A scope with 12 options: on a wide screen it is a Select with a filter box, cropped to the scope bar.
    test("列表：范围选择器", async ({ page }) => {
      await open(page, "templates/list", theme);
      const scope = page.locator('[data-part="list-scope"]');
      await expect(scope.getByRole("combobox", { name: "来源" })).toBeVisible();
      await expect(scope).toHaveScreenshot(shotName("templates/list-scope-select", theme));
    });

    test("交互：悬停主按钮", async ({ page }) => {
      await open(page, "components", theme);
      const button = page.getByRole("button", { name: "新建智能体" }).first();
      await button.hover();
      await expect(button).toHaveScreenshot(shotName("hover-primary-button", theme));
    });

    test("交互：按下主按钮", async ({ page }) => {
      await open(page, "components", theme);
      const button = page.getByRole("button", { name: "新建智能体" }).first();
      await button.hover();
      // 只按下不松开，定格 :active 态
      await page.mouse.down();
      await expect(button).toHaveScreenshot(shotName("pressed-primary-button", theme));
      await page.mouse.up();
    });

    test("交互：Tooltip 打开", async ({ page }) => {
      await open(page, "components", theme);
      const trigger = page.getByRole("button", { name: /提示 Tooltip/ });
      // role=tooltip 是 Radix 给读屏的隐藏副本，可见的提示框是 .cb-tooltip
      const tip = page.locator(".cb-tooltip");
      // 机器繁忙时首次悬停可能早于水合完成而丢失：移开再悬停，直到提示框出现
      await expect(async () => {
        await page.mouse.move(0, 0);
        await trigger.hover();
        await expect(tip).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
      // 出现动画（淡入 + 4px 位移）结束后再量位置，否则提示框还在移动
      await tip.evaluate((el) =>
        Promise.all(el.getAnimations({ subtree: true }).map((x) => x.finished)),
      );
      // 浮层在 Portal 中：裁剪到触发按钮与提示框的并集（外扩 8）
      const a = await trigger.boundingBox();
      const b = await tip.boundingBox();
      if (!a || !b) throw new Error("tooltip 或触发按钮不可见");
      // 取整到整像素，否则小数坐标会让裁剪尺寸在 68 / 69 之间跳动
      const x = Math.floor(Math.min(a.x, b.x) - 8);
      const y = Math.floor(Math.min(a.y, b.y) - 8);
      const clip = {
        x,
        y,
        width: Math.ceil(Math.max(a.x + a.width, b.x + b.width) + 8) - x,
        height: Math.ceil(Math.max(a.y + a.height, b.y + b.height) + 8) - y,
      };
      await expect(page).toHaveScreenshot(shotName("tooltip-open", theme), { clip });
    });

    test("交互：键盘聚焦输入框", async ({ page }) => {
      await open(page, "components", theme);
      const input = page.getByLabel("智能体名称").first();
      await input.focus();
      const field = input.locator("xpath=ancestor::div[contains(@class, 'cb-field')][1]");
      await expect(field).toHaveScreenshot(shotName("focus-input", theme));
    });

    test("交互：悬停表格行", async ({ page }) => {
      await open(page, "table", theme);
      const row = page.getByRole("row", { name: /run_8f2k1x/ }).first();
      await row.hover();
      await expect(row).toHaveScreenshot(shotName("hover-table-row", theme));
    });

    test("交互：打开行内 ⋯ 菜单", async ({ page }) => {
      await open(page, "table", theme);
      const row = page.getByRole("row", { name: /run_8f2jh8/ }).first();
      await row.getByRole("button", { name: "行操作" }).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await expect(menu).toHaveScreenshot(shotName("row-menu", theme));
    });

    test("交互：筛选 Popover", async ({ page }) => {
      await open(page, "overlays/menu", theme);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "状态: 2 项" }).click();
      const pop = page.getByRole("dialog");
      await expect(pop).toBeVisible();
      await expect(page).toHaveScreenshot(shotName("filter-popover", theme), { fullPage: true });
    });

    test("交互：危险确认输入名称后", async ({ page }) => {
      await open(page, "overlays/danger", theme);
      await page.getByRole("dialog").getByRole("textbox").fill("support-triage");
      await expect(page.getByRole("button", { name: "删除" })).toBeEnabled();
      await expect(page).toHaveScreenshot(shotName("danger-matched", theme), { fullPage: true });
    });
  });
}

for (const theme of THEMES) {
  test(`component examples fit their viewport in ${theme}`, async ({ page }) => {
    await open(page, "components", theme, 320, 800);
    for (const width of [320, 390, 768, 840, 841, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 800 });
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
        .toBe(width);
    }
  });
}

test("waterfall names retain space when the track moves to the first line", async ({ page }) => {
  await open(page, "components", "light", 503, 800);
  const tree = page.locator(".cb-waterfall").first();
  const gutter = 503 - (await tree.evaluate((node) => node.clientWidth));
  for (const width of [479, 480]) {
    await page.setViewportSize({ width: width + gutter, height: 800 });
    const row = tree
      .locator(".cb-waterfall-row")
      .filter({ has: page.locator(".cb-waterfall-meta") })
      .first();
    const label = await row.locator(".cb-waterfall-label").boundingBox();
    const track = await row.locator(".cb-waterfall-track").boundingBox();
    expect(label?.width).toBeGreaterThanOrEqual(40);
    expect(track && label && track.y >= label.y + label.height).toBe(width < 480);
  }
});

test("the selected segment casts its shadow outside its text clipping box", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openInteractive(page, "/dev/ui/reference/segmented");
  const group = page.locator('[data-ref-block="segmented-selected"]');
  const selected = group.getByRole("radio", { checked: true });
  await expect(selected).toBeVisible();
  await expect(selected).not.toHaveCSS("box-shadow", "none");
  await expect(selected).toHaveCSS("text-overflow", "ellipsis");
  await selected.press("ArrowRight");
  await expect(group.getByRole("radio", { name: "7D" })).toBeFocused();
});

test.describe("Safe mode banner", () => {
  test.use({ hasTouch: true, locale: "en-US" });

  test("the English exit label fits the action on narrow touch screens", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await openInteractive(page, "/dev/ui/components");
    const banner = page.locator('[data-part="safe-mode-banner"]');
    const exit = banner.getByRole("button", { name: "Exit safe mode" });
    await expect(exit).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 700 });
      const fits = await exit.evaluate((button) => {
        const label = document.createRange();
        label.selectNodeContents(button);
        const text = label.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return text.left >= box.left && text.right <= box.right;
      });
      expect(fits, `Exit label at ${width}px`).toBe(true);
      await banner.scrollIntoViewIfNeeded();
      await expect(banner).toBeInViewport({ ratio: 1 });
    }
  });
});
