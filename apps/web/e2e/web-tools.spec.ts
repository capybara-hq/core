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
 * Tools section (not checked by default), and a call asks for approval with the URL and the three
 * scopes.
 */

const pd = zh.extensions.pointDefaults;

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

  // 1. Enable both fake web providers (each configured with a token), then the default
  //    providers on the Plugins list
  await enableWebProvider(page, "fake-web");
  await enableWebProvider(page, "fake-web-2");
  await page.goto("/plugins");
  await expect(page.locator('[data-template="ListPage"]')).toBeVisible();

  // 2. Default providers: two candidates per point and none stored → "not selected"; pick one
  const defaults = page.getByRole("region", { name: pd.title, exact: true });
  const search = defaults.getByRole("combobox", { name: pd.points.webSearch, exact: true });
  const fetch = defaults.getByRole("combobox", { name: pd.points.webFetch, exact: true });
  await expect(search).toHaveAttribute("value", "");
  await expect(fetch).toHaveAttribute("value", "");
  await expect(
    defaults.getByText(pd.noneHint.replace("{point}", pd.points.webFetch)),
  ).toBeVisible();
  await selectOption(search, "fake-web-2");
  await expect(
    page.getByText(
      pd.saved.replace("{point}", pd.points.webSearch).replace("{extension}", "fake-web-2"),
    ),
  ).toBeVisible();
  await selectOption(fetch, "fake-web");
  await expect(
    page.getByText(
      pd.saved.replace("{point}", pd.points.webFetch).replace("{extension}", "fake-web"),
    ),
  ).toBeVisible();
  // Stored: a reload reads them back
  await page.reload();
  await expect(search).toHaveAttribute("value", "fake-web-2");
  await expect(fetch).toHaveAttribute("value", "fake-web");
  await expect(defaults.getByText(pd.noneHint.replace("{point}", pd.points.webFetch))).toHaveCount(
    0,
  );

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
