import { expect, test } from "@playwright/test";
import { mainNavLink } from "./support/nav";
import { signIn } from "./support/sign-in";

/** 内核要求非安全方法带的 CSRF 头。 */
const CSRF = { "X-Capybara-Csrf": "1" };

/**
 * Embedded apps on the core fake `fake-embed` (embeds `panel` on an org page and `panel-conv` in the
 * conversation panel): the sidebar's Extensions group opens the page in a sandboxed iframe served through the
 * `/plugin-ui` proxy, the host's message bridge hands the iframe its token (`init`), the iframe
 * reads its claims with it through the proxy and its `toast` reaches the host; the token works only
 * on the extension's routes, never on `/api`.
 */
test("the sandboxed org embed resizes inside its page, uses scoped tokens and has a conversation panel", async ({
  page,
}) => {
  await signIn(page);
  const me = await page.request.get("/api/v1/me");
  const orgId = ((await me.json()) as { currentOrgId: string }).currentOrgId;
  const base = `/api/v1/orgs/${orgId}`;
  const enable = await page.request.put(`${base}/extensions/fake-embed`, {
    headers: CSRF,
    data: { enabled: true },
  });
  expect(enable.status(), await enable.text()).toBe(200);

  // 经同源代理、用嵌入令牌调插件路由（令牌不能调内核 /api）
  const issued = await page.request.post(`${base}/ui/embeds/fake-embed/panel/token`, {
    headers: CSRF,
    data: {},
  });
  expect(issued.status(), await issued.text()).toBe(200);
  const { token, src } = (await issued.json()) as { token: string; src: string };
  expect(src).toBe("/plugin-ui/fake-embed/panel");
  const claims = await page.request.get("/plugin-ui/fake-embed/claims", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(claims.status(), await claims.text()).toBe(200);
  expect(await claims.json()).toMatchObject({
    access: "embed",
    scope: "org",
    orgId,
    contribution: "panel",
  });
  expect(claims.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");
  expect(claims.headers()["set-cookie"]).toBeUndefined();
  const anonymous = await page.request.fetch("/plugin-ui/fake-embed/claims", {
    headers: { cookie: "" },
  });
  expect(anonymous.status()).toBe(401);
  const asApi = await page.request.fetch("/api/v1/me", {
    headers: { authorization: `Bearer ${token}`, cookie: "" },
  });
  expect(asApi.status()).toBe(401);

  // ---- sidebar Extensions → 面板 ----
  await page.goto("/");
  // 更多 lists the extension page by its title
  await (await mainNavLink(page, "面板")).click();
  await expect(page).toHaveURL(/\/p\/fake-embed\/panel$/);
  const iframe = page.locator('iframe[title="面板"]');
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  await expect(iframe).toHaveAttribute("src", src);
  const panel = page.frameLocator('iframe[title="面板"]');
  // 页面与脚本经代理加载；iframe 收到 init、带令牌经代理取 claims、插件校验通过
  await expect(panel.locator('body[data-ready="1"]')).toHaveCount(1);
  await expect(panel.locator("#status")).toHaveText(`panel ${orgId}`);
  // iframe 发来的提示由外层显示
  await expect(page.getByText("fake-embed ready")).toBeVisible();
  // SSE end to end through /plugin-ui: the panel streams /ui/events with its token (ctx.bus behind
  // it); an event posted with another page token of the org reaches the open panel
  await expect(panel.locator('body[data-live="1"]')).toHaveCount(1);
  const sent = await page.request.post("/plugin-ui/fake-embed/events", {
    headers: { authorization: `Bearer ${token}` },
    data: { text: "hello over sse" },
  });
  expect(sent.status(), await sent.text()).toBe(202);
  await expect(panel.locator("#event")).toHaveText("hello over sse");

  // Exercise the same resize bridge an embed uses, with actual scrollable content.
  const resize = async (height: number) => {
    await panel.locator("body").evaluate((body, pixels) => {
      body.style.margin = "0";
      body.style.height = `${pixels}px`;
      window.parent.postMessage(
        { protocol: "capybara-embed/1", type: "resize", height: pixels },
        "*",
      );
    }, height);
    await expect(iframe).toHaveAttribute("height", String(height));
  };
  await resize(2400);
  await expect(iframe).toBeInViewport({ ratio: 1 });
  await panel.locator("body").evaluate(() => window.scrollTo(0, 2400));
  expect(await panel.locator("body").evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await resize(180);
  expect(await iframe.evaluate((el) => el.clientHeight)).toBe(180);

  // ---- Conversation panel (panel-conv) ----
  const agent = await page.request.post(`${base}/agents`, {
    headers: CSRF,
    data: {
      definition: {
        name: "Embedder",
        instructions: "Help with the panel.",
        model: { provider: "model-fake", model: "fake-1" },
      },
      visibility: "private",
    },
  });
  expect(agent.status(), await agent.text()).toBe(201);
  const agentId = ((await agent.json()) as { agent: { id: string } }).agent.id;
  const conv = await page.request.post(`${base}/conversations`, {
    headers: CSRF,
    data: { agentId },
  });
  expect(conv.status(), await conv.text()).toBe(201);
  const convId = ((await conv.json()) as { conversation: { id: string } }).conversation.id;

  await page.goto(`/chat/${convId}`);
  // The extension's panel icon in the title bar opens its right panel
  const bar = page.locator('[data-part="title-bar"]');
  const icon = bar.getByRole("button", { name: "面板", exact: true });
  await expect(icon).toBeVisible();
  await icon.click();
  await expect(icon).toHaveAttribute("aria-pressed", "true");
  const side = page.getByRole("complementary", { name: "面板" });
  const convFrame = side.locator('iframe[title="面板"]');
  await expect(convFrame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  await expect(convFrame).toHaveAttribute("src", "/plugin-ui/fake-embed/panel-conv");
  // 对话嵌入的令牌带这个对话：claims 的 contribution 是 panel-conv
  await expect(side.frameLocator('iframe[title="面板"]').locator("#status")).toHaveText(
    `panel-conv ${orgId}`,
  );
});
