import { readdirSync, readFileSync } from "node:fs";
import { expect, type Locator, type Page } from "@playwright/test";
import { NEW_CHAT_URL } from "./nav";
import { selectOption } from "./select";

/** 界面文案取自 zh 文案文件，避免与实现重复硬编码。 */
export const zh = JSON.parse(
  readFileSync(new URL("../../messages/zh.json", import.meta.url), "utf8"),
) as typeof import("../../messages/zh.json");

/** A design message (`packages/design/src/i18n/zh-*.ts`, zh), read from the source by key. */
export function designZh(key: string): string {
  const dir = new URL("../../../../packages/design/src/i18n/", import.meta.url);
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("zh-") && f.endsWith(".ts"))
    .sort()
    .map((f) => readFileSync(new URL(f, dir), "utf8"));
  const src = [
    readFileSync(new URL("../../../../packages/design/src/i18n.ts", import.meta.url), "utf8"),
    ...files,
  ].join("\n");
  const m = new RegExp(`"${key.replace(/\./g, "\\.")}":\\s*"([^"]*)"`).exec(src);
  if (!m?.[1]) throw new Error(`design message ${key} not found`);
  return m[1];
}

/** Row menu trigger of a DataTable (record lists: members, orgs, models; design `table.rowActions`). */
export const RECORD_ROW_MENU = "行操作";
/** Row menu trigger of an ObjectRow (object lists: agents, skills, ...; design `shell.moreActions`). */
export const OBJECT_ROW_MENU = "更多操作";

/**
 * The composer's text box: a contenteditable editor (composer inline tokens spec §2), role
 * `combobox` while the page hosts a menu and `textbox` otherwise. Its draft is its text
 * (`toHaveText`; an empty draft has none), its placeholder is `aria-placeholder`.
 */
export const composer = (page: Page): Locator =>
  page
    .getByRole("combobox", { name: zh.chat.inputLabel, exact: true })
    .or(page.getByRole("textbox", { name: zh.chat.inputLabel, exact: true }));

/** User bubbles and assistant prose of the thread, in order. */
export const users = (page: Page): Locator =>
  page.locator('[data-entry="user"] [data-part="bubble"]');
export const replies = (page: Page): Locator =>
  page.locator('[data-entry="prose"] [data-part="prose"]');
/**
 * The process block that holds the latest call of `key` (a run's thinking, narration and tool
 * calls are one block; its `data-tool-keys` lists the block's calls, open or closed).
 */
export const toolGroup = (page: Page | Locator, key: string): Locator =>
  page.locator(`[data-entry="process"][data-tool-keys~="${key}"]`).last();

/**
 * Waits for the latest call of `key` to reach `status`. Read from its block's `data-tool-calls`
 * (`<key>:<status>` per call, in log order), so it holds while the block is closed.
 */
export async function expectToolStatus(page: Page | Locator, key: string, status: string) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await expect(toolGroup(page, key)).toHaveAttribute(
    "data-tool-calls",
    new RegExp(`(?:^| )${k}:${status}(?!.*(?:^| )${k}:)`),
  );
}

/**
 * The rail step that holds the latest call of `key` (its tool line, input and output), once the
 * run settled: a finished block is closed, so its head is opened first.
 */
export async function toolStep(page: Page | Locator, key: string): Promise<Locator> {
  const block = toolGroup(page, key);
  await expect(block).toHaveAttribute("data-state", /^(finished|stopped|failed)$/);
  const closed = block.locator('[data-part="process-head"] button[aria-expanded="false"]');
  if ((await closed.count()) > 0) await closed.click();
  return block.locator(`[data-tool-step-keys~="${key}"]`).last();
}

/**
 * Waits until no process block runs or waits, then opens every closed one. A decided approval,
 * question or connect is a rail step of its block, and a finished block is closed (process blocks
 * spec §4): call this after the reply that ends the run, before asserting on decided cards.
 */
export async function openProcessBlocks(page: Page): Promise<void> {
  await expect(
    page.locator(
      '[data-entry="process"][data-state="running"], [data-entry="process"][data-state="waiting"]',
    ),
  ).toHaveCount(0);
  const heads = page.locator(
    '[data-entry="process"] [data-part="process-head"] button[aria-expanded]',
  );
  const n = await heads.count();
  for (let i = 0; i < n; i++) {
    const head = heads.nth(i);
    if ((await head.getAttribute("aria-expanded")) === "false") {
      await head.click();
      await expect(head).toHaveAttribute("aria-expanded", "true");
    }
  }
}

/**
 * Opens a new conversation with the agent from the Agents list (its card's primary 开始会话, a
 * link): the page is `/?agent=<id>` and nothing is created before the first send.
 */
export async function startChat(page: Page, agentName: string, agentId?: string): Promise<void> {
  if (!/\/agents$/.test(page.url())) await page.goto("/agents");
  const links = page
    .getByRole("listitem")
    .filter({ hasText: agentName })
    .getByRole("link", { name: zh.agents.chat, exact: true });
  // Display names are not unique across the specs sharing this organization.
  const start = agentId ? links.and(page.locator(`a[href="/?agent=${agentId}"]`)) : links;
  await start.click();
  await expect(page).toHaveURL(NEW_CHAT_URL);
  await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
  // the agent is picked: the composer's placeholder names it
  await expect(composer(page)).toHaveAttribute(
    "aria-placeholder",
    zh.chat.newPlaceholder.replace("{agent}", agentName),
  );
  await expect(composer(page)).toBeEditable();
}

/**
 * Creates an agent through the short create form (agent profile design §2.4: a preselected
 * avatar, the name, the model fake-1, visibility private) and waits for the landing on its
 * page's prompt section (`/agents/<id>?s=prompt`); returns the agent id. Tools, skills and model
 * parameters are set afterwards in their sections ({@link openAgentSection}).
 */
export async function newAgent(page: Page, name: string): Promise<string> {
  await page.goto("/agents/new");
  await expect(page.locator('[data-template="FormPage"]')).toBeVisible();
  await page.getByRole("textbox", { name: zh.agents.form.nameLabel, exact: true }).fill(name);
  await selectOption(
    page.getByRole("combobox", { name: zh.agents.form.modelLabel, exact: true }),
    "model-fake/fake-1",
  );
  await page.getByRole("button", { name: zh.agents.form.submit }).click();
  await expect(page).toHaveURL(/\/agents\/[^/?#]+\?s=prompt$/);
  await expect(page.locator('[data-template="SettingsPage"]')).toBeVisible();
  return decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
}

/** Opens a section of the agent page (`?s=<section>`) through its section nav. */
export async function openAgentSection(
  page: Page,
  section: keyof typeof zh.agents.page.sections,
): Promise<void> {
  await page
    .locator('[data-part="settings-nav"]')
    .getByRole("link", { name: zh.agents.page.sections[section], exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`[?&]s=${section}$`));
}

/**
 * In the agent page's 工具 section, checks that every tool of the connector or extension `name`
 * is on (tools default-on: an agent has every tool the org offers): its row reads 全部开启, and its
 * Sheet (配置) has 全选 ticked; 完成 closes it.
 */
export async function expectGroupAllOn(page: Page, name: string): Promise<void> {
  const f = zh.agents.form;
  const button = page.getByRole("button", {
    name: f.configureGroup.replace("{name}", name),
    exact: true,
  });
  await expect(page.getByRole("listitem").filter({ has: button })).toContainText(f.groupAllOn);
  await button.click();
  const sheet = page.getByRole("dialog", { name });
  const all = sheet.getByRole("checkbox", { name: designZh("toolPolicy.selectAll"), exact: true });
  await expect(all).toBeChecked();
  await sheet.getByRole("button", { name: f.sheetDone, exact: true }).click();
  await expect(sheet).toBeHidden();
}

/**
 * Saves the open section of the agent page (its ActionRow's 保存) and waits until the save went
 * through: the row goes once nothing is unsaved, failed or pending.
 */
export async function saveSection(page: Page): Promise<void> {
  const row = page.locator('[data-part="action-row"]');
  await row.getByRole("button", { name: zh.agents.form.submit, exact: true }).click();
  await expect(row).toHaveCount(0);
}

/**
 * Sends with ↵ and waits for the bubble (the first send also creates the conversation). While a
 * run is going the message is an interjection the run takes in at its next step (run input spec
 * 2026-11-07 D1); ⌘↵ / Ctrl+↵ sends the same way (D2).
 */
export async function send(page: Page, text: string, keys = "Enter"): Promise<void> {
  const input = composer(page);
  await input.fill(text);
  await input.press(keys);
  await expect(users(page).filter({ hasText: text }).first()).toBeVisible();
  await expect(page).toHaveURL(/\/chat\/[^/?#]+(#.*)?$/);
}

/** Sends while a run is going (an interjection; ↵ like any send) and waits for the bubble. */
export const interject = (page: Page, text: string): Promise<void> => send(page, text);

/**
 * Waits until the CSS animations on `target` and inside it have finished (an expand opens with a
 * height animation under `overflow: hidden`). A control inside an expanding block keeps its box
 * while it is clipped, so Playwright finds it stable and scrolls the clipping box to reach it;
 * when the animation ends the scroll resets and the click lands on whatever moved there.
 */
export async function animationsDone(target: Locator): Promise<void> {
  await target.evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)),
  );
}

/** 内核要求非安全方法带的 CSRF 头。 */
export const CSRF = { "X-Capybara-Csrf": "1" };

/** The current org id (selecting the org right after sign-in is asynchronous). */
export async function currentOrg(page: Page): Promise<string> {
  let orgId: string | null = null;
  await expect
    .poll(async () => {
      const me = await page.request.get("/api/v1/me");
      orgId = me.ok() ? ((await me.json()) as { currentOrgId: string | null }).currentOrgId : null;
      return orgId;
    })
    .not.toBeNull();
  return orgId as unknown as string;
}

/**
 * Creates a private fake-1 agent through the same-origin proxy; returns its id. It has every tool
 * the org offers (tools default-on) except `disabledTools` (kernel refs: `{kind:"builtin",name}`,
 * `{kind:"plugin",plugin,tools}`, `{kind:"connector",connectorId,tools}`).
 */
export async function createAgent(
  page: Page,
  orgId: string,
  name: string,
  disabledTools: unknown[] = [],
): Promise<string> {
  const res = await page.request.post(`/api/v1/orgs/${orgId}/agents`, {
    headers: CSRF,
    data: {
      definition: {
        name,
        instructions: "Help.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools,
      },
      visibility: "private",
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { agent: { id: string } }).agent.id;
}

/** Creates an empty conversation (API clients may; the web creates on first send) and opens it. */
export async function openConversation(
  page: Page,
  orgId: string,
  agentId: string,
): Promise<string> {
  const conv = await page.request.post(`/api/v1/orgs/${orgId}/conversations`, {
    headers: CSRF,
    data: { agentId },
  });
  expect(conv.status(), await conv.text()).toBe(201);
  const id = ((await conv.json()) as { conversation: { id: string } }).conversation.id;
  await page.goto(`/chat/${id}`);
  await expect(page.locator('[data-template="ConversationPage"]')).toBeVisible();
  return id;
}

/** Installs the fake MCP server as a connector through the API; returns its id. */
export async function createMcpConnector(
  page: Page,
  orgId: string,
  name: string,
  slug: string,
  auth: Record<string, unknown> = { type: "none" },
  credential?: Record<string, unknown>,
): Promise<string> {
  const url = process.env.CAPYBARA_E2E_MCP_URL as string;
  const res = await page.request.post(`/api/v1/orgs/${orgId}/connectors`, {
    headers: CSRF,
    data: {
      name,
      slug,
      connector: "mcp",
      endpoint: { url },
      auth,
      ...(credential !== undefined && { credential }),
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { connector: { id: string } }).connector.id;
}

/** The conversation's events (to check what the log recorded). */
export async function eventsOf(
  page: Page,
  orgId: string,
  conversationId: string,
): Promise<{ type: string; payload: Record<string, unknown>; runId: string | null }[]> {
  const res = await page.request.get(
    `/api/v1/orgs/${orgId}/conversations/${conversationId}/events?limit=500`,
  );
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { events: never[] }).events;
}

/** The conversation id of the current `/chat/<id>` URL. */
export const conversationIdOf = (page: Page): string =>
  new URL(page.url()).pathname.split("/").at(-1) ?? "";
