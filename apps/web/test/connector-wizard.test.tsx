import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { bodyOf, type Call, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { pickOption } from "./support/select";
import { expectNoFirstPaintFetch } from "./support/server";
import { NOT_READY } from "./support/shell";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const installPath = (template?: string) =>
  template === undefined ? "/connectors/install" : `/connectors/install?template=${template}`;
/** `/connectors/install` as a first load: the layout prefetches from the latest `stubApi` routes. */
const renderInstall = (opts: Parameters<typeof renderRouteWithCache>[2] = {}) =>
  renderRouteWithCache(installPath(), lastStubRoutes(), opts);

const msgs = { zh, en } as const;
const LOCALES = ["zh", "en"] as const;
const T = "2026-10-19T12:00:00.000Z";
const PREVIEW = "POST /api/v1/orgs/o1/connectors/preview";
const CREATE = "POST /api/v1/orgs/o1/connectors";
const KINDS = "GET /api/v1/orgs/o1/connectors/kinds";
const kindsOf = (...kinds: string[]) => ({
  [KINDS]: () => json(200, { kinds: kinds.map((kind) => ({ kind, plugin: `connector-${kind}` })) }),
});
const BOTH_KINDS = kindsOf("mcp", "openapi");

const app = (over: Record<string, unknown> = {}) => ({
  id: "app1",
  slug: "fixture",
  name: "Fixture",
  connector: "mcp",
  endpoint: { url: "https://mcp.example.com/mcp" },
  auth: { type: "none" },
  status: "active",
  createdAt: T,
  updatedAt: T,
  tools: [],
  credential: { ownership: null, status: "connected" },
  ...over,
});

const previewTool = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  key: `mcp__fixture__${name}`,
  description: `${name} things`,
  inputSchema: {},
  annotations: null,
  defaultPolicy: "ask",
  issue: null,
  source: "connector",
  ...over,
});

const OPERATIONS = [
  { id: "listPets", method: "GET", path: "/pets", summary: "List pets" },
  { id: "createPet", method: "POST", path: "/pets", summary: "Create a pet" },
  { id: "deletePet", method: "DELETE", path: "/pets/{petId}", summary: "Delete a pet" },
];

const actionRow = (locale: "zh" | "en") =>
  screen.getByRole("region", { name: locale === "zh" ? "待提交改动" : "Pending changes" });

const clickAction = async (
  user: ReturnType<typeof userEvent.setup>,
  locale: "zh" | "en",
  name: string,
) => user.click(within(actionRow(locale)).getByRole("button", { name }));

/** 当前步骤（步骤条里 aria-current 的那一项）。 */
const currentStep = () =>
  document.querySelector('[aria-current="step"]')?.textContent?.replace(/^\d/, "");

const previews = (calls: Call[]) =>
  calls.filter((c) => `${c.method} ${c.url}` === PREVIEW).map((c) => bodyOf(c));

beforeEach(() => resetNavigation("/connectors/install"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the type step offers only the available connector kinds", () => {
  it.each(LOCALES)("both kinds available: MCP and OpenAPI, MCP chosen (%s)", async (locale) => {
    const w = msgs[locale].connectors.wizard;
    stubApi(BOTH_KINDS);
    await renderInstall({ locale });
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(screen.getByRole("radio", { name: new RegExp(w.connector.mcp) })).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.getByRole("radio", { name: new RegExp(w.connector.openapi) })).toBeTruthy();
  });

  it("one kind available: only OpenAPI, chosen, and the endpoint step asks for the document", async () => {
    const w = en.connectors.wizard;
    stubApi(kindsOf("openapi"));
    await renderInstall();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(1);
    expect(radios[0]?.checked).toBe(true);
    expect(screen.queryByRole("radio", { name: new RegExp(w.connector.mcp) })).toBeNull();
    const user = userEvent.setup();
    await clickAction(user, "en", w.next);
    expect(screen.getByRole("radio", { name: w.specSource.url })).toBeTruthy();
  });

  it("a kind the wizard cannot build is not offered", async () => {
    stubApi(kindsOf("mcp", "graphql"));
    await renderInstall();
    expect(screen.getAllByRole("radio")).toHaveLength(1);
  });

  it.each(LOCALES)(
    "none available (org admin): says which plugin to enable, links to Plugins, Next disabled (%s)",
    async (locale) => {
      const w = msgs[locale].connectors.wizard;
      const calls = stubApi(kindsOf());
      await renderInstall({ locale });
      expect(screen.getByText(w.noKinds)).toBeTruthy();
      expect(screen.getByRole("link", { name: w.noKindsAction }).getAttribute("href")).toBe(
        "/plugins",
      );
      expect(screen.queryByRole("radio")).toBeNull();
      const next = within(actionRow(locale)).getByRole("button", { name: w.next });
      expect(next).toHaveProperty("disabled", true);
      const user = userEvent.setup();
      await user.click(next);
      expect(currentStep()).toBe(msgs[locale].connectors.wizard.steps.type);
      expect(calls).toHaveLength(0);
    },
  );

  it("an empty cache shows the wizard's loading state, then the kinds", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache(installPath(), {
      [KINDS]: async () => {
        await held;
        return json(200, { kinds: [{ kind: "mcp", plugin: "connector-mcp" }] });
      },
    });
    await vi.waitFor(() => {
      if (document.querySelector('[data-template="WizardPage"]') === null)
        throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    await act(async () => release());
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
    expect(screen.getAllByRole("radio")).toHaveLength(1);
  });
});

describe("安装向导（WizardPage）", () => {
  it.each(LOCALES)(
    "MCP + Bearer：端点预览 → 认证后预览列出工具与默认策略 → 安装 → 完成后打开连接器（%s）",
    async (locale) => {
      const m = msgs[locale];
      const w = m.connectors.wizard;
      const calls = stubApi({
        ...BOTH_KINDS,
        [PREVIEW]: (c) => {
          const body = bodyOf(c) as { auth?: unknown };
          return json(
            200,
            body.auth === undefined
              ? { tools: null, issues: [], authHints: [] }
              : {
                  tools: [
                    previewTool("search", {
                      annotations: { readOnlyHint: true },
                      defaultPolicy: "allow",
                    }),
                    previewTool("delete_item", { annotations: { destructiveHint: true } }),
                  ],
                  issues: [{ name: "bad tool", reason: "Tool name is invalid" }],
                  authHints: [],
                },
          );
        },
        [CREATE]: () =>
          json(201, {
            connector: app({ auth: { type: "bearer", ownership: "org" }, tools: [{}, {}] }),
            issues: [],
          }),
      });
      const { container, client } = await renderInstall({ locale });
      // the list is cached (as after a visit to /connectors)
      client.setQueryData(["org", "o1", "connectors"], { connectors: [] });
      expect(container.querySelector('[data-template="WizardPage"]')).not.toBeNull();
      const user = userEvent.setup();
      expect(currentStep()).toBe(w.steps.type);
      expect(screen.getByRole("radio", { name: new RegExp(w.connector.mcp) })).toHaveProperty(
        "checked",
        true,
      );
      // 第一步没有「上一步」
      expect(within(actionRow(locale)).queryByRole("button", { name: w.previous })).toBeNull();
      await clickAction(user, locale, w.next);
      expect(currentStep()).toBe(w.steps.endpoint);

      // 必填校验：不发请求
      await clickAction(user, locale, w.next);
      expect(screen.getByText(`${m.connectors.form.nameRequired}`)).toBeTruthy();
      expect(screen.getByText(`${m.connectors.form.urlRequired}`)).toBeTruthy();
      expect(calls).toHaveLength(0);

      await user.type(
        screen.getByRole("textbox", { name: m.connectors.form.nameLabel }),
        "Fixture",
      );
      await user.type(
        screen.getByRole("textbox", { name: m.connectors.form.urlLabel }),
        "https://mcp.example.com/mcp",
      );
      // the optional own description goes with the create only (the previews do not need it)
      await user.type(
        screen.getByRole("textbox", { name: new RegExp(`^${m.connectors.form.descriptionLabel}`) }),
        " Fixture tools ",
      );
      await clickAction(user, locale, w.next);
      expect(
        await screen.findByRole("combobox", { name: m.connectors.form.authTypeLabel }),
      ).toBeTruthy();
      expect(currentStep()).toBe(w.steps.auth);
      expect(previews(calls)[0]).toEqual({
        name: "Fixture",
        connector: "mcp",
        endpoint: { url: "https://mcp.example.com/mcp" },
      });

      await pickOption(
        screen.getByRole("combobox", { name: m.connectors.form.authTypeLabel }),
        "bearer",
        user,
      );
      // 静态认证安装时要用凭据列出工具：没填不发请求
      await clickAction(user, locale, w.next);
      expect(screen.getByText(`${w.credentialRequired}`)).toBeTruthy();
      expect(previews(calls)).toHaveLength(1);
      const token = screen.getByLabelText(m.connectors.form.tokenLabel);
      expect(token.getAttribute("type")).toBe("password");
      await user.type(token, "s3cret");
      await clickAction(user, locale, w.next);
      const table = await screen.findByRole("table", { name: w.toolsTitle });
      expect(previews(calls)[1]).toEqual({
        name: "Fixture",
        connector: "mcp",
        endpoint: { url: "https://mcp.example.com/mcp" },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: "s3cret" },
      });
      const search = within(table).getByText("mcp__fixture__search").closest("tr") as HTMLElement;
      expect(within(search).getByText(m.connectors.policy.allow)).toBeTruthy();
      expect(within(search).getByText(w.annotation.readOnly)).toBeTruthy();
      const del = within(table).getByText("mcp__fixture__delete_item").closest("tr") as HTMLElement;
      expect(within(del).getByText(m.connectors.policy.ask)).toBeTruthy();
      expect(within(del).getByText(w.annotation.destructive)).toBeTruthy();
      expect(screen.getByText("bad tool: Tool name is invalid")).toBeTruthy();

      await clickAction(user, locale, w.install);
      expect(bodyOf(calls.find((c) => `${c.method} ${c.url}` === CREATE))).toEqual({
        name: "Fixture",
        description: "Fixture tools",
        connector: "mcp",
        endpoint: { url: "https://mcp.example.com/mcp" },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: "s3cret" },
      });
      expect(await screen.findByText(w.doneTitle.replace("{name}", "Fixture"))).toBeTruthy();
      expect(currentStep()).toBe(w.steps.done);
      // installing invalidates connectors
      expect(client.getQueryState(["org", "o1", "connectors"])?.isInvalidated).toBe(true);
      // 视图里至多一个主操作
      expect(container.querySelectorAll('[data-variant="primary"]').length).toBeLessThanOrEqual(1);
      await clickAction(user, locale, w.openConnector);
      expect(router.push).toHaveBeenCalledWith("/connectors/app1");
    },
  );

  it.each(LOCALES)(
    "OpenAPI：按文档的认证提示预填 API key；勾选操作（默认策略按方法推导）后安装（%s）",
    async (locale) => {
      const m = msgs[locale];
      const w = m.connectors.wizard;
      const calls = stubApi({
        ...BOTH_KINDS,
        [PREVIEW]: (c) => {
          const body = bodyOf(c) as { auth?: unknown };
          return json(200, {
            tools: body.auth === undefined ? null : null,
            issues: [],
            authHints: [
              {
                scheme: "apiKey",
                description: "Key from the dashboard",
                type: "api_key",
                in: "header",
                name: "X-API-Key",
              },
              { scheme: "bearerAuth", type: "bearer" },
            ],
            operations: OPERATIONS,
          });
        },
        [CREATE]: () =>
          json(201, {
            connector: app({ connector: "openapi", auth: { type: "api_key", ownership: "org" } }),
            issues: [],
          }),
      });
      await renderInstall({ locale });
      const user = userEvent.setup();
      await user.click(screen.getByRole("radio", { name: new RegExp(w.connector.openapi) }));
      await clickAction(user, locale, w.next);
      await user.type(screen.getByRole("textbox", { name: m.connectors.form.nameLabel }), "Pets");
      await user.type(
        screen.getByRole("textbox", { name: w.specUrlLabel }),
        "https://api.example.com/openapi.json",
      );
      await user.type(
        screen.getByRole("textbox", { name: new RegExp(`^${w.baseUrlLabel}`) }),
        "https://api.example.com/v1",
      );
      await clickAction(user, locale, w.next);
      const hint = await screen.findByRole("combobox", { name: w.hintLabel });
      expect(previews(calls)[0]).toEqual({
        name: "Pets",
        connector: "openapi",
        endpoint: {
          specUrl: "https://api.example.com/openapi.json",
          baseUrl: "https://api.example.com/v1",
        },
      });
      // 预填第一项提示：API key、请求头 X-API-Key；说明原样显示
      expect(hint).toHaveProperty("value", "0");
      expect(screen.getByText("Key from the dashboard")).toBeTruthy();
      expect(
        screen.getByRole("combobox", { name: m.connectors.form.authTypeLabel }),
      ).toHaveProperty("value", "api_key");
      expect(screen.getByRole("textbox", { name: m.connectors.form.keyNameLabel })).toHaveProperty(
        "value",
        "X-API-Key",
      );
      await user.type(screen.getByLabelText(m.connectors.form.tokenLabel), "k-1");
      await clickAction(user, locale, w.next);

      const table = await screen.findByRole("table", { name: w.operationsLabel });
      const row = (text: string) => within(table).getByText(text).closest("tr") as HTMLElement;
      expect(within(row("GET /pets")).getByText(m.connectors.policy.allow)).toBeTruthy();
      expect(within(row("POST /pets")).getByText(m.connectors.policy.ask)).toBeTruthy();
      expect(within(row("DELETE /pets/{petId}")).getByText(w.annotation.destructive)).toBeTruthy();
      // 默认全选；取消删除操作
      await user.click(
        within(table).getByRole("checkbox", {
          name: (locale === "zh" ? "选择 {name}" : "Select {name}").replace(
            "{name}",
            "DELETE /pets/{petId}",
          ),
        }),
      );
      await clickAction(user, locale, w.install);
      expect(bodyOf(calls.find((c) => `${c.method} ${c.url}` === CREATE))).toEqual({
        name: "Pets",
        connector: "openapi",
        endpoint: {
          specUrl: "https://api.example.com/openapi.json",
          baseUrl: "https://api.example.com/v1",
          operations: ["listPets", "createPet"],
        },
        auth: { type: "api_key", ownership: "org", in: "header", name: "X-API-Key" },
        credential: { token: "k-1" },
      });
    },
  );

  it("Basic 认证：用户名与密码都要填，只填用户名不发预览请求", async () => {
    const m = msgs.en;
    const w = m.connectors.wizard;
    const calls = stubApi({
      ...BOTH_KINDS,
      [PREVIEW]: () => json(200, { tools: [previewTool("search")], issues: [], authHints: [] }),
    });
    await renderInstall({ locale: "en" });
    const user = userEvent.setup();
    await clickAction(user, "en", w.next);
    await user.type(screen.getByRole("textbox", { name: m.connectors.form.nameLabel }), "Fixture");
    await user.type(
      screen.getByRole("textbox", { name: m.connectors.form.urlLabel }),
      "https://mcp.example.com/mcp",
    );
    await clickAction(user, "en", w.next);
    await pickOption(
      await screen.findByRole("combobox", { name: m.connectors.form.authTypeLabel }),
      "basic",
      user,
    );
    await user.type(screen.getByLabelText(m.connectors.form.usernameLabel), "alice");
    await clickAction(user, "en", w.next);
    expect(screen.getByText(`${w.credentialRequired}`)).toBeTruthy();
    expect(previews(calls)).toHaveLength(1);
    await user.type(screen.getByLabelText(m.connectors.form.passwordLabel), "pw");
    await clickAction(user, "en", w.next);
    await screen.findByRole("table", { name: w.toolsTitle });
    expect(previews(calls)[1]).toMatchObject({ credential: { username: "alice", password: "pw" } });
  });

  it("改过认证后重新预览端点得到新的认证提示：提示选择回到「自定义」，不指向过时的提示", async () => {
    const m = msgs.en;
    const w = m.connectors.wizard;
    let round = 0;
    stubApi({
      ...BOTH_KINDS,
      [PREVIEW]: () => {
        round++;
        return json(200, {
          tools: null,
          issues: [],
          authHints:
            round === 1
              ? [
                  { scheme: "apiKey", type: "api_key", in: "header", name: "X-API-Key" },
                  { scheme: "bearerAuth", type: "bearer" },
                ]
              : [{ scheme: "other", type: "api_key", in: "query", name: "key" }],
          operations: OPERATIONS,
        });
      },
    });
    await renderInstall({ locale: "en" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: new RegExp(w.connector.openapi) }));
    await clickAction(user, "en", w.next);
    await user.type(screen.getByRole("textbox", { name: m.connectors.form.nameLabel }), "Pets");
    await user.type(
      screen.getByRole("textbox", { name: w.specUrlLabel }),
      "https://api.example.com/openapi.json",
    );
    await clickAction(user, "en", w.next);
    const hint = await screen.findByRole("combobox", { name: w.hintLabel });
    await pickOption(hint, "1", user);
    expect(screen.getByRole("combobox", { name: m.connectors.form.authTypeLabel })).toHaveProperty(
      "value",
      "bearer",
    );
    await clickAction(user, "en", w.previous);
    await clickAction(user, "en", w.next);
    const again = await screen.findByRole("combobox", { name: w.hintLabel });
    await vi.waitFor(() => expect(round).toBe(2));
    expect(again).toHaveProperty("value", "custom");
    // 管理员选过的认证方式保留
    expect(screen.getByRole("combobox", { name: m.connectors.form.authTypeLabel })).toHaveProperty(
      "value",
      "bearer",
    );
  });

  it("OpenAPI 上传文档：超过 2 MB 报错；选择文件后以 specText 预览；一个操作都不选时不能安装", async () => {
    const w = en.connectors.wizard;
    const calls = stubApi({
      ...BOTH_KINDS,
      [PREVIEW]: () =>
        json(200, { tools: null, issues: [], authHints: [], operations: OPERATIONS }),
    });
    await renderInstall();
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: new RegExp(w.connector.openapi) }));
    await clickAction(user, "en", w.next);
    await user.type(screen.getByRole("textbox", { name: en.connectors.form.nameLabel }), "Pets");
    await user.click(screen.getByRole("radio", { name: w.specSource.file }));
    const input = screen.getByLabelText(new RegExp(`^${w.specFileLabel}`)) as HTMLInputElement;
    const big = new File(["x"], "big.json", { type: "application/json" });
    Object.defineProperty(big, "size", { value: 2 * 1024 * 1024 + 1 });
    await user.upload(input, big);
    expect(await screen.findByText(`${w.specTooLarge}`)).toBeTruthy();
    await clickAction(user, "en", w.next);
    expect(calls).toHaveLength(0);

    const doc = '{"openapi":"3.0.3"}';
    await user.upload(input, new File([doc], "pets.json", { type: "application/json" }));
    expect(await screen.findByText(w.specFileChosen.replace("{name}", "pets.json"))).toBeTruthy();
    await clickAction(user, "en", w.next);
    await screen.findByRole("combobox", { name: en.connectors.form.authTypeLabel });
    expect(previews(calls)[0]).toEqual({
      name: "Pets",
      connector: "openapi",
      endpoint: { specText: doc },
    });
    await clickAction(user, "en", w.next);
    const table = await screen.findByRole("table", { name: w.operationsLabel });
    await user.click(within(table).getByRole("checkbox", { name: "Select all" }));
    expect(screen.getByText(`${w.selectOperation}`)).toBeTruthy();
    expect(within(actionRow("en")).getByRole("button", { name: w.install })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it.each(LOCALES)(
    "OAuth 授权码 + 自动注册：服务器不支持 DCR（dcr_unsupported）→ 回到认证改为手填客户端，再安装成功（%s）",
    async (locale) => {
      const m = msgs[locale];
      const w = m.connectors.wizard;
      let creates = 0;
      const calls = stubApi({
        ...BOTH_KINDS,
        [PREVIEW]: () => json(200, { tools: null, issues: [], authHints: [] }),
        [CREATE]: () => {
          creates += 1;
          if (creates === 1) {
            return json(502, {
              error: {
                code: "connector.connect_failed",
                message: "The authorization server does not support dynamic client registration",
                details: [
                  {
                    reason: "dcr_unsupported",
                    message:
                      "The authorization server does not support dynamic client registration",
                  },
                ],
              },
            });
          }
          return json(201, {
            connector: app({
              auth: {
                type: "oauth_code",
                ownership: "personal",
                discovery: "mcp",
                client: "manual",
              },
              credential: { ownership: "personal", status: "missing" },
            }),
            issues: [],
          });
        },
      });
      await renderInstall({ locale });
      const user = userEvent.setup();
      await clickAction(user, locale, w.next);
      await user.type(
        screen.getByRole("textbox", { name: m.connectors.form.nameLabel }),
        "Fixture",
      );
      await user.type(
        screen.getByRole("textbox", { name: m.connectors.form.urlLabel }),
        "https://mcp.example.com/mcp",
      );
      await clickAction(user, locale, w.next);
      await pickOption(
        await screen.findByRole("combobox", { name: m.connectors.form.authTypeLabel }),
        "oauth_code",
        user,
      );
      expect(
        screen.getByRole("combobox", { name: m.connectors.oauth.discoveryLabel }),
      ).toHaveProperty("value", "mcp");
      expect(screen.getByRole("combobox", { name: m.connectors.oauth.clientLabel })).toHaveProperty(
        "value",
        "dcr",
      );
      await clickAction(user, locale, w.next);
      // 授权码流的预览不列工具：说明首个成员连接后列出
      expect(await screen.findByText(w.toolsAfterConnect)).toBeTruthy();
      expect(previews(calls)[1]).toEqual({
        name: "Fixture",
        connector: "mcp",
        endpoint: { url: "https://mcp.example.com/mcp" },
        auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
      });
      await clickAction(user, locale, w.install);

      // 回到认证一步：提示 + 客户端改为手填
      expect(await screen.findByText(w.dcrUnsupported)).toBeTruthy();
      expect(currentStep()).toBe(w.steps.auth);
      expect(screen.getByRole("combobox", { name: m.connectors.oauth.clientLabel })).toHaveProperty(
        "value",
        "manual",
      );
      await clickAction(user, locale, w.next);
      expect(screen.getByText(`${w.required}`)).toBeTruthy();
      await user.type(
        screen.getByRole("textbox", { name: m.connectors.oauth.clientIdLabel }),
        "client-1",
      );
      const secret = screen.getByLabelText(new RegExp(`^${m.connectors.oauth.clientSecretLabel}`));
      expect(secret.getAttribute("type")).toBe("password");
      await user.type(secret, "shh");
      await pickOption(
        screen.getByRole("combobox", { name: m.connectors.oauth.tokenAuthMethodLabel }),
        "client_secret_post",
        user,
      );
      await clickAction(user, locale, w.next);
      await screen.findByText(w.toolsAfterConnect);
      await clickAction(user, locale, w.install);
      const posts = calls.filter((c) => `${c.method} ${c.url}` === CREATE);
      expect(bodyOf(posts[1])).toEqual({
        name: "Fixture",
        connector: "mcp",
        endpoint: { url: "https://mcp.example.com/mcp" },
        auth: {
          type: "oauth_code",
          ownership: "personal",
          discovery: "mcp",
          client: "manual",
          tokenAuthMethod: "client_secret_post",
        },
        credential: { clientId: "client-1", clientSecret: "shh" },
      });
      // 完成：个人 OAuth 连接器引导去连接自己的账号
      expect(await screen.findByText(w.doneOAuthCode)).toBeTruthy();
      await user.click(screen.getByRole("button", { name: w.connectNow }));
      expect(router.push).toHaveBeenCalledWith("/account/connections#connector-app1");
    },
  );

  it("OAuth 客户端凭据：按提示预填令牌地址与 scope；密钥必填；带客户端预览", async () => {
    const w = en.connectors.wizard;
    const calls = stubApi({
      ...BOTH_KINDS,
      [PREVIEW]: (c) =>
        json(200, {
          tools: (bodyOf(c) as { auth?: unknown }).auth ? [previewTool("search")] : null,
          issues: [],
          authHints: [
            {
              scheme: "cc",
              type: "oauth_client",
              tokenUrl: "https://auth.example.com/token",
              scopes: ["read", "write"],
            },
          ],
          operations: [],
        }),
      [CREATE]: () =>
        json(400, {
          error: {
            code: "validation_failed",
            message: "Request validation failed",
            details: [
              {
                path: "auth",
                message:
                  "OAuth apps require http.publicUrl to be configured (it is used to build the OAuth callback URL)",
              },
            ],
          },
        }),
    });
    await renderInstall();
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: new RegExp(w.connector.openapi) }));
    await clickAction(user, "en", w.next);
    await user.type(screen.getByRole("textbox", { name: en.connectors.form.nameLabel }), "Pets");
    await user.type(
      screen.getByRole("textbox", { name: w.specUrlLabel }),
      "https://api.example.com/openapi.json",
    );
    await clickAction(user, "en", w.next);
    expect(
      await screen.findByRole("combobox", { name: en.connectors.form.authTypeLabel }),
    ).toHaveProperty("value", "oauth_client");
    expect(screen.getByRole("textbox", { name: en.connectors.oauth.tokenUrlLabel })).toHaveProperty(
      "value",
      "https://auth.example.com/token",
    );
    expect(
      screen.getByRole("textbox", { name: new RegExp(`^${en.connectors.oauth.scopesLabel}`) }),
    ).toHaveProperty("value", "read write");
    // 客户端凭据流必须有密钥
    await user.type(
      screen.getByRole("textbox", { name: en.connectors.oauth.clientIdLabel }),
      "cid",
    );
    await clickAction(user, "en", w.next);
    expect(screen.getByText(`${w.required}`)).toBeTruthy();
    await user.type(
      screen.getByLabelText(new RegExp(`^${en.connectors.oauth.clientSecretLabel}`)),
      "cs",
    );
    await clickAction(user, "en", w.next);
    expect(await screen.findByText(w.noOperations)).toBeTruthy();
    // 文档里没有操作时不要求勾选
    expect(within(actionRow("en")).getByRole("button", { name: w.install })).toHaveProperty(
      "disabled",
      false,
    );
    expect(previews(calls)[1]).toMatchObject({
      auth: {
        type: "oauth_client",
        ownership: "org",
        tokenUrl: "https://auth.example.com/token",
        scopes: ["read", "write"],
      },
      credential: { clientId: "cid", clientSecret: "cs" },
    });
  });

  it("OAuth 授权码：未配置 http.publicUrl 时安装给出说明，停留在工具一步", async () => {
    const w = en.connectors.wizard;
    stubApi({
      ...BOTH_KINDS,
      [PREVIEW]: () => json(200, { tools: null, issues: [], authHints: [] }),
      [CREATE]: () =>
        json(400, {
          error: {
            code: "validation_failed",
            message: "Request validation failed",
            details: [
              {
                path: "auth",
                message:
                  "OAuth apps require http.publicUrl to be configured (it is used to build the OAuth callback URL)",
              },
            ],
          },
        }),
    });
    await renderInstall();
    const user = userEvent.setup();
    await clickAction(user, "en", w.next);
    await user.type(screen.getByRole("textbox", { name: en.connectors.form.nameLabel }), "Fixture");
    await user.type(
      screen.getByRole("textbox", { name: en.connectors.form.urlLabel }),
      "https://x/mcp",
    );
    await clickAction(user, "en", w.next);
    await pickOption(
      await screen.findByRole("combobox", { name: en.connectors.form.authTypeLabel }),
      "oauth_code",
      user,
    );
    await clickAction(user, "en", w.next);
    await screen.findByText(w.toolsAfterConnect);
    await clickAction(user, "en", w.install);
    expect((await screen.findByRole("alert")).textContent).toContain(w.publicUrlRequired);
    expect(currentStep()).toBe(w.steps.tools);
  });

  it("端点预览失败（app.connect_failed）：显示翻译后的错误与内核说明，停留在端点一步", async () => {
    stubApi({
      ...BOTH_KINDS,
      [PREVIEW]: () =>
        json(502, {
          error: {
            code: "connector.connect_failed",
            message: "Could not read the app description: HTTP 404",
          },
        }),
    });
    await renderInstall({ locale: "zh" });
    const w = zh.connectors.wizard;
    const user = userEvent.setup();
    await clickAction(user, "zh", w.next);
    await user.type(screen.getByRole("textbox", { name: zh.connectors.form.nameLabel }), "Fixture");
    await user.type(
      screen.getByRole("textbox", { name: zh.connectors.form.urlLabel }),
      "https://x/mcp",
    );
    await clickAction(user, "zh", w.next);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(zh.errors.connector.connect_failed);
    expect(alert.textContent).toContain("Could not read the app description: HTTP 404");
    expect(currentStep()).toBe(w.steps.endpoint);
    // 上一步回到类型
    await clickAction(user, "zh", w.previous);
    expect(currentStep()).toBe(w.steps.type);
  });
});

describe("/connectors/install reads from the query cache", () => {
  const as = (role: "member" | "admin") => ({
    ...ME,
    account: { ...ME.account, isSuperAdmin: false },
    memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
  });
  const ITEM = {
    item: {
      id: "acme-crm",
      name: "acme-crm",
      displayName: null,
      description: "",
      installable: "yes",
      latestVersion: "1.0.0",
    },
    templates: [],
    skills: [],
    agents: [],
    extension: null,
    dependencies: [],
  };
  const routes = {
    "GET /api/v1/orgs/o1/catalog/acme-crm": () => json(200, ITEM),
    "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
    "GET /api/v1/orgs/o1/components?itemId=acme-crm": () => json(200, { components: [] }),
  };
  /** Lets pending reads and effects run (a read after mount would show up in the calls). */
  const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

  it("without ?template= the wizard's first step is the first paint; nothing is read", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache(installPath(), BOTH_KINDS);
    expect(document.querySelector('[data-template="WizardPage"]')).not.toBeNull();
    expect(document.querySelector("[aria-busy='true']")).toBeNull();
    expect(new Set(calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", "/api/v1/orgs/o1/readiness", "/api/v1/orgs/o1/connectors/kinds"]),
    );
    await settle();
    expect(browser).toEqual([]);
  });

  it("?template=: a first render from the hydrated cache makes no browser read", async () => {
    const browser = expectNoFirstPaintFetch();
    const { calls } = await renderRouteWithCache(installPath("acme-crm"), routes);
    expect(calls.map((c) => c.url)).toContain("/api/v1/orgs/o1/catalog/acme-crm");
    expect(calls.map((c) => c.url)).toContain("/api/v1/orgs/o1/extensions");
    expect(document.querySelector('[data-template="WizardPage"]')).not.toBeNull();
    expect(document.querySelector("[aria-busy='true']")).toBeNull();
    await settle();
    expect(browser).toEqual([]);
  });

  it("?template=: an empty cache shows the template's loading state, then the data", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    await renderRouteEmptyCache(installPath("acme-crm"), {
      "GET /api/v1/orgs/o1/catalog/acme-crm": async () => {
        await held;
        return json(200, ITEM);
      },
      "GET /api/v1/orgs/o1/extensions": () => json(200, { extensions: [] }),
    });
    await vi.waitFor(() => {
      if (document.querySelector('[data-template="WizardPage"]') === null)
        throw new Error("no page");
    });
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    await act(async () => release());
    await vi.waitFor(() => expect(document.querySelector("[aria-busy='true']")).toBeNull());
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: en.catalog.org.install.title.replace("{name}", "acme-crm"),
      }),
    ).toBeTruthy();
  });

  it("?template=: an item the kernel does not find is the not-found state in the shell", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache(installPath("acme-crm"), {
      ...routes,
      "GET /api/v1/orgs/o1/catalog/acme-crm": () =>
        json(404, { error: { code: "catalog.not_found", message: "x" } }),
    });
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });

  it("a member gets no access to the wizard and the kinds are not read", async () => {
    const member = await renderRouteWithCache(installPath(), BOTH_KINDS, { me: as("member") });
    expect(new Set(member.calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", "/api/v1/orgs/o1/readiness"]),
    );
    expect(document.querySelector('[data-kind="no-access"]')).not.toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("only admins with a current organization can open the wizard during setup", async () => {
    const member = await renderRouteWithCache(installPath("acme-crm"), routes, {
      me: as("member"),
      readiness: NOT_READY,
    });
    expect(new Set(member.calls.map((c) => c.url))).toEqual(
      new Set(["/api/v1/me", "/api/v1/orgs/o1/readiness"]),
    );
    expect(document.querySelector('[data-kind="no-access"]')).not.toBeNull();
    cleanup();
    const none = await renderRouteWithCache(
      installPath(),
      {},
      {
        me: { ...ME, currentOrgId: null },
      },
    );
    expect(none.calls.map((c) => c.url)).toEqual(["/api/v1/me"]);
    cleanup();
    await renderRouteWithCache(installPath(), BOTH_KINDS, { readiness: NOT_READY });
    expect(document.querySelector('[data-template="WizardPage"]')).not.toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe("the wizard prefilled for an agent's pending connector (ruling P4-7)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("starts from the protocol, endpoint and name; a deployment denying custom connectors says so", async () => {
    const w = en.connectors.wizard;
    const routes = {
      ...BOTH_KINDS,
      [PREVIEW]: () =>
        json(403, { error: { code: "catalog.custom_disabled", message: "custom off" } }),
    };
    const calls = stubApi(routes);
    await renderRouteWithCache(
      "/connectors/install?kind=openapi&endpoint=https%3A%2F%2Fdocs.example%2Fspec.json&name=Docs&pending=1",
      routes,
    );
    const user = userEvent.setup();
    expect(
      (screen.getByRole("radio", { name: new RegExp(w.connector.openapi) }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    await clickAction(user, "en", w.next);
    expect(
      (screen.getByRole("textbox", { name: en.connectors.form.nameLabel }) as HTMLInputElement)
        .value,
    ).toBe("Docs");
    expect((screen.getByRole("textbox", { name: w.specUrlLabel }) as HTMLInputElement).value).toBe(
      "https://docs.example/spec.json",
    );
    await clickAction(user, "en", w.next);
    expect(await screen.findByText(w.customDeniedPending)).toBeTruthy();
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/connectors/preview"))).toBe(
      true,
    );
  });
});
