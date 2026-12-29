import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { createAgent, designZh, OBJECT_ROW_MENU } from "./support/chat";
import { hydrated } from "./support/nav";
import { signIn } from "./support/sign-in";

/** UI copy comes from the zh messages file, so it is not hard-coded twice. */
const zh = JSON.parse(
  readFileSync(new URL("../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../messages/zh.json");

const CSRF = { "X-Capybara-Csrf": "1" };
const D = zh.catalog;
const P = zh.plugins;
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

/** The entries list's object row of an entry (its name, source and version are on the row). */
const entryRow = (page: Page, text: string) =>
  page.getByRole("list", { name: D.admin.entries.title }).getByRole("listitem").filter({
    hasText: text,
  });

/** Imports one marketplace entry: its row action "引入 v1.0.0", then the review opens staged. */
async function importEntry(page: Page, pkg: string): Promise<void> {
  await page.goto("/admin/marketplace");
  const row = entryRow(page, pkg);
  await expect(row).toBeVisible();
  await row
    .getByRole("button", { name: fill(D.admin.entries.importVersion, { version: "v1.0.0" }) })
    .click();
  await expect(page).toHaveURL(/\/admin\/plugins\/import\?staging=/, { timeout: 60_000 });
  await expect(page.locator('[data-template="WizardPage"]')).toBeVisible();
}

/** A card of the org's Plugins list (an ObjectCard; its name links to the plugin's detail). */
const pluginRow = (page: Page, name: string) =>
  page.getByRole("list", { name: P.title, exact: true }).getByRole("listitem").filter({
    hasText: name,
  });

/** The plugin's own switch on its detail's Overview (the bundle's install and uninstall). */
const bundleSwitch = (page: Page, name: string) =>
  page.getByRole("switch", { name: fill(P.bundle.switchLabel, { name }), exact: true });

const connectorCard = (page: Page) =>
  page.locator('[data-part="object-card"]').filter({
    has: page.getByRole("link", { name: "GitHub", exact: true }),
  });

test("catalog: refresh the official marketplace -> import a dependency plugin with its extension and a plugin that depends on it, each in one review -> the org 插件 page turns it on through its review page, installing the dependency too -> turning it off previews the kept components", async ({
  page,
  browser,
}) => {
  await signIn(page);

  // 1. Marketplaces: the official URL is read-only; refresh fetches the fake marketplace.json
  await page.goto("/admin/marketplace/sources");
  await expect(page.locator('[data-template="ListPage"]')).toBeVisible();
  await page.getByRole("button", { name: D.admin.marketplaces.refresh }).first().click();
  await expect(page.getByText(/3 个条目/)).toBeVisible({ timeout: 30_000 });

  // 2. Entries: the git entry on github.com is listed but outside marketplaces.allowedHosts
  await page.goto("/admin/marketplace");
  const gitRow = entryRow(page, "crm-next");
  await expect(
    gitRow.getByText(fill(D.admin.entries.reason.host_not_allowed, { host: "github.com" })),
  ).toBeVisible();

  // The official marketplace fixture is a private mirror with unsigned packages.
  const setPublisherPolicy = async (officialPublisherProof: "pin-only" | "require") => {
    const response = await page.request.put("/api/v1/admin/settings", {
      headers: CSRF,
      data: { officialPublisherProof },
    });
    await expect(response).toBeOK();
  };
  await setPublisherPolicy("pin-only");
  try {
    // 3. Import crm-core: its extension is reviewed and installed on the deployment
    await importEntry(page, "@test/plugin-crm-core");
    const ext = page.getByRole("region", { name: D.components.extension });
    // The header's version chip says what is installed
    await expect(
      page.getByText(fill(D.admin.review.action.install, { version: "v1.0.0" })),
    ).toBeVisible();
    await expect(ext).toBeVisible();
    // The scope sits under the review; confirming installs the extension; it defaults to the org's own choice (the optional scope)
    await expect(page.getByText(D.admin.review.deployOn)).toBeVisible();
    await expect(page.getByRole("radio", { name: new RegExp(D.scope.optional) })).toBeChecked();
    // one acknowledgement naming every realm, in the action row (#1512)
    const fullAccess = page.getByRole("checkbox", {
      name: /^(我已查看|我授予：)/,
    });
    const confirm = page.getByRole("button", { name: D.admin.review.confirm });
    await expect(fullAccess).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await fullAccess.check();
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page).toHaveURL(/\/admin\/plugins\/[0-9a-f-]{36}$/, { timeout: 60_000 });

    // 4. Import crm: one review of its skill, template and dependency (resolved to crm-core 1.0.0)
    await importEntry(page, "@acme/plugin-crm");
    await expect(
      page.getByRole("region", { name: D.components.dependencies }).getByText(
        fill(D.components.dependencyResolved, {
          name: "crm-core",
          range: "^1.0.0",
          version: "v1.0.0",
        }),
      ),
    ).toBeVisible();
    // The template row shows the connector's display name and the endpoint host
    await expect(
      page
        .getByRole("region", { name: D.components.templates })
        .getByText("GitHub", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: D.components.skills })
        .getByText("crm-notes", { exact: true }),
    ).toBeVisible();
    // No extension: nothing to install on the deployment
    await expect(page.getByText(D.admin.review.noExtension)).toBeVisible();
    await page.getByRole("button", { name: D.admin.review.confirm }).click();
    await expect(page).toHaveURL(/\/admin\/plugins\/[0-9a-f-]{36}$/);
  } finally {
    await setPublisherPolicy("require");
  }
  await expect(page.locator('[data-template="DetailPage"]')).toBeVisible();
  // The icon is the 40 px mark beside the title (an <img> of the kernel route); the components are
  // listed
  await expect(
    page.locator('[data-part="page-header-avatar"] [data-part="object-mark"] img'),
  ).toHaveAttribute("src", /\/icon(\?|$)/);
  await expect(page.getByRole("region", { name: D.components.dependencies })).toContainText(
    "crm-core",
  );

  // 5. Enable the crm-core plugin in this org first (it is "pre-existing" at uninstall and kept;
  //    its switch installs it, the extension's own switch only starts an installed one); wait
  //    until the extension is loaded on the deployment
  const me = await page.request.get("/api/v1/me");
  const orgId = ((await me.json()) as { currentOrgId: string }).currentOrgId;
  const catalog = await page.request.get(`/api/v1/orgs/${orgId}/catalog`);
  const coreItem = ((await catalog.json()) as { items: { id: string; name: string }[] }).items.find(
    (i) => i.name === "crm-core",
  );
  expect(coreItem, "crm-core in the org catalog").toBeDefined();
  await expect
    .poll(
      async () => {
        const r = await page.request.put(`/api/v1/orgs/${orgId}/catalog/${coreItem?.id}/switch`, {
          headers: CSRF,
          data: { enabled: true },
        });
        return r.status();
      },
      { timeout: 60_000 },
    )
    .toBe(200);

  // 6. The org's Plugins cards: crm is off and brings a connector template; its detail's
  //    Overview switch goes to its review page
  await page.goto("/plugins");
  const appRow = pluginRow(page, "CRM 套件");
  await expect(appRow.getByText(P.state.off, { exact: true })).toBeVisible({ timeout: 60_000 });
  await appRow.getByText("CRM 套件", { exact: true }).click();
  await expect(page).toHaveURL(/\/plugins\/[0-9a-f-]{36}$/);
  await bundleSwitch(page, "CRM 套件").click();
  await expect(page).toHaveURL(/\/plugins\/[0-9a-f-]{36}\/enable$/);
  // One review page, nothing to fill in: the template it creates, crm-core installed with it
  await expect(
    page.getByRole("list", { name: D.components.templates }).getByText("GitHub", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByText(D.components.dependenciesWith)).toBeVisible();
  await page.getByRole("button", { name: D.org.install.submit }).click();

  // 7. The plugin's page: its install lists crm-core as a dependency that was there before (turning
  //    an extension on in the org is its plugin's switch, scope phase 1); turning crm off previews
  //    that the dependency stays, then removes crm
  await expect(page).toHaveURL(/\/plugins\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  const card = page.getByRole("region", { name: "crm v1.0.0", exact: true });
  // the components are list rows (name, kind code, created / existing as meta)
  const coreRow = card.getByRole("listitem").filter({ hasText: "crm-core" });
  await expect(coreRow).toContainText(D.plugins.componentKind.plugin);
  await expect(coreRow).toContainText(D.plugins.existing);
  const pluginUrl = page.url();

  // The plugin creates a pending connector. A real member can see it but cannot configure it.
  const invite = await page.request.post(`/api/v1/orgs/${orgId}/invitations`, {
    headers: CSRF,
    data: { role: "member" },
  });
  expect(invite.ok()).toBe(true);
  const { token } = (await invite.json()) as { token: string };
  const member = await browser.newContext({ baseURL: new URL(pluginUrl).origin, locale: "zh-CN" });
  try {
    const joined = await member.request.post(`/api/v1/invitations/${token}/accept`, {
      headers: CSRF,
      data: {
        login: `catalog-${randomUUID().slice(0, 12)}`,
        password: "catalog-member-password-123",
        displayName: "Catalog member",
      },
    });
    expect(joined.ok()).toBe(true);
    expect((await joined.json()).role).toBe("member");
    const memberPage = await member.newPage();
    await createAgent(memberPage, orgId, "Catalog member agent");
    await memberPage.goto("/connectors");
    const pending = connectorCard(memberPage);
    await expect(pending.getByText(zh.connectors.setup.needsAdmin)).toBeVisible();
    await expect(pending.getByRole("link", { name: zh.connectors.setup.configure })).toHaveCount(0);
  } finally {
    await member.close();
  }

  await page.goto("/connectors");
  const pending = connectorCard(page);
  await expect(pending.getByText(zh.connectors.setup.needsConfig)).toBeVisible();
  await pending.getByRole("link", { name: zh.connectors.setup.configure }).click();
  await expect(page).toHaveURL(/\/connectors\/[^/?]+\?tab=credentials$/);
  await hydrated(page);
  await page.getByLabel(zh.connectors.form.tokenLabel).fill("e2e-fake-connector-token");
  await page.getByRole("button", { name: zh.connectors.credential.save }).click();
  await expect(page.getByText(zh.connectors.credential.saved, { exact: true })).toBeVisible();
  await page.goto("/connectors");
  await expect(
    connectorCard(page).getByText(zh.connectors.status.active, { exact: true }),
  ).toBeVisible();
  await expect
    .poll(async () => {
      const result = await page.request.get(`/api/v1/orgs/${orgId}/connectors`);
      if (!result.ok()) return undefined;
      const { connectors } = (await result.json()) as {
        connectors: { name: string; setup: string }[];
      };
      return connectors.find((connector) => connector.name === "GitHub")?.setup;
    })
    .toBe("ready");
  await page.goto(pluginUrl);

  // Turning the plugin off is its Overview switch, confirmed with "Disable plugin"
  await bundleSwitch(page, "CRM 套件").click();
  const dialog = page.getByRole("dialog");
  // the impact preview keeps crm-core, with the reason as the row's note
  const keptRow = dialog.getByRole("listitem").filter({ hasText: "crm-core" });
  await expect(keptRow).toContainText(D.plugins.componentKind.plugin);
  await expect(keptRow).toContainText(D.plugins.report.reason.pre_existing);
  await dialog.getByRole("button", { name: P.switchOff.confirm }).click();
  await expect(bundleSwitch(page, "CRM 套件")).toHaveAttribute("aria-checked", "false", {
    timeout: 60_000,
  });
});

/** Installs `notes <version>` from the git marketplace's entries and confirms the review. */
async function importNotes(page: Page, version: string, { latest }: { latest: boolean }) {
  await page.goto("/admin/marketplace");
  await page.getByRole("radio", { name: "Team git" }).click();
  const label = fill(D.admin.entries.importVersion, { version: `v${version}` });
  // One row per plugin, its latest version (the entry shows the display name 笔记, not only its id)
  const row = page.getByRole("listitem").filter({ hasText: "笔记" });
  // A git entry pinned to a commit of the notes repository
  await expect(
    row.getByText(new RegExp(fill(D.admin.entries.gitPinned, { commit: "[0-9a-f]{7}" }))),
  ).toBeVisible();
  if (latest) {
    // 安装 v<x>
    await row.getByRole("button", { name: label, exact: true }).click();
  } else {
    // an older version is under the row's 其他版本 submenu
    await row.getByRole("button", { name: OBJECT_ROW_MENU }).click();
    // by keyboard: a pointer moving from the sub trigger to the item can close the submenu first
    await page.getByRole("menuitem", { name: D.admin.entries.otherVersions }).press("ArrowRight");
    const item = page.getByRole("menuitem", { name: label, exact: true });
    await item.focus();
    await item.press("Enter");
  }
  await expect(page).toHaveURL(/\/admin\/plugins\/import\?staging=/, { timeout: 60_000 });
  // The review names where it was read from (the marketplace repository at its commit)
  await expect(page.getByText(/127\.0\.0\.1/).first()).toBeVisible();
  await page.getByRole("button", { name: D.admin.review.confirm }).click();
  await expect(page).toHaveURL(/\/admin\/plugins\/[0-9a-f-]{36}$/, { timeout: 60_000 });
}

test("git marketplace: add a repository in the admin console -> refresh -> install notes 1.0.0 -> turn it on in the org -> update to 1.1.0 on one review page (the marked rows, the impact, one confirm)", async ({
  page,
}) => {
  const gitUrl = process.env.CAPYBARA_E2E_GIT_MARKETPLACE_URL as string;
  const m = D.admin.marketplaces;
  await signIn(page);

  // 1. Add the git repository as a marketplace, then refresh it (two entries)
  await page.goto("/admin/marketplace/sources");
  // The header action opens the dialog; its primary button adds and closes it
  await page.getByRole("button", { name: m.add }).click();
  const add = page.getByRole("dialog", { name: m.add });
  await add.getByRole("radio", { name: m.formGit }).check();
  await add.getByRole("textbox", { name: m.name }).fill("Team git");
  await add.getByRole("textbox", { name: m.url }).fill(gitUrl);
  await add.getByRole("button", { name: m.addConfirm }).click();
  await expect(page.getByText(fill(m.added, { name: "Team git" }))).toBeVisible();
  await expect(page.getByText(fill(m.gitInfo, { ref: m.defaultBranch }))).toBeVisible();
  await page.getByRole("button", { name: m.refresh }).last().click();
  await expect(page.getByText(/2 个条目/)).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByText(new RegExp(fill(m.lastCommit, { commit: "[0-9a-f]{7}" }))),
  ).toBeVisible();

  // 2. Install notes 1.0.0 and turn it on in the org (a skills-only plugin: no input)
  await importNotes(page, "1.0.0", { latest: false });
  await page.goto("/plugins");
  // The plugin's display name (plugin.json displayName) names the card, the switch and the toasts;
  // the card opens the detail, whose Overview switch turns it on (no input: switched at once)
  const row = pluginRow(page, "笔记");
  await row.getByText("笔记", { exact: true }).click();
  await expect(page).toHaveURL(/\/plugins\/[0-9a-f-]{36}$/);
  const detail = page.url();
  await bundleSwitch(page, "笔记").click();
  await expect(bundleSwitch(page, "笔记")).toHaveAttribute("aria-checked", "true", {
    timeout: 60_000,
  });
  await expect(page.getByText("v1.0.0", { exact: true })).toBeVisible();
  // the package's contents are on its components tab
  await page.goto(`${detail}?tab=components`);
  const orgSkills = page.getByRole("region", { name: D.components.skills });
  await expect(orgSkills.getByText("notes", { exact: true })).toBeVisible();

  // 3. Update to 1.1.0 from the marketplace on one review page: the package's rows carry each
  // component's change, the update's impact under them, one confirm (maintainer decision
  // 2026-11-13; ruling F2: one version for the deployment, the org upgrade is gone; plugin
  // contents spec)
  await page.goto("/admin/marketplace");
  await page.getByRole("radio", { name: "Team git" }).click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "笔记" })
    .getByRole("button", { name: fill(D.admin.entries.update, { version: "v1.1.0" }), exact: true })
    .click();
  await expect(page).toHaveURL(/\/admin\/plugins\/import\?staging=/, { timeout: 60_000 });
  await expect(
    page.getByRole("heading", { name: fill(D.update.pageTitle, { name: "笔记" }) }),
  ).toBeVisible();
  // the contents and dependencies sit in the collapsed details
  await page.getByRole("button", { name: D.update.details }).click();
  const skills = page.getByRole("region", { name: D.components.skills });
  await expect(
    skills
      .getByRole("listitem")
      .filter({ has: page.getByText("notes-extra", { exact: true }) })
      .getByText(D.update.change.added),
  ).toBeVisible();
  await expect(
    skills
      .getByRole("listitem")
      .filter({ has: page.getByText("notes", { exact: true }) })
      .getByText(D.update.change.upgrade),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: D.update.after })).toBeVisible();
  await page.getByRole("button", { name: fill(D.update.confirmTo, { version: "v1.1.0" }) }).click();
  await expect(
    page.getByText(fill(D.update.done, { name: "笔记", version: "v1.1.0" })),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/admin\/plugins\/[0-9a-f-]{36}$/, { timeout: 60_000 });
  // The org's enabled plugin follows the platform version.
  await page.goto(detail);
  await expect(page.getByText("v1.1.0", { exact: true })).toBeVisible();
  const status = page.getByRole("region", { name: P.bundle.title, exact: true });
  await expect(status.getByText(designZh("switch.on"), { exact: true })).toBeVisible();
  await expect(status.getByText(P.status.enabled, { exact: true })).toHaveCount(0);
  await expect(bundleSwitch(page, "笔记")).toHaveAttribute("aria-checked", "true");
  await page.goto(`${detail}?tab=components`);
  await expect(orgSkills.getByText("notes-extra", { exact: true })).toBeVisible();
  await page.goto(detail);

  // Turn the unused skills-only plugin off with its Overview switch ("Disable plugin").
  await bundleSwitch(page, "笔记").click();
  await page.getByRole("dialog").getByRole("button", { name: P.switchOff.confirm }).click();
  await expect(status.getByText(P.state.off, { exact: true })).toBeVisible();
  await expect(bundleSwitch(page, "笔记")).toHaveAttribute("aria-checked", "false");
});
