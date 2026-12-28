import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");

async function surface(page: Page, path: string, template: string) {
  await page.goto(path);
  await hydrated(page);
  await expect(page.locator(`[data-template="${template}"]`)).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBe(0);
}

test("an unavailable invitation retains the public layout and a route back to login", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await surface(page, "/login", "AuthPage");
  await surface(page, "/invite/unavailable-design-invitation", "AuthPage");
  await expect(page.getByRole("heading", { name: zh.invite.invalidTitle })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/login$/);
});

test.describe("Settings controls", () => {
  test.use({ hasTouch: true });

  test("settings search and filters share one touch scale", async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 600, height: 800 });
    await surface(page, "/settings/audit?range=custom", "SettingsPage");
    const filters = page.locator('[data-part="list-filters"]:visible');
    const inputs = filters.locator(".cb-input");
    const selects = filters.locator(".cb-select");
    for (const width of [600, 840, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(inputs).toHaveCount(3);
      await expect(selects).toHaveCount(3);
      for (const field of await filters.locator(".cb-input, .cb-select").all()) {
        await expect(field).toHaveCSS("height", "32px");
      }
    }
    const first = selects.first();
    const box = await first.boundingBox();
    if (!box) throw new Error("Missing time range selector");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2 + 21);
    await expect(first).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(first).toHaveAttribute("aria-expanded", "false");
  });

  test("the role selector fits every option in grouped rows and the table", async ({ page }) => {
    await signIn(page);
    await surface(page, "/settings/members", "SettingsPage");
    for (const width of [320, 390, 600, 720]) {
      await page.setViewportSize({ width, height: 800 });
      const row = page
        .locator(width < 600 ? '[data-part="compact-row"]:visible' : "tbody tr:visible")
        .filter({ has: page.locator('[data-part="select"]') })
        .first();
      const select = row.locator('[data-part="select"]');
      await expect(select).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const avatar = row.locator(".cb-person-trigger .cb-avatar");
      await expect(avatar).toHaveCount(1);
      if (width === 320) await expect(avatar).toBeHidden();
      else await expect(avatar).toBeVisible();
      // Select measures every option in one grid cell, even on the owner's disabled row.
      await expect
        .poll(() =>
          select.evaluate((field) => {
            const labels = field.querySelectorAll('[data-part="select-label"]');
            return (
              labels.length > 0 &&
              Array.from(labels).every(
                (label) => label.clientWidth > 0 && label.scrollWidth <= label.clientWidth,
              )
            );
          }),
        )
        .toBe(true);
      await expect(select).toBeInViewport({ ratio: 1 });
      const actions = row.locator(".cb-icon-btn");
      if (width >= 600) {
        const joined = row.locator("time");
        // At the narrowest table width the table scrolls underneath the sticky name.
        await actions.focus();
        await expect(actions).toBeFocused();
        await expect(joined).toBeInViewport({ ratio: 1 });
        await expect
          .poll(() =>
            joined.evaluate(
              (time) =>
                time.getBoundingClientRect().width <= (time.parentElement?.clientWidth ?? 0) + 1,
            ),
          )
          .toBe(true);
      }
      await expect(actions).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    }
  });
});

test.describe("Management with a fine pointer", () => {
  test.use({ hasTouch: false });

  test("the selected section stays reachable across a resize and a keyboard switch", async ({
    page,
  }) => {
    await signIn(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await surface(page, "/settings/audit", "SettingsPage");
    const nav = page.locator('[data-part="settings-nav"]');
    const active = nav.locator('[aria-current="page"]');
    await expect(active).toHaveAttribute("href", "/settings/audit");
    for (const width of [390, 320, 840]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(active).toBeInViewport({ ratio: 0.99 });
    }
    await nav.locator('a[href="/settings/members"]').press("Enter");
    await expect(page).toHaveURL(/\/settings\/members$/);
    await expect(active).toHaveAttribute("href", "/settings/members");
    await expect(active).toBeInViewport({ ratio: 0.99 });
  });

  test("account and workspace destinations fit the narrow Web shell", async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await surface(page, "/account/identities", "SettingsPage");
    for (const path of ["/channels", "/connectors", "/evals"]) {
      await surface(page, path, "ListPage");
    }
    await page.goBack();
    await expect(page).toHaveURL(/\/connectors$/);
    await expect(page.locator('[data-template="ListPage"]')).toBeVisible();
  });
});

test.describe("Touch management boundaries", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });

  test("touch browsers keep management routes and the console entry", async ({ page }) => {
    await signIn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await hydrated(page);
    await page.locator('[data-part="float-btn"]:visible').first().tap();
    await page.locator('[data-part="admin-entry"]:visible').tap();
    await expect(page).toHaveURL(/\/admin$/);
    for (const [path, width, height, template] of [
      ["/admin", 956, 584, "OverviewPage"],
      ["/evals", 320, 740, "ListPage"],
      ["/settings/audit", 1440, 900, "SettingsPage"],
    ] as const) {
      await page.setViewportSize({ width, height });
      await surface(page, path, template);
      await expect(page.locator('[data-part="desktop-only-gate"]')).toHaveCount(0);
    }
  });

  test("native touch keeps readable lists and hands off restricted routes", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "capybaraShell", {
        value: {
          version: 1,
          kind: "mobile",
          platform: "ios",
          capabilities: {},
          on: () => () => {},
        },
      });
    });
    await signIn(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await surface(page, "/account/identities", "SettingsPage");
    await surface(page, "/channels", "ListPage");
    await surface(page, "/connectors", "ListPage");
    for (const [path, width] of [
      ["/evals", 320],
      ["/settings/audit", 1440],
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(path);
      await hydrated(page);
      const main = page.getByRole("main");
      await expect(
        main.getByRole("heading", { name: zh.desktopOnly.title, level: 1 }),
      ).toBeVisible();
      await expect(main.getByRole("button", { name: zh.desktopOnly.copy })).toBeVisible();
      await expect(main.getByRole("link", { name: zh.desktopOnly.back })).toHaveAttribute(
        "href",
        "/",
      );
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
        .toBe(0);
      await page.goBack();
      await expect(page.locator('[data-template="ListPage"]')).toBeVisible();
    }
  });
});

test("a single opt-in detail visualization fills the remaining space without widening the column", async ({
  page,
}) => {
  await page.goto("/dev/ui/templates/detail");
  const frame = page
    .locator('.cb-template[data-template="DetailPage"] .cb-body-frame[data-width="content"]')
    .first();
  await expect(frame).toBeVisible();
  await hydrated(page);
  await page.evaluate(() => document.fonts.ready);
  // Stand in for a component slot. Core's browser suite does not install official plugins.
  await frame.evaluate((node) => {
    const graph = document.createElement("div");
    graph.style.minHeight = "520px";
    node.replaceChildren(graph);
  });
  for (const width of [1440, 390, 840, 320]) {
    await page.setViewportSize({ width, height: 960 });
    // The shell can still reserve the previous sidebar width after the viewport changes.
    const sidebar = page.locator('[data-part="sidebar"]');
    if (width < 600) await expect(sidebar).toHaveCount(0);
    else await expect(sidebar).toHaveAttribute("data-mode", width <= 840 ? "rail" : "full");
    const normalWidth = await frame.evaluate((node) => {
      const graph = node.firstElementChild;
      graph?.removeAttribute("data-cb-fill-body");
      const width = node.getBoundingClientRect().width;
      graph?.setAttribute("data-cb-fill-body", "true");
      return width;
    });
    await expect
      .poll(() =>
        frame.evaluate((node, normalWidth) => {
          const root = node.closest(".cb-template");
          const content = node.parentElement;
          const graph = node.firstElementChild;
          if (!root || !content || !graph) return false;
          const gap = root.getBoundingClientRect().bottom - graph.getBoundingClientRect().bottom;
          return (
            Math.abs(gap - Number.parseFloat(getComputedStyle(content).paddingBottom)) < 1 &&
            graph.getBoundingClientRect().width === normalWidth &&
            node.scrollWidth <= node.clientWidth
          );
        }, normalWidth),
      )
      .toBe(true);
    await page.setViewportSize({ width, height: 440 });
    await expect
      .poll(() =>
        frame.evaluate((node, compact) => {
          const scroller = compact ? node.closest(".cb-template") : node.parentElement;
          return (
            node.firstElementChild?.clientHeight === 520 &&
            scroller !== null &&
            scroller.scrollHeight > scroller.clientHeight &&
            getComputedStyle(scroller).overflowY === "auto"
          );
        }, width < 600),
      )
      .toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await frame.evaluate((node) => node.append(document.createElement("div")));
  await expect.poll(() => frame.evaluate((node) => node.firstElementChild?.clientHeight)).toBe(520);
});
