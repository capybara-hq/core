import { readFileSync } from "node:fs";
import { type Browser, expect, type Page, test } from "@playwright/test";
import { CSRF, currentOrg } from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

/**
 * Themes (spec `docs/superpowers/specs/2026-11-08-themes-design.md`). First paint (§8): the layouts
 * link the resolved theme's stylesheet in the streamed `<head>`, so the document is themed before
 * any client code runs: the workspace with the org default, the sign-in page with the platform
 * default and its wordmark (§3, through the design context), without the scheme toggle under a
 * single-scheme theme (§10).
 *
 * Seeding: the super admin imports the fixture plugin `fake-theme` (`CAPYBARA_E2E_THEME_TGZ`,
 * packed by global-setup; themes `neon-grid`: dark only, wordmark `NEON GRID`; `paper`: light and
 * dark) with scope `all`, then sets the levels through the settings APIs; each case puts its level
 * back, so the other specs see the built-in theme.
 */

/** A theme of the org's listing (the part these cases read). */
interface Listed {
  id: string;
  name: { en: string };
  cssUrl: string;
}

/** Neon Grid's dark `bg` and Paper's dark `accent` (fixture `fake-theme`, its theme files). */
const NEON_GRID_BG = "#05070d";
const PAPER_DARK_ACCENT = "#e0a070";
/** Neon Grid's dark accent. */
const NEON_GRID_ACCENT = "#fce300";

/** The fixture's themes these cases use, by English name. */
interface FixtureThemes {
  neonGrid: Listed;
  paper: Listed;
  brandKit: Listed;
}

/** Imports `fake-theme` once (scope `all`); returns the `platform_themes` ids by English name. */
async function themeIds(page: Page): Promise<FixtureThemes> {
  const orgId = await currentOrg(page);
  const list = async () => {
    const r = await page.request.get(`/api/v1/orgs/${orgId}/themes`);
    expect(r.ok(), await r.text()).toBe(true);
    return ((await r.json()) as { themes: Listed[] }).themes;
  };
  const byName = (themes: Listed[], en: string) => themes.find((t) => t.name.en === en);
  if (byName(await list(), "Neon Grid") === undefined) {
    const tgz = process.env.CAPYBARA_E2E_THEME_TGZ;
    expect(tgz, "global-setup writes CAPYBARA_E2E_THEME_TGZ").toBeTruthy();
    const staged = await page.request.post("/api/v1/admin/catalog/import/file", {
      headers: { ...CSRF, "content-type": "application/octet-stream" },
      data: readFileSync(tgz as string),
    });
    expect(staged.ok(), await staged.text()).toBe(true);
    const { stagingId, review } = (await staged.json()) as {
      stagingId: string;
      review: { reviewHash: string };
    };
    const confirmed = await page.request.post(
      `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
      { headers: CSRF, data: { reviewHash: review.reviewHash, scope: "all" } },
    );
    expect(confirmed.status(), await confirmed.text()).toBe(201);
  }
  let found: FixtureThemes | null = null;
  await expect
    .poll(async () => {
      const themes = await list();
      const neonGrid = byName(themes, "Neon Grid");
      const paper = byName(themes, "Paper");
      const brandKit = byName(themes, "Brand Kit");
      found = neonGrid && paper && brandKit ? { neonGrid, paper, brandKit } : null;
      return found !== null;
    })
    .toBe(true);
  return found as unknown as FixtureThemes;
}

async function setOrgTheme(page: Page, id: string | null): Promise<void> {
  const r = await page.request.patch(`/api/v1/orgs/${await currentOrg(page)}/settings`, {
    headers: CSRF,
    data: { theme: { id, personal: "allowed" } },
  });
  expect(r.ok(), await r.text()).toBe(true);
}

async function setPlatformTheme(page: Page, id: string | null): Promise<void> {
  const r = await page.request.put("/api/v1/admin/settings", {
    headers: CSRF,
    data: { uiTheme: { id } },
  });
  expect(r.ok(), await r.text()).toBe(true);
}

/** What a document holds when DOMContentLoaded fires (before any client fetch answers). */
type FirstPaint = { bg: string; accent: string; themeLinkInHead: boolean; text: string };

/** Records the root's theme tokens and the head's theme link at every document's DOMContentLoaded. */
async function recordFirstPaint(page: Page): Promise<() => Promise<FirstPaint>> {
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const root = getComputedStyle(document.documentElement);
      (window as unknown as { __firstPaint: unknown }).__firstPaint = {
        bg: root.getPropertyValue("--cb-bg").trim().toLowerCase(),
        accent: root.getPropertyValue("--cb-accent").trim().toLowerCase(),
        themeLinkInHead:
          document.head.querySelector('link[rel="stylesheet"][href$="/theme.css"]') !== null,
        text: document.body.innerText,
      };
    });
  });
  return () =>
    page.evaluate(() => (window as unknown as { __firstPaint: FirstPaint }).__firstPaint);
}

/** A signed-out tab on the e2e web. */
async function anonymousPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    baseURL: process.env.CAPYBARA_E2E_BASE_URL as string,
    locale: "zh-CN",
  });
  return context.newPage();
}

test.describe("first paint", () => {
  test("the workspace paints with the org default theme", async ({ page }) => {
    await signIn(page);
    const { paper } = await themeIds(page);
    const prefs = await page.request.put("/api/v1/me/preferences", {
      headers: CSRF,
      data: { theme: null },
    });
    expect(prefs.ok(), await prefs.text()).toBe(true);
    await setOrgTheme(page, paper.id);
    try {
      // the streamed document carries the link in its <head> (React hoisted it from the layout)
      const doc = await (await page.request.get("/")).text();
      const head = doc.slice(0, doc.indexOf("</head>"));
      expect(head).toContain(paper.cssUrl);
      const firstPaint = await recordFirstPaint(page);
      const res = await page.goto("/");
      expect(res?.status()).toBe(200);
      // no `cb-theme` cookie: the dark scheme, Paper's dark accent
      expect(await firstPaint()).toMatchObject({
        accent: PAPER_DARK_ACCENT,
        themeLinkInHead: true,
      });
    } finally {
      await setOrgTheme(page, null);
    }
  });

  test("the sign-in page paints with the platform default theme and its wordmark", async ({
    page,
    browser,
  }) => {
    await signIn(page);
    const { neonGrid } = await themeIds(page);
    await setPlatformTheme(page, neonGrid.id);
    const visitor = await anonymousPage(browser);
    try {
      const firstPaint = await recordFirstPaint(visitor);
      const res = await visitor.goto("/login");
      expect(res?.status()).toBe(200);
      const seen = await firstPaint();
      expect(seen).toMatchObject({ bg: NEON_GRID_BG, themeLinkInHead: true });
      expect(seen.text).toContain("NEON GRID");
      expect(seen.text).not.toContain("CAPYBARA");
      // a single-scheme theme: the PreferenceBar keeps the language, without the scheme toggle
      await expect(visitor.locator('[data-part="preferences"]')).toBeVisible();
      await expect(visitor.getByRole("radiogroup")).toHaveCount(0);
    } finally {
      await visitor.context().close();
      await setPlatformTheme(page, null);
    }
  });
});

/** UI copy from the zh messages (the specs read zh). */
const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");
const AP = zh.appearance;

test("a scheme switch paints borders and surfaces together", async ({ page }) => {
  await signIn(page);
  await page.goto("/agents");
  await hydrated(page);
  const picker = page
    .locator('[data-part="sidebar"]')
    .getByRole("radiogroup", { name: zh.common.theme });
  for (const [label, theme] of [
    [zh.common.themeLight, "light"],
    [zh.common.themeDark, "dark"],
  ] as const) {
    const choice = picker.getByRole("radio", { name: label });
    await expect(choice).toBeVisible();
    // Read the very first styles in the same task. Retrying would miss a short flash.
    const snapshot = await choice.evaluate((el) => {
      if (!(el instanceof HTMLInputElement)) throw new Error("Expected a theme radio input");
      el.click();
      const borders = document
        .getAnimations()
        .filter(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.transitionProperty.startsWith("border-"),
        );
      return { theme: document.documentElement.dataset.theme, borders: borders.length };
    });
    expect(snapshot).toEqual({ theme, borders: 0 });
  }
});

async function setOrgSetting(
  page: Page,
  theme: { id: string | null; personal: "allowed" | "locked" },
): Promise<void> {
  const r = await page.request.patch(`/api/v1/orgs/${await currentOrg(page)}/settings`, {
    headers: CSRF,
    data: { theme },
  });
  expect(r.ok(), await r.text()).toBe(true);
}

/**
 * A member of the admin's org in a new browser context, signed in through an invitation (the
 * accept call signs the new account in). The org has an agent the member can see, else the
 * workspace shows the setup layout.
 */
async function newMember(page: Page, browser: Browser): Promise<Page> {
  const run = Date.now().toString(36);
  const orgId = await currentOrg(page);
  const agent = await page.request.post(`/api/v1/orgs/${orgId}/agents`, {
    headers: CSRF,
    data: {
      definition: {
        name: `Themes shared ${run}`,
        instructions: "Help.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "org",
    },
  });
  expect(agent.status(), await agent.text()).toBe(201);
  const invite = await page.request.post(`/api/v1/orgs/${orgId}/invitations`, {
    headers: CSRF,
    data: { role: "member", expiresInHours: 24 },
  });
  expect(invite.status(), await invite.text()).toBe(201);
  const { token } = (await invite.json()) as { token: string };
  const context = await browser.newContext({
    baseURL: process.env.CAPYBARA_E2E_BASE_URL as string,
    locale: "zh-CN",
  });
  const accept = await context.request.post(`/api/v1/invitations/${token}/accept`, {
    headers: CSRF,
    data: {
      login: `theme-member-${run}`,
      password: "member-password-123",
      displayName: `M ${run}`,
    },
  });
  expect(accept.status(), await accept.text()).toBeLessThan(300);
  return context.newPage();
}

/** The root's value of a theme token now. */
const rootToken = (page: Page, name: string) =>
  page.evaluate(
    (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim().toLowerCase(),
    name,
  );

test.describe("appearance pages", () => {
  test("a member picks Paper in 偏好设置 › 外观: the page's tokens change without a reload", async ({
    page,
    browser,
  }) => {
    await signIn(page);
    await themeIds(page);
    await setOrgSetting(page, { id: null, personal: "allowed" });
    const member = await newMember(page, browser);
    try {
      await member.goto("/account/preferences");
      await hydrated(member);
      const picker = member.getByRole("radiogroup", { name: AP.personal.label });
      await expect(picker.getByRole("radio", { name: /纸张/ })).toBeVisible();
      // the built-in dark accent first (no cb-theme cookie: dark)
      const before = await rootToken(member, "--cb-accent");
      expect(before).not.toBe(PAPER_DARK_ACCENT);
      // a marker on the window: a reload would drop it
      await member.evaluate(() => {
        (window as unknown as { __kept: boolean }).__kept = true;
      });
      await picker.getByRole("radio", { name: /纸张/ }).click();
      await member.getByRole("button", { name: zh.preferences.save }).click();
      // Paper overrides the dark accent only (its bg stays the built-in one)
      await expect.poll(() => rootToken(member, "--cb-accent")).toBe(PAPER_DARK_ACCENT);
      expect(await member.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(
        true,
      );
    } finally {
      await member.context().close();
    }
  });

  test("switching the org default in one page: theme → built-in and A → B → A apply only the current theme's tokens", async ({
    page,
  }) => {
    await signIn(page);
    await themeIds(page);
    const prefs = await page.request.put("/api/v1/me/preferences", {
      headers: CSRF,
      data: { theme: null },
    });
    expect(prefs.ok(), await prefs.text()).toBe(true);
    await setPlatformTheme(page, null);
    await setOrgSetting(page, { id: null, personal: "allowed" });
    try {
      await page.goto("/settings/appearance");
      await hydrated(page);
      // the built-in theme's values (no cb-theme cookie: dark)
      const builtin = {
        bg: await rootToken(page, "--cb-bg"),
        accent: await rootToken(page, "--cb-accent"),
      };
      expect(builtin.bg).not.toBe(NEON_GRID_BG);
      expect(builtin.accent).not.toBe(PAPER_DARK_ACCENT);
      // a marker on the window: a reload would drop it
      await page.evaluate(() => {
        (window as unknown as { __kept: boolean }).__kept = true;
      });
      const picker = page.getByRole("radiogroup", { name: AP.org.label });
      const pick = async (name: RegExp) => {
        await picker.getByRole("radio", { name }).click();
        await page.getByRole("button", { name: AP.save }).click();
      };
      const tokens = async () => ({
        bg: await rootToken(page, "--cb-bg"),
        accent: await rootToken(page, "--cb-accent"),
      });
      const neonGrid = { bg: NEON_GRID_BG, accent: NEON_GRID_ACCENT };
      // Paper overrides the dark accent only, so the bg stays the built-in one
      const paper = { bg: builtin.bg, accent: PAPER_DARK_ACCENT };

      // a theme, then the built-in theme: nothing of the theme stays applied
      await pick(/霓虹网格/);
      await expect.poll(tokens).toEqual(neonGrid);
      await pick(new RegExp(AP.followPlatform));
      await expect.poll(tokens).toEqual(builtin);

      // A → B → A: B leaves no A token behind, and A wins again on the way back
      await pick(/霓虹网格/);
      await expect.poll(tokens).toEqual(neonGrid);
      await pick(/纸张/);
      await expect.poll(tokens).toEqual(paper);
      await pick(/霓虹网格/);
      await expect.poll(tokens).toEqual(neonGrid);

      expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(
        true,
      );
    } finally {
      await setOrgSetting(page, { id: null, personal: "allowed" });
    }
  });

  test("an org admin sets Neon Grid with 允许成员自选 off: the member sees the lock line, 组织设置 › 外观 read only, no scheme toggle", async ({
    page,
    browser,
  }) => {
    await signIn(page);
    await themeIds(page);
    await setOrgSetting(page, { id: null, personal: "allowed" });
    const member = await newMember(page, browser);
    try {
      // the admin, in 组织设置 › 外观 (the built-in theme: the account row's scheme toggle is there)
      await page.goto("/settings/appearance");
      const schemeToggle = page
        .locator('[data-part="sidebar"]')
        .getByRole("radiogroup", { name: zh.common.theme });
      await expect(schemeToggle).toBeVisible();
      await page
        .getByRole("radiogroup", { name: AP.org.label })
        .getByRole("radio", { name: /霓虹网格/ })
        .click();
      await page.getByRole("switch", { name: AP.org.personal }).click();
      await page.getByRole("button", { name: AP.save }).click();
      await expect(page.getByText(AP.saved)).toBeVisible();
      // the whole workspace is Neon Grid now: dark only, so the account row has no scheme toggle
      await expect.poll(() => rootToken(page, "--cb-bg")).toBe(NEON_GRID_BG);
      await expect(schemeToggle).toHaveCount(0);

      // the member: the lock line instead of the cards
      await member.goto("/account/preferences");
      await expect(member.getByText(AP.personal.locked)).toBeVisible();
      await expect(member.getByRole("radiogroup", { name: AP.personal.label })).toHaveCount(0);

      // 组织设置 › 外观, read only: the choice shown, every control disabled, no save
      await member.goto("/settings/appearance");
      const picker = member.getByRole("radiogroup", { name: AP.org.label });
      await expect(picker.getByRole("radio", { name: /霓虹网格/ })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      for (const radio of await picker.getByRole("radio").all()) await expect(radio).toBeDisabled();
      await expect(member.getByRole("switch", { name: AP.org.personal })).toBeDisabled();
      await expect(member.getByText(zh.orgSettings.readonly)).toBeVisible();
      await expect(member.getByRole("button", { name: AP.save })).toHaveCount(0);
    } finally {
      await member.context().close();
      await setOrgSetting(page, { id: null, personal: "allowed" });
    }
  });

  test("the super admin: 主题 in the admin nav, the fixture's themes on /admin/themes by their names, only `all` themes as 平台默认主题", async ({
    page,
  }) => {
    await signIn(page);
    const { paper } = await themeIds(page);
    await setPlatformTheme(page, null);
    await page.goto("/admin");
    await page.getByRole("link", { name: zh.admin.nav.themes, exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/themes$/);
    const table = page.getByRole("table", { name: zh.adminComponents.titles.theme });
    await expect(table.getByRole("link", { name: "霓虹网格", exact: true })).toBeVisible();
    await expect(table.getByRole("link", { name: "纸张", exact: true })).toBeVisible();

    // Paper gets its own `optional` scope: no longer offered as the platform default
    const scope = async (target: object) => {
      const preview = await page.request.post(
        `/api/v1/admin/components/theme/${paper.id}/scope/preview`,
        { headers: CSRF, data: target },
      );
      expect(preview.ok(), await preview.text()).toBe(true);
      const { scopeHash } = (await preview.json()) as { scopeHash: string };
      const put = await page.request.put(`/api/v1/admin/components/theme/${paper.id}/scope`, {
        headers: CSRF,
        data: { ...target, scopeHash },
      });
      expect(put.ok(), await put.text()).toBe(true);
    };
    await scope({ scope: "optional" });
    try {
      await page.goto("/admin/settings");
      const picker = page.getByRole("radiogroup", { name: AP.platform.label });
      await expect(picker.getByRole("radio", { name: /霓虹网格/ })).toBeVisible();
      await expect(picker.getByRole("radio", { name: /品牌套件/ })).toBeVisible();
      await expect(picker.getByRole("radio", { name: AP.builtin })).toBeVisible();
      await expect(picker.getByRole("radio", { name: /纸张/ })).toHaveCount(0);
      await expect(picker.getByRole("radio")).toHaveCount(3);
    } finally {
      await scope({ follow: true });
    }
  });
});

/**
 * Theme brand coverage (spec `docs/superpowers/specs/2026-11-22-theme-brand-coverage-design.md`
 * §3, §5, §6) under the fixture's `brand-kit` (mark, wordmark `BRAND KIT`, illustration, app icons,
 * `decoration: "none"`) as the platform default: the pages outside the route-group layouts draw the
 * brand cookie's theme, else the platform default; the manifest lists the theme's app icons; the
 * graphics show no capybara. Each case puts the platform default back.
 */
test.describe("theme brand coverage", () => {
  /**
   * A path outside the route groups whose page answers notFound(): the design catalog's unknown
   * route reaches the root 404 (any other unknown path falls to the workspace's `[...rest]`).
   */
  const NO_PAGE = "/dev/ui/no-such-page";
  /** The brand cookie's name on the page's origin: `__Host-cb-brand` over https, else `cb-brand`. */
  const brandCookie = (page: Page) =>
    new URL(page.url()).protocol === "https:" ? "__Host-cb-brand" : "cb-brand";
  const hasBrandCookie = async (page: Page) =>
    (await page.context().cookies()).some((c) => c.name === brandCookie(page));
  const themeLink = (page: Page) =>
    page.locator('head link[rel="stylesheet"][data-precedence="theme"]:not([disabled])');

  test("the root 404 links the theme CSS and draws the mark", async ({ page, browser }) => {
    await signIn(page);
    const { brandKit } = await themeIds(page);
    await setPlatformTheme(page, brandKit.id);
    const visitor = await anonymousPage(browser);
    try {
      const res = await visitor.goto(NO_PAGE);
      expect(res?.status()).toBe(404);
      await expect(visitor.locator('[data-template="StatusPage"]')).toHaveAttribute(
        "data-kind",
        "404",
      );
      await expect(themeLink(visitor)).toHaveAttribute("href", brandKit.cssUrl);
      await expect(visitor.locator('[data-part="logo-mark"]').first()).toBeVisible();
    } finally {
      await visitor.context().close();
      await setPlatformTheme(page, null);
    }
  });

  test("the brand cookie holds the theme this browser drew: the root 404 keeps it after the default changes", async ({
    page,
    browser,
  }) => {
    await signIn(page);
    const { brandKit } = await themeIds(page);
    await setPlatformTheme(page, brandKit.id);
    const visitor = await anonymousPage(browser);
    try {
      await visitor.goto("/login");
      await hydrated(visitor);
      await expect.poll(() => hasBrandCookie(visitor)).toBe(true);
      await setPlatformTheme(page, null);
      await visitor.goto(NO_PAGE);
      await expect(themeLink(visitor)).toHaveAttribute("href", brandKit.cssUrl);
      // a themed document under the built-in theme deletes it
      await visitor.goto("/login");
      await hydrated(visitor);
      await expect.poll(() => hasBrandCookie(visitor)).toBe(false);
    } finally {
      await visitor.context().close();
      await setPlatformTheme(page, null);
    }
  });

  // The fake kernel is shared by every spec and cannot stop answering for one document here, so
  // the starting frame under the cookie's theme is covered by the (app) layout's component test
  // (apps/web/test/app-layout.test.tsx) and the root error pages by root-error-pages.test.tsx.
  test.skip("KernelStarting renders the cookie's theme", () => {});

  test("the manifest lists the theme's app icons", async ({ page }) => {
    await signIn(page);
    const { brandKit } = await themeIds(page);
    await setPlatformTheme(page, brandKit.id);
    try {
      const res = await page.request.get("/manifest.webmanifest");
      expect(res.ok()).toBe(true);
      const m = (await res.json()) as { icons: { src: string; purpose: string }[] };
      const prefix = brandKit.cssUrl.slice(0, brandKit.cssUrl.indexOf("/r"));
      expect(m.icons.map((i) => i.purpose)).toEqual(["any", "maskable"]);
      for (const icon of m.icons) expect(icon.src.startsWith(`${prefix}/assets/`)).toBe(true);
    } finally {
      await setPlatformTheme(page, null);
    }
  });

  test("empty states show the theme art and no capybara", async ({ page }) => {
    await signIn(page);
    const { brandKit } = await themeIds(page);
    await setOrgTheme(page, null);
    await setPlatformTheme(page, brandKit.id);
    try {
      await page.goto("/automations");
      const empty = page.locator('[data-part="empty-state"]').first();
      await expect(empty).toBeVisible();
      await expect(empty.locator('[data-part="empty-brand-art"]')).toHaveCount(1);
      await expect(empty.locator(".cb-logo-line")).toHaveCount(0);
    } finally {
      await setPlatformTheme(page, null);
    }
  });

  test("sign-in without dither under brand-kit", async ({ page, browser }) => {
    await signIn(page);
    const { brandKit } = await themeIds(page);
    await setPlatformTheme(page, brandKit.id);
    const visitor = await anonymousPage(browser);
    try {
      await visitor.goto("/login");
      const auth = visitor.locator('[data-template="AuthPage"]');
      await expect(auth).toHaveAttribute("data-decoration", "none");
      await expect(visitor.locator(".cb-dither")).toHaveCount(0);
      await expect(visitor.getByText("BRAND KIT").first()).toBeVisible();
    } finally {
      await visitor.context().close();
      await setPlatformTheme(page, null);
    }
  });
});
