import { expect, type Page, test } from "@playwright/test";
import {
  composer,
  designZh,
  expectToolStatus,
  newAgent,
  openAgentSection,
  replies,
  startChat,
  zh,
} from "./support/chat";
import { openExtensionTab } from "./support/nav";
import { selectOption } from "./support/select";
import { signIn } from "./support/sign-in";

/**
 * Web tools (spec docs/superpowers/specs/2026-11-04-web-tools-design.md §3.3, §6): the org
 * enables two web providers (`fake-web`, `fake-web-2` of @capybara-hq/testing, loaded by
 * global-setup), picks the default provider of each point, an agent selects `WebFetch` in its
 * Tools section (enabled by default), and a call asks for approval with the URL and the three
 * scopes.
 */

const tools = zh.orgCapability.webTools;

/**
 * Sets the org token of a fake web provider and switches it on, on its extension page in the Plugins
 * surface: the provider covers two points and leaves its fields unhinted, so they sit in the 配置
 * section; saving the token there gives the org its own copy, then the extension's switch turns it
 * on. (english-comments-ok: zh UI label)
 */
async function enableWebProvider(page: Page, plugin: string) {
  await openExtensionTab(page, plugin);
  const config = page.getByRole("region", {
    name: zh.extensionCapability.title.config,
    exact: true,
  });
  await config.getByLabel(/^token/).fill(`${plugin}-token`);
  await config.getByRole("button", { name: zh.extensions.overrides.saveLabel }).click();
  await expect(config.getByText(zh.extensions.overrides.ownConfig)).toBeVisible();
  const enable = page.getByRole("switch", {
    name: zh.plugins.extensionTab.status.switchLabel.replace("{name}", plugin),
    exact: true,
  });
  await expect(enable).toBeEnabled();
  await enable.click();
  await expect(enable).toHaveAttribute("aria-checked", "true");
}

test("web tools: two providers → default provider per point → WebFetch in the agent's Tools → approval card with the URL and three scopes", async ({
  page,
}) => {
  await signIn(page);

  // 1. Configure and enable both fake web providers before choosing their point defaults.
  await enableWebProvider(page, "fake-web");
  await enableWebProvider(page, "fake-web-2");
  await page.goto("/capabilities/web-tools");
  await expect(page.locator('[data-template="SettingsPage"]')).toBeVisible();

  // 2. Choose independent defaults on the Search and Fetch tabs.
  const search = page.getByRole("tab", { name: tools.search, exact: true });
  const fetch = page.getByRole("tab", { name: tools.fetch, exact: true });
  const defaults = page.getByRole("region", { name: tools.defaultTitle, exact: true });
  const preference = defaults.getByRole("combobox", { name: tools.defaultLabel, exact: true });
  await expect(search).toHaveAttribute("aria-selected", "true");
  await expect(preference).toHaveAttribute("value", "");
  await expect(defaults.getByText(tools.noEffective)).toBeVisible();
  await selectOption(preference, "fake-web-2");
  await expect(preference).toHaveAttribute("value", "fake-web-2");
  await expect(defaults.getByText(tools.orgDefault.replace("{name}", "fake-web-2"))).toBeVisible();

  await fetch.click();
  await expect(fetch).toHaveAttribute("aria-selected", "true");
  await expect(preference).toHaveAttribute("value", "");
  await expect(defaults.getByText(tools.noEffective)).toBeVisible();
  await selectOption(preference, "fake-web");
  await expect(preference).toHaveAttribute("value", "fake-web");
  await expect(defaults.getByText(tools.orgDefault.replace("{name}", "fake-web"))).toBeVisible();

  // Reload on Fetch, then revisit Search to check both stored choices.
  await expect(page).toHaveURL(/\/capabilities\/web-tools\?tab=fetch$/);
  await page.reload();
  await expect(fetch).toHaveAttribute("aria-selected", "true");
  await expect(preference).toHaveAttribute("value", "fake-web");
  await expect(defaults.getByText(tools.noEffective)).toHaveCount(0);
  await search.click();
  await expect(search).toHaveAttribute("aria-selected", "true");
  await expect(preference).toHaveAttribute("value", "fake-web-2");

  // 3. The agent's Tools section lists both web tools, on by default (tools default-on)
  await newAgent(page, "Web agent");
  await openAgentSection(page, "tools");
  const webSearch = page.getByRole("checkbox", {
    name: zh.agents.form.builtin.WebSearch,
    exact: true,
  });
  const webFetch = page.getByRole("checkbox", {
    name: zh.agents.form.builtin.WebFetch,
    exact: true,
  });
  await expect(webSearch).toBeChecked();
  await expect(webFetch).toBeChecked();

  // 4. A WebFetch call asks first: the card shows the URL (a key argument) and one approve
  //    button per scope (once, this conversation, always)
  await startChat(page, "Web agent");
  const input = composer(page);
  const url = "https://example.com/docs/page";
  await input.fill(`tool:WebFetch:${JSON.stringify({ url, prompt: "What does it say?" })}`);
  await input.press("Enter");
  const approval = page.locator('[data-role="approval"]');
  await expect(approval).toHaveCount(1);
  await expect(approval.locator('[data-part="tool-key"]')).toHaveText("WebFetch");
  await expect(approval.getByText(url).first()).toBeVisible();
  for (const key of ["hitl.approve", "hitl.approveSession", "hitl.approveAlways"]) {
    await expect(approval.getByRole("button", { name: designZh(key), exact: true })).toBeVisible();
  }
  await expectToolStatus(page, "WebFetch", "pending");

  // 5. Approve once: the tool runs on the default provider (fake-web) and the run continues
  await approval.getByRole("button", { name: designZh("hitl.approve"), exact: true }).click();
  await expectToolStatus(page, "WebFetch", "done");
  await expect(replies(page).last()).toHaveText(/Tool result:/);
});
