import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { createMcpConnector, currentOrg, designZh } from "./support/chat";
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

test("login keeps the language focus ring visible when tabbing in a short window", async ({
  page,
}) => {
  await page.setViewportSize({ width: 568, height: 260 });
  await page.emulateMedia({ colorScheme: "light" });
  await surface(page, "/login", "AuthPage");
  const card = page.locator('[data-part="auth-card"]');
  const form = card.locator("form");
  const login = form.getByLabel(zh.login.loginLabel);
  await expect(login).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const language = page.getByRole("combobox", { name: zh.common.language });
  // The form appears once sign-in sources resolve. Their buttons follow it in the card.
  const ssoButtons = await card.locator("button:not(form button)").all();
  const controls = [
    login,
    form.getByLabel(zh.login.passwordLabel),
    form.getByRole("button", { name: zh.login.submit, exact: true }),
    ...ssoButtons,
    language,
    page.getByRole("radio", { checked: true }),
  ];
  for (const [index, control] of [...controls, ...controls.slice(0, -1).reverse()].entries()) {
    await page.keyboard.press(index >= controls.length ? "Shift+Tab" : "Tab");
    await expect(control).toBeFocused();
    if (control === language) {
      // The select draws a 3px focus ring outside its border.
      await expect
        .poll(() =>
          language.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            return Math.min(rect.top, innerHeight - rect.bottom);
          }),
        )
        .toBeGreaterThanOrEqual(3);
      // Extra SSO buttons can move the select clear of the edge even without scroll padding.
      const clearance = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        return Math.min(
          Number.parseFloat(style.scrollPaddingBlockStart),
          Number.parseFloat(style.scrollPaddingBlockEnd),
        );
      });
      expect(clearance).toBeGreaterThanOrEqual(3);
    }
  }
});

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

for (const [path, template] of [
  ["/settings/audit", "SettingsPage"],
  ["/admin/audit", "ListPage"],
] as const) {
  test(`audit filters keep keyboard focus across a resize on ${path}`, async ({ page }) => {
    await signIn(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 780 });
    await surface(page, `${path}?q=design`, template);
    const trigger = page.locator('[data-part="body-filter-tools"] button');
    const sheet = page.getByRole("dialog");
    const row = page.locator('[data-part="list-filters"]:visible');
    await trigger.press("Enter");
    await expect(sheet).toBeVisible();
    await sheet.getByRole("combobox").first().focus();
    await page.setViewportSize({ width: 600, height: 780 });
    await expect(sheet).toHaveCount(0);
    await expect(row.getByRole("combobox").first()).toBeFocused();
    await page.setViewportSize({ width: 599, height: 780 });
    await expect(trigger).toBeFocused();
    await expect(sheet).toHaveCount(0);

    await page.setViewportSize({ width: 840, height: 780 });
    await expect(row.getByRole("combobox").first()).toBeFocused();
    const search = page.locator(
      '[data-part="list-search"] input:visible, [data-part="list-compact-search"] input:visible',
    );
    await expect(search).toHaveValue("design");
    await search.press("ArrowRight");
    await search.evaluate((el: HTMLInputElement) => el.setSelectionRange(1, 4, "backward"));
    for (const width of [390, 840]) {
      await page.setViewportSize({ width, height: 780 });
      if (width === 390) await expect(trigger).toBeVisible();
      else await expect(trigger).toHaveCount(0);
      await expect(search).toBeFocused();
      await expect(search).toHaveValue("design");
      expect(
        await search.evaluate((el: HTMLInputElement) => [
          el.selectionStart,
          el.selectionEnd,
          el.selectionDirection,
        ]),
      ).toEqual([1, 4, "backward"]);
    }
  });
}

for (const area of ["capacity", "connector"]) {
  test(`inline filters keep keyboard focus across a resize on ${area}`, async ({ page }) => {
    await signIn(page, { agent: false });
    const org = await currentOrg(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 390, height: 740 });
    if (area === "capacity") {
      await surface(page, `/admin/capacity?orgId=${org}`, "ListPage");
    } else {
      const slug = `filters${randomUUID().slice(0, 8)}`;
      const id = await createMcpConnector(page, org, "Filter reports", slug);
      await surface(page, `/admin/connectors/${id}`, "DetailPage");
    }
    const trigger = page.getByRole("button", { name: new RegExp(`^${designZh("shell.filter")}`) });
    const sheet = page.getByRole("dialog");
    const first = page.locator('[data-part="list-filters"]').getByRole("combobox").first();
    await trigger.press("Enter");
    await sheet.getByRole("combobox").first().focus();
    await page.setViewportSize({ width: 600, height: 740 });
    await expect(sheet).toHaveCount(0);
    await expect(first).toBeFocused();
    await page.setViewportSize({ width: 599, height: 740 });
    await expect(trigger).toBeFocused();
    await expect(sheet).toHaveCount(0);
    await page.setViewportSize({ width: 840, height: 740 });
    await expect(first).toBeFocused();
    await page.setViewportSize({ width: 390, height: 740 });
    await expect(trigger).toBeFocused();
  });
}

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

  test("narrow plugin lists keep readable headings and full touch targets", async ({
    page,
    baseURL,
  }) => {
    await signIn(page);
    if (!baseURL) throw new Error("The Web test requires a base URL");
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL }]);
    await page.setViewportSize({ width: 320, height: 844 });
    for (const path of ["/plugins", "/admin/plugins", "/admin/plugins/inventory"]) {
      await surface(page, path, "ListPage");
      const card = path === "/plugins";
      await expect(
        page
          .locator(
            card
              ? "main .cb-object-card:visible"
              : "main :is(.cb-table-row,.cb-table-compact-row):visible",
          )
          .first(),
      ).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", /^en/);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const heading = page.locator("main .cb-pageheader-title").first();
      await expect
        .poll(() => heading.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1);
      if (card || path === "/admin/plugins") {
        const tab = page
          .locator(card ? "main .cb-settings-nav-item:visible" : "main .cb-tab:visible")
          .first();
        await expect(tab).toHaveCSS("height", card ? "30px" : "44px");
        if (!card) {
          await expect(tab).toHaveCSS("border-block-start-width", "12px");
          await expect(tab).toHaveCSS("background-clip", "padding-box");
        }
        await expect
          .poll(() =>
            tab.evaluate((element) => {
              const rect = element.getBoundingClientRect();
              const center = rect.top + rect.height / 2;
              return [-21, 21].every((offset) =>
                element.contains(
                  document.elementFromPoint(rect.left + rect.width / 2, center + offset),
                ),
              );
            }),
          )
          .toBe(true);
      }
      if (!card) {
        const summary = page.locator("main .cb-table-compact[data-summary=true]:visible");
        const first = summary.locator(".cb-table-compact-row").first();
        await expect(first.getByRole("cell")).toHaveCount(
          await summary.getByRole("columnheader").count(),
        );
        if (path === "/admin/plugins/inventory") {
          const trigger = first.getByRole("button", { name: "Revision details" });
          await trigger.tap();
          const details = page.getByRole("dialog");
          await expect(details).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(trigger).toBeFocused();
        }
      }
      const actions = [page.locator("main .cb-pageheader-actions .cb-btn:visible").first()];
      if (path !== "/admin/plugins") {
        const area = card ? ".cb-object-card-foot" : ":is(.cb-table-cell,.cb-table-compact-row)";
        actions.push(page.locator(`main ${area} .cb-btn[data-density="dense"]:visible`).first());
      }
      for (const action of actions) {
        await action.scrollIntoViewIfNeeded();
        await expect(action).toHaveCSS("height", "28px");
        await expect
          .poll(() =>
            action.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              return [-21, 21].every((offset) =>
                el.contains(
                  document.elementFromPoint(
                    rect.x + rect.width / 2,
                    rect.y + rect.height / 2 + offset,
                  ),
                ),
              );
            }),
          )
          .toBe(true);
      }
    }
  });

  for (const kind of ["mobile", "desktop"] as const) {
    test(`narrow ${kind} shell retains its list controls without native navigation`, async ({
      page,
    }) => {
      await page.addInitScript((kind) => {
        Object.defineProperty(window, "capybaraShell", {
          value: {
            version: 1,
            kind,
            platform: kind === "desktop" ? "windows" : "ios",
            capabilities: {},
            on: () => () => {},
          },
        });
      }, kind);
      await signIn(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await surface(page, "/plugins", "ListPage");
      await expect(page.locator("html")).toHaveAttribute("data-shell", kind);
      const search = page.locator(".cb-list-compact-search .cb-input:visible");
      await expect(search).toHaveCSS("height", "44px");
      await expect(search).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
      if (kind === "desktop") {
        const action = page.locator('main [data-head-primary="true"] > .cb-btn:visible');
        await expect(action).toHaveCSS("position", "fixed");
        await expect(action).toHaveCSS("height", "52px");
      }
    });
  }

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
