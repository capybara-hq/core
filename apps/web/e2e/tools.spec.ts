import { expect, type Page, test } from "@playwright/test";
import {
  composer,
  designZh,
  expectGroupAllOn,
  expectToolStatus,
  newAgent,
  openAgentSection,
  openProcessBlocks,
  replies,
  startChat,
  toolStep,
  zh,
} from "./support/chat";
import { mainNavLink } from "./support/nav";
import { selectOption } from "./support/select";
import { signIn } from "./support/sign-in";

/** 安装向导的 ActionRow（主操作 / 上一步都在这里）。 */
const actionRow = (page: Page) => page.getByRole("region", { name: designZh("shell.pending") });

/** 用安装向导装一个无需认证的 MCP 连接器，完成后打开连接器详情。 */
async function installMcp(page: Page, name: string, slug: string, url: string) {
  const w = zh.connectors.wizard;
  if (!/\/connectors\/install$/.test(page.url())) await page.goto("/connectors/install");
  await expect(page.locator('[data-template="WizardPage"]')).toBeVisible();
  await actionRow(page).getByRole("button", { name: w.next }).click();
  await page.getByRole("textbox", { name: zh.connectors.form.nameLabel, exact: true }).fill(name);
  await page
    .getByRole("textbox", { name: new RegExp(`^${zh.connectors.form.slugLabel}`) })
    .fill(slug);
  await page.getByRole("textbox", { name: zh.connectors.form.urlLabel }).fill(url);
  await actionRow(page).getByRole("button", { name: w.next }).click();
  await expect(
    page.getByRole("combobox", { name: zh.connectors.form.authTypeLabel, exact: true }),
  ).toHaveAttribute("value", "none");
  await actionRow(page).getByRole("button", { name: w.next }).click();
  await expect(page.getByRole("table", { name: w.toolsTitle })).toBeVisible();
  await actionRow(page).getByRole("button", { name: w.install }).click();
  await expect(page.getByText(w.doneTitle.replace("{name}", name))).toBeVisible();
  await actionRow(page).getByRole("button", { name: w.openConnector }).click();
  await expect(page).toHaveURL(/\/connectors\/[^/]+$/);
  await expect(page.locator('[data-template="DetailPage"]')).toBeVisible();
}

/** 新建引用某连接器全部工具的 agent（model-fake），从列表开始对话，返回输入框。 */
async function chatWithAgent(page: Page, agentName: string, connectorName: string) {
  await newAgent(page, agentName);
  await openAgentSection(page, "tools");
  await expectGroupAllOn(page, connectorName);
  await startChat(page, agentName);
  return composer(page);
}

test("MCP destructive tool keeps approval focus on resize and returns the approved result", async ({
  page,
}) => {
  const mcpUrl = process.env.CAPYBARA_E2E_MCP_URL;
  expect(mcpUrl, "global-setup 应写入 CAPYBARA_E2E_MCP_URL").toBeTruthy();
  await signIn(page);

  // 1. Install the unauthenticated MCP connector and check that the destructive tool is enabled.
  // Customize opens /marketplace (an org admin); its section nav's Connectors link opens /connectors
  await (await mainNavLink(page, zh.nav.personalize)).click();
  await expect(page).toHaveURL(/\/marketplace$/);
  await page.getByRole("link", { name: zh.nav.connectors, exact: true }).click();
  await expect(page).toHaveURL(/\/connectors$/);
  await page.getByRole("link", { name: zh.connectors.new }).click();
  await expect(page).toHaveURL(/\/connectors\/install$/);
  await installMcp(page, "Fixture", "fixture", mcpUrl as string);
  await expect(
    page.getByRole("switch", {
      name: designZh("toolPolicy.enableOf").replace("{tool}", "delete_item"),
    }),
  ).toBeChecked();

  // 2. 新建 agent，在 agent 页面的「工具」分组里引用该连接器的全部工具
  await newAgent(page, "Tool agent");
  await openAgentSection(page, "tools");
  await expectGroupAllOn(page, "Fixture");

  // 3. 开始对话：model-fake 按指令调用 destructive 工具 → 出现审批卡片，运行等人处理
  await startChat(page, "Tool agent");
  const input = composer(page);
  await input.fill('tool:mcp__fixture__delete_item:{"id":"x1"}');
  await input.press("Enter");

  const approval = page.locator('[data-role="approval"]');
  await expect(approval).toHaveCount(1);
  await expect(approval.getByText(/Fixture/).first()).toBeVisible();
  await expect(approval.locator('[data-part="tool-key"]')).toHaveText("mcp__fixture__delete_item");
  await expect(
    page.locator('[data-part="conv-main"] [role="status"][data-part="run-announce"]'),
  ).toContainText(zh.chat.status.waiting);
  await expectToolStatus(page, "mcp__fixture__delete_item", "pending");

  // The same denial moves from the last desktop action to the first touch action.
  const original = page.viewportSize();
  await page.setViewportSize({ width: 680, height: 360 });
  await approval.getByRole("button", { name: designZh("hitl.denyEllipsis") }).focus();
  await page.setViewportSize({ width: 320, height: 394 });
  const deny = approval.getByRole("button", { name: designZh("hitl.deny"), exact: true });
  await expect(deny).toBeFocused();
  await expect
    .poll(() =>
      deny.evaluate((button) => {
        const r = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
        );
      }),
    )
    .toBe(true);
  if (original) await page.setViewportSize(original);

  // 4. 批准（仅本次）→ 一行「你 批准了 …」；工具执行完成；回复包含工具结果
  await approval.getByRole("button", { name: designZh("hitl.approve"), exact: true }).click();
  await expectToolStatus(page, "mcp__fixture__delete_item", "done");
  await expect(replies(page).last()).toHaveText(/deleted x1/);
  // the decided card is a rail step of the (finished, closed) process block
  await openProcessBlocks(page);
  await expect(approval.getByText(/批准了/)).toBeVisible();

  // 5. Rebuilt from the log after a reload: the approval card is still approved, the tool result
  // can be opened
  await page.reload();
  await expect(replies(page).last()).toHaveText(/deleted x1/);
  await openProcessBlocks(page);
  await expect(page.locator('[data-role="approval"]').getByText(/批准了/)).toBeVisible();
  // 工具调用是时间线里的一行（默认折叠）：点开看输入与输出
  // (the run's process block is closed: the step opens it first)
  const step = await toolStep(page, "mcp__fixture__delete_item");
  const row = step.getByRole("button").first();
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  await expect(step.getByText("deleted x1", { exact: true })).toBeVisible();
});

test("MCP：/ 斜杠命令插入渲染后的提示；@ 资源随消息附带；elicitation 表单回答后工具继续", async ({
  page,
}) => {
  const mcpUrl = process.env.CAPYBARA_E2E_MCP_URL as string;
  await signIn(page);

  // Install the connector and an agent using it; slug kb, as catalog-flow's crm plugin already
  // made a connector with the slug docs in this org
  await installMcp(page, "Docs", "kb", mcpUrl);
  const input = await chatWithAgent(page, "Docs agent", "Docs");

  // 1. `/` → 面板 → /kb:summarize → 填参数 → 渲染结果进入输入框（不自动发送）
  await input.press("/");
  // the prompt under its connector's group (the skills groups come first)
  await page
    .getByRole("group", { name: "Docs", exact: true })
    .getByRole("option", { name: "summarize" })
    .click();
  const dialog = page.getByRole("dialog", { name: "/kb:summarize" });
  await dialog.getByLabel(/topic/).fill("cats");
  await dialog.getByRole("button", { name: zh.chat.insertPrompt }).click();
  await expect(input).toHaveText("Summarize cats");
  await input.fill("");
  await expect(input).toHaveText("");

  // 2. `@` → the connector's resources → an inline token → send: the bubble shows the token, the
  // model gets the resource body (model-fake's echo repeats it)
  await input.pressSequentially("echo:got ");
  await input.press("@");
  // the connectors lead the menu; the same fake server is also installed as Fixture by the
  // previous test, so the Docs row's → opens the resources
  const menu = page.getByRole("listbox");
  await menu
    .getByRole("button", { name: zh.chat.composerMenu.drill.replace("{name}", "Docs") })
    .click();
  await menu.getByRole("option", { name: /Handbook/ }).click();
  const handbook = designZh("composer.token.resource").replace("{name}", "Handbook");
  await expect(input.getByRole("img", { name: handbook, exact: true })).toBeVisible();
  await input.press("Enter");
  await expect(
    page.locator('[data-entry="user"]').last().getByRole("img", { name: handbook, exact: true }),
  ).toBeVisible();
  await expect(replies(page).last()).toContainText("Handbook");

  // 3. elicitation：工具调用途中请用户填表 → 回答后工具重新发起并拿到答案
  await input.fill("tool:mcp__kb__signup:{}");
  await input.press("Enter");
  const question = page.locator('[data-role="question"]');
  await expect(question).toHaveCount(1);
  await expect(question.getByText("Sign up")).toBeVisible();
  await question.getByRole("textbox").fill("Ada");
  await question.getByRole("button", { name: designZh("hitl.answer") }).click();
  await expect(replies(page).last()).toHaveText(/welcome Ada/);
});

test("带工具的对话结束后，管理员打开运行记录：瀑布里有模型与工具 span，详情含审批链", async ({
  page,
}) => {
  const mcpUrl = process.env.CAPYBARA_E2E_MCP_URL as string;
  await signIn(page);

  // 1. 带工具的对话：destructive 工具 → 审批 → 批准 → 回复
  await installMcp(page, "Trace", "trace", mcpUrl);
  const input = await chatWithAgent(page, "Trace agent", "Trace");
  await input.fill('tool:mcp__trace__delete_item:{"id":"t1"}');
  await input.press("Enter");
  const approval = page.locator('[data-role="approval"]');
  await expect(approval).toHaveCount(1);
  await approval.getByRole("button", { name: designZh("hitl.approve"), exact: true }).click();
  await expect(replies(page).last()).toHaveText(/deleted t1/);

  // 2. 顶栏「评测」→「运行记录」→ 按 agent 筛选 → 运行结束后打开该对话
  await (await mainNavLink(page, zh.nav.evals)).click();
  await expect(page).toHaveURL(/\/evals$/);
  await page.getByRole("link", { name: zh.evals.runHistory }).click();
  await expect(page).toHaveURL(/\/trajectories$/);
  await expect(page.locator('[data-template="ListPage"]')).toBeVisible();
  await selectOption(page.getByRole("combobox", { name: zh.trajectories.filters.agent }), {
    label: "Trace agent",
  });
  const table = page.getByRole("table", { name: zh.trajectories.title });
  await expect(table.getByRole("row")).toHaveCount(2); // 表头 + 一个对话
  await expect(async () => {
    await page.reload();
    await selectOption(page.getByRole("combobox", { name: zh.trajectories.filters.agent }), {
      label: "Trace agent",
    });
    await expect(table.getByText(`${zh.trajectories.status.completed}`)).toBeVisible({
      timeout: 2000,
    });
  }).toPass();
  await table.getByRole("row").nth(1).click();
  await expect(page).toHaveURL(/\/trajectories\/[^/]+$/);

  // 3. 轨迹页：模型与工具 span；选中工具 span 显示结果与审批链；有审计提示与「加入评测集」
  await expect(page.locator('[data-template="TracePage"]')).toBeVisible();
  const tree = page.getByRole("tree", { name: zh.trajectories.detail.waterfall });
  await expect(tree.locator('[data-kind="model"]').first()).toContainText("model-fake/fake-1");
  const tool = tree.locator('[data-kind="tool"]');
  await expect(tool).toHaveCount(1);
  // The waterfall shows the tool label; the raw key stays in the detail
  await expect(tool).toContainText("trace [delete_item]");
  await expect(tree.locator('[data-kind="wait"]')).toHaveCount(1);
  await expect(page.getByText(zh.trajectories.detail.audited)).toBeVisible();
  await expect(page.getByRole("button", { name: zh.trajectories.addToSet.action })).toBeVisible();
  await tool.click();
  const detail = page.getByRole("region", { name: zh.trajectories.detail.region });
  await expect(detail.getByText("deleted t1", { exact: true })).toBeVisible();
  await expect(detail).toContainText("mcp__trace__delete_item");
  await expect(detail.getByText(zh.trajectories.detail.tool.decisions.approved)).toBeVisible();
});
