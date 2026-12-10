import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { RECORD_ROW_MENU } from "./support/chat";
import { hydrated } from "./support/nav";
import { selectOption } from "./support/select";
import { signIn } from "./support/sign-in";

/** 界面文案取自 zh 文案文件，避免与实现重复硬编码。 */
const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");

/** Kernel-provided unset warning for the eval purpose (zh). */
const EVAL_UNSET_WARNING = "还没有设置评测评委：评测不能使用评委。";

/** DataTable 行菜单的触发按钮名称（设计系统文案 table.rowActions，zh）。 */
const M = zh.models;
const P = M.purpose;

const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

/** The page's one save: the ActionRow's primary (the purposes have no save of their own). */
const saveAll = (page: import("@playwright/test").Page) =>
  page.locator('[data-part="action-row"]').getByRole("button", { name: P.save }).click();

/**
 * 模型、价格与用途映射（T18）：超级管理员在后台给 fake-1 定价、把评委用途 eval 的部署默认设为 fake-1；
 * 组织设置页显示部署默认，覆盖后再恢复默认。最后清掉价格与映射，不影响其他用例。
 */
/** model-fake's display name (zh, its plugin.json): each provider's table is named by it. */
const MODEL_FAKE = "模拟模型";

/**
 * The model service detail and the purpose defaults of the admin and org models pages.
 */
const ADMIN_MODELS = "/admin/capabilities/models/model-fake";
const ADMIN_PURPOSES = "/admin/capabilities/models?tab=purposes";
const ORG_PURPOSES = "/capabilities/models?tab=purposes";

/**
 * model-fake's chat models table on the 模型 tab: one table per model kind, named by the provider,
 * or `<provider> · <kind>` when the provider has models of more than one kind.
 */
const chatTable = (page: import("@playwright/test").Page) =>
  page.getByRole("table", { name: new RegExp(`^${MODEL_FAKE}( · ${M.kind.chat})?$`) });

/**
 * The eval purpose's section (each purpose its own FormSection): a region named by the purpose's
 * label, the kernel's `KERNEL_PURPOSES` zh label.
 */
const evalRow = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: "评测评委", exact: true });

/** The admin model services: one provider list named by the tab's section title. */
const platformProviders = (page: Page) =>
  page.getByRole("list", { name: M.admin.setup.title, exact: true });

/** model-fake's "models and prices" action on its provider row (wide: a dense link). */
const modelDetailsLink = (page: Page) =>
  platformProviders(page).getByRole("link", {
    name: fill(zh.platformCapability.modelDetailsLabel, { name: MODEL_FAKE }),
    exact: true,
  });

/** On compact the row's actions fold into its row menu, which opens an action sheet. */
const compactModelDetailsLink = async (page: Page) => {
  await platformProviders(page)
    .getByRole("button", { name: `行操作：${MODEL_FAKE}`, exact: true })
    .click();
  return page.getByRole("link", { name: zh.platformCapability.modelDetails, exact: true });
};

test("admin model pricing and eval defaults carry into organization settings", async ({ page }) => {
  await signIn(page);

  // Edit fake-1 from the model service detail after following its list link.
  await page.goto("/admin/capabilities/models");
  await hydrated(page);
  await modelDetailsLink(page).click();
  await expect(page).toHaveURL(new RegExp(`${ADMIN_MODELS}$`));
  await expect(page.locator('[data-template="DetailPage"]')).toBeVisible();
  const row = chatTable(page).getByRole("row").filter({ hasText: "fake-1" });
  await row.getByRole("button", { name: RECORD_ROW_MENU }).click();
  await page.getByRole("menuitem", { name: M.admin.menu.editPrice }).click();
  await page.getByRole("textbox", { name: M.admin.price.input }).fill("2");
  await page.getByRole("textbox", { name: M.admin.price.output }).fill("8");
  await page
    .getByRole("button", { name: fill(M.admin.price.saveLabel, { model: "fake-1" }) })
    .click();
  await expect(page.getByText(fill(M.admin.price.saved, { model: "fake-1" }))).toBeVisible();
  await expect(row.getByRole("cell", { name: "8", exact: true })).toBeVisible();

  // 2. 用途默认 tab: eval unmapped -> set the deployment default to fake-1, the notice goes
  await page.goto(ADMIN_PURPOSES);
  await hydrated(page);
  await expect(page.getByText(EVAL_UNSET_WARNING)).toBeVisible();
  const evalCard = evalRow(page);
  await selectOption(evalCard.getByRole("combobox", { name: P.model }), "model-fake/fake-1");
  await saveAll(page);
  await expect(page.getByText(fill(P.savedAll, { n: 1 }))).toBeVisible();
  await expect(page.getByText(EVAL_UNSET_WARNING)).toHaveCount(0);

  // After a reload the mapping and the price are still there (stored in PG)
  await page.reload();
  await expect(evalCard.getByRole("combobox", { name: P.model })).toHaveAttribute(
    "value",
    "model-fake/fake-1",
  );
  await page.goto(ADMIN_MODELS);
  await expect(
    chatTable(page)
      .getByRole("row")
      .filter({ hasText: "fake-1" })
      .getByRole("cell", { name: "8", exact: true }),
  ).toBeVisible();

  // 3. Org settings -> models, 用途默认 tab (the eval wizard's 「去设置」 links here): it shows the
  // deployment default; override, then restore the default
  await page.goto(ORG_PURPOSES);
  await hydrated(page);
  const orgCard = evalRow(page);
  const defText = fill(P.useDefault, { target: `${MODEL_FAKE} / fake-1` });
  await expect(orgCard.getByRole("combobox", { name: P.model })).toContainText(defText);
  await expect(orgCard.getByText(P.overridden)).toHaveCount(0);
  await selectOption(orgCard.getByRole("combobox", { name: P.model }), "model-fake/fake-1");
  await saveAll(page);
  await expect(orgCard.getByText(P.overridden)).toBeVisible();
  // Restoring the default: choose 「使用部署默认」 and save
  await selectOption(orgCard.getByRole("combobox", { name: P.model }), "");
  await saveAll(page);
  await expect(orgCard.getByText(P.overridden)).toHaveCount(0);
  await expect(orgCard.getByRole("combobox", { name: P.model })).toHaveAttribute("value", "");

  // 4. Clean up: clear the eval deployment default (用途默认) and fake-1's price (模型)
  await page.goto(ADMIN_PURPOSES);
  await hydrated(page);
  await selectOption(evalRow(page).getByRole("combobox", { name: P.model }), "");
  await saveAll(page);
  await expect(page.getByText(EVAL_UNSET_WARNING)).toBeVisible();
  await page.goto(ADMIN_MODELS);
  await hydrated(page);
  const priced = chatTable(page).getByRole("row").filter({ hasText: "fake-1" });
  await priced.getByRole("button", { name: RECORD_ROW_MENU }).click();
  await page.getByRole("menuitem", { name: M.admin.menu.clearPrice }).click();
  await expect(priced.getByRole("cell", { name: "8", exact: true })).toHaveCount(0);
});

test("the compact model list opens the provider detail and missing providers show the 404 page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto("/admin/capabilities/models");
  await hydrated(page);

  const list = platformProviders(page);
  await expect(list).toBeVisible();
  const provider = await compactModelDetailsLink(page);
  await expect(provider).toBeVisible();
  await provider.click();
  await expect(page).toHaveURL(new RegExp(`${ADMIN_MODELS}$`));
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: MODEL_FAKE })).toBeVisible();
  await expect(chatTable(page)).toBeVisible();

  await page.goto("/admin/capabilities/models/unknown-model-service");
  await expect(page.locator('[data-template="StatusPage"][data-kind="404"]')).toBeVisible();
});

test("the compact organization model list opens a separate detail with model controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto("/capabilities/models");
  await hydrated(page);

  const list = page.getByRole("list", { name: M.org.providers.title });
  await list.getByRole("link", { name: MODEL_FAKE, exact: true }).click();
  await expect(page).toHaveURL(/\/capabilities\/models\/model-fake$/);
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: MODEL_FAKE })).toBeVisible();
  await expect(
    page.getByRole("switch", {
      name: M.org.providers.enableLabel.replace("{plugin}", MODEL_FAKE),
    }),
  ).toHaveCount(0);
  await expect(chatTable(page)).toBeVisible();
  await expect(
    page.getByRole("columnheader", { name: M.admin.columns.input, exact: true }),
  ).toHaveCount(0);
});

test("moved capability URLs preserve their query and browser fragment", async ({ page }) => {
  await signIn(page);
  const redirects = [
    ["/admin/plugins/market", "/admin/marketplace", "sourceId=official&q=capybara"],
    ["/admin/plugins/sources", "/admin/marketplace/sources", "q=official"],
    ["/admin/models", "/admin/capabilities/models", "tab=purposes"],
    ["/admin/models/model-fake", ADMIN_MODELS, "q=fake-1"],
    ["/settings/models", "/capabilities/models", "tab=purposes"],
    ["/settings/models/model-fake", "/capabilities/models/model-fake", "q=fake-1"],
    ["/admin/settings", "/admin/capabilities/login-methods", "tab=login&q=slack"],
  ];
  for (const [source, destination, query] of redirects) {
    await page.goto(`${source}?${query}#legacy-anchor`);
    const url = new URL(page.url());
    expect(url.pathname).toBe(destination);
    expect(url.searchParams.toString()).toBe(new URLSearchParams(query).toString());
    expect(url.hash).toBe("#legacy-anchor");
  }
  await page.goto("/admin/settings#login-methods");
  await expect(page.locator("#login-methods").getByRole("link")).toHaveAttribute(
    "href",
    "/admin/capabilities/login-methods",
  );
});
