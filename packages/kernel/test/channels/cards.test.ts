import { renderCardAsText } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  answerSummary,
  approvalCard,
  approvalToolName,
  CARD_SUMMARY_MAX,
  callSummary,
  connectUrl,
  gitCardText,
  KEY_ARG_MAX,
  keyArgument,
  maskSecrets,
  networkCardText,
  webBase,
} from "../../src/channels/cards.js";
import {
  busyLockAction,
  closingText,
  deliverBackoff,
  deliverJobId,
  followUpJobId,
  idempotencyKey,
} from "../../src/channels/outbound.js";

describe("IM 卡片内容", () => {
  it("an approval card names the tool like the web: <display name> [<tool>], builtins by name", () => {
    const connector = { id: "c1", name: "CRM", slug: "crm" };
    expect(
      approvalToolName(
        { toolKey: "mcp__crm__delete", toolName: "delete", connector, extension: null },
        "en",
      ),
    ).toBe("CRM [delete]");
    const extension = { name: "todo", displayName: { zh: "待办", en: "Todo" } };
    const ext = {
      toolKey: "plugin__todo__write",
      toolName: "plugin__todo__write",
      connector: null,
      extension,
    };
    expect(approvalToolName(ext, "zh")).toBe("待办 [write]");
    expect(approvalToolName(ext, "en")).toBe("Todo [write]");
    expect(
      approvalToolName(
        { toolKey: "Bash", toolName: "Bash", connector: null, extension: null },
        "zh",
      ),
    ).toBe("Bash");
  });

  it("masks credential-like keys at any depth, by whole words", () => {
    const masked = maskSecrets({
      q: "weather",
      apiKey: "sk-1",
      nested: [{ password: "p", Authorization: "Bearer x", ok: 1 }],
      client_secret: "s",
      access_token: "t",
    });
    expect(masked).toEqual({
      q: "weather",
      apiKey: "***",
      nested: [{ password: "***", Authorization: "***", ok: 1 }],
      client_secret: "***",
      access_token: "***",
    });
    // 只按整词匹配：max_tokens / token_count / keyboard 不是凭据
    expect(
      maskSecrets({
        max_tokens: 5,
        token_count: 2,
        keyboard: "k",
        refreshToken: "r",
        "x-api-key": "a",
      }),
    ).toEqual({
      max_tokens: 5,
      token_count: 2,
      keyboard: "k",
      refreshToken: "***",
      "x-api-key": "***",
    });
  });

  it("the call line: the summary in the card language, else the title and key argument", () => {
    const summary = { zh: "添加市场源 https://x", en: "Add marketplace source https://x" };
    const input = { action: "call", params: { instructions: "the whole prompt" } };
    expect(callSummary({ summary, input }, undefined, "zh")).toBe("添加市场源 https://x");
    expect(callSummary({ summary, input }, undefined, "en")).toBe(
      "Add marketplace source https://x",
    );
    // no summary: the declared title and the first declared key argument present
    const fetchInfo = { title: "Fetch a page", keyArgs: ["url", "prompt"] };
    expect(
      callSummary(
        { summary: null, input: { prompt: "p", url: "https://a.example" } },
        fetchInfo,
        "en",
      ),
    ).toBe("Fetch a page: https://a.example");
    // no title: the key argument alone; no declared key argument: the first string input
    expect(
      callSummary({ summary: null, input: { command: "npm test\nmore" } }, undefined, "en"),
    ).toBe("npm test");
    expect(
      callSummary({ summary: null, input: { n: 1 } }, { title: "Count", keyArgs: [] }, "en"),
    ).toBe("Count");
    expect(callSummary({ summary: null, input: {} }, undefined, "en")).toBe("");
    // never raw JSON, never a credential, redacted by value, cut short
    const line = callSummary(
      {
        summary: null,
        input: { apiKey: "sk-1", description: "d", note: "pre app-secret-1234567 post", n: 2 },
      },
      undefined,
      "en",
      (s) => s.replaceAll("app-secret-1234567", "[REDACTED]"),
    );
    expect(line).toBe("pre [REDACTED] post");
    expect(line).not.toContain("{");
    expect(keyArgument({ token: "t", q: "x".repeat(500) }, ["token"])).toHaveLength(KEY_ARG_MAX);
    expect(keyArgument({ q: 3 }, ["q"])).toBe("3");
    const long = callSummary(
      { summary: { zh: "x".repeat(900), en: "x".repeat(900) }, input },
      undefined,
      "en",
    );
    expect(long).toHaveLength(CARD_SUMMARY_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  it("答案摘要、链接拼接", () => {
    expect(answerSummary({ color: "blue" })).toBe("blue");
    expect(answerSummary({ a: ["x", "y"], b: true })).toBe("x, y; true");
    expect(answerSummary(null)).toBeUndefined();
    expect(webBase("https://cap.example/")).toBe("https://cap.example");
    expect(webBase(undefined)).toBeUndefined();
    expect(connectUrl("https://cap.example", "app 1")).toBe(
      "https://cap.example/account/connections#connector-app%201",
    );
  });

  it("投递任务 id 不含冒号；退避优先用平台给的等待时长", () => {
    expect(deliverJobId("c1", 7)).toBe("deliver-c1-7");
    expect(deliverJobId("c1", 7)).not.toContain(":");
    expect(deliverBackoff(1)).toBe(1000);
    expect(deliverBackoff(3)).toBe(4000);
    expect(deliverBackoff(30)).toBe(60_000);
  });

  it("N1：结束后复核用独立 job id（不会被仍在运行的同 seq 任务去重吞掉）；锁被占时的分支", () => {
    const a = followUpJobId("c1", 6);
    const b = followUpJobId("c1", 6);
    expect(a).not.toBe(deliverJobId("c1", 6));
    expect(a).not.toBe(b);
    expect(a.startsWith("deliver-c1-6-f")).toBe(true);
    expect(a).not.toContain(":");
    // 锁刚被释放（读不到持有者）→ 再取一次；自己上一次尝试 → 推迟；别的任务 → 结束（它结束时会复核）
    expect(busyLockAction(null, "deliver-c1-6.")).toBe("retry");
    expect(busyLockAction("deliver-c1-6.abc", "deliver-c1-6.")).toBe("requeue");
    expect(busyLockAction("deliver-c1-5.abc", "deliver-c1-6.")).toBe("drop");
  });

  it("N2：草稿收尾文本只在失败时加失败说明；中止用「已停止」；其余不改草稿", () => {
    expect(closingText("Part", "failed", "en")).toBe(
      "Part\n\nSorry, something went wrong. Please try again later.",
    );
    expect(closingText(undefined, "failed", "en")).toBe(
      "Sorry, something went wrong. Please try again later.",
    );
    expect(closingText("Part", "loop", "en")).toBe(
      "Part\n\nStopped because the run was repeating without progress.",
    );
    expect(closingText(undefined, "loop", "zh")).toBe("运行重复执行且没有进展，已停止。");
    expect(closingText("Part", "stopped", "en")).toBe("Part\n\nStopped.");
    expect(closingText("  ", "stopped", "zh")).toBe("已停止。");
    expect(closingText("Part", "none", "en")).toBeUndefined();
    expect(closingText(undefined, "none", "en")).toBeUndefined();
  });

  it("N3：幂等键为稳定哈希，32 个 [A-Za-z0-9_-] 字符", () => {
    const k1 = idempotencyKey("conversation-0123-4567-89ab-cdef-42");
    expect(k1).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(idempotencyKey("conversation-0123-4567-89ab-cdef-42")).toBe(k1);
    expect(idempotencyKey("conversation-0123-4567-89ab-cdef-43")).not.toBe(k1);
  });
});

describe("a Platform confirmation card", () => {
  const view = {
    id: "ap1",
    toolKey: "Platform:marketplaces.add",
    toolName: "Platform",
    connector: null,
    extension: null,
    agent: { id: "ag1", name: "Helper" },
    input: { action: "call", operation: "marketplaces.add", params: { url: "https://x" } },
    summary: { zh: "添加市场源 https://x", en: "Add marketplace source https://x" },
    scopes: ["once"],
    requestedFor: "a1",
    expiresAt: "2026-11-07T12:00:00.000Z",
    status: "pending",
    decidedBy: null,
    denyReason: null,
    conversationPath: "/chat/c1",
  };
  const deps = (v: object) =>
    ({
      db: {} as never,
      approvals: { describe: async () => v },
      registry: {
        builtinSpecs: () => [
          { name: "Bash", description: "", inputSchema: {}, title: "Run", keyArgs: ["command"] },
        ],
        extensionToolSpecs: () => [],
      },
    }) as never;

  it("labels direct approval cards in the channel locale", async () => {
    const direct = deps({ ...view, agent: null });
    const zh = await approvalCard(direct, "ap1", "https://cap.example", "zh");
    const en = await approvalCard(direct, "ap1", "https://cap.example", "en");
    expect(zh?.agentName).toBe("直接聊");
    expect(en?.agentName).toBe("Direct chat");
  });

  it("names the operation, leads with the summary in the card language and offers only once", async () => {
    const zh = await approvalCard(deps(view), "ap1", "https://cap.example", "zh");
    expect(zh).toMatchObject({
      toolName: "Platform [marketplaces.add]",
      scopes: ["once"],
    });
    // the summary only: the raw call input (with the whole prompt) never reaches the IM
    expect(zh?.inputPreview).toBe("添加市场源 https://x");
    const en = await approvalCard(deps(view), "ap1", "https://cap.example", "en");
    expect(en?.inputPreview).toBe("Add marketplace source https://x");
  });

  it("a file call lists the file as text: name, size and the first 12 hex of the sha256", async () => {
    const sha256 = "0123456789abcdef".repeat(4);
    const withFile = {
      ...view,
      file: { name: "crm.tgz", size: 1536, sha256, contentType: "application/gzip" },
    };
    const zh = await approvalCard(deps(withFile), "ap1", "https://cap.example", "zh");
    expect(zh?.inputPreview).toBe(
      "添加市场源 https://x\n文件：crm.tgz（1.5 KB，sha256 0123456789ab）",
    );
    const en = await approvalCard(deps(withFile), "ap1", "https://cap.example", "en");
    expect(en?.inputPreview).toBe(
      "Add marketplace source https://x\nFile: crm.tgz (1.5 KB, sha256 0123456789ab)",
    );
    // a name cannot add lines or break out of the code span
    const evil = { ...withFile, file: { ...withFile.file, name: "a`\nb.tgz", size: 12 } };
    const card = await approvalCard(deps(evil), "ap1", "https://cap.example", "en");
    expect(card?.inputPreview).toContain("File: a b.tgz (12 B,");
    expect(card?.inputPreview.split("\n")).toHaveLength(2);
  });

  it("a call without a summary shows the tool title and key argument, and the approval's scopes", async () => {
    const plain = {
      ...view,
      orgId: "o1",
      toolKey: "Bash",
      summary: null,
      input: { description: "run the tests", command: "pnpm test", timeout: 5 },
      scopes: ["once", "session", "always"],
    };
    const card = await approvalCard(deps(plain), "ap1", "https://cap.example", "en");
    expect(card?.scopes).toEqual(["once", "session", "always"]);
    expect(card?.inputPreview).toBe("Run: pnpm test");
  });
});

describe("a network ask card (network ask-to-allow spec §6.4, §6.5)", () => {
  const view = {
    id: "na1",
    orgId: "o1",
    kind: "network",
    detail: {
      deviceId: "d1",
      hosts: [
        { host: "files.slack.com", port: 443 },
        { host: "slack-edge.com", port: 443 },
        { host: "files.slack.com", port: 80 },
      ],
      command: `curl -H 'X-Token: s3cr3t' https://files.slack.com/${"x".repeat(400)}`,
      description: "Download the file",
      appliesAt: "next-command" as const,
    },
    toolKey: "Bash",
    toolName: "Bash",
    connector: null,
    extension: null,
    agent: { id: "ag1", name: "Helper" },
    input: {},
    summary: null,
    scopes: ["once", "always"],
    requestedFor: "a1",
    expiresAt: "2026-11-13T12:00:00.000Z",
    status: "pending",
    decidedBy: null,
    denyReason: null,
    conversationPath: "/chat/c1",
  };
  const deps = (v: object) =>
    ({
      db: {} as never,
      approvals: { describe: async () => v },
      registry: {
        builtinSpecs: () => {
          throw new Error("a network ask needs no tool display");
        },
        extensionToolSpecs: () => [],
      },
    }) as never;
  const redact = (s: string) => s.replaceAll("s3cr3t", "***");

  it("never renders a private command in an outbound network preview", () => {
    const detail = {
      kind: "command" as const,
      class: "private" as const,
      hosts: [{ host: "db.test:8443", port: 8443 }],
      command: "curl db.test:8443 --data PRIVATE_BODY",
    };
    expect(networkCardText(detail, "en").inputPreview).toBe("db.test:8443");
  });

  it("titles one host by name and several by number, in zh and en", () => {
    const one = { hosts: [{ host: "files.slack.com", port: 443 }], command: "curl x" };
    expect(networkCardText(one, "zh").title).toBe("智能体想访问 files.slack.com，允许吗？");
    expect(networkCardText(one, "en").title).toBe(
      "The agent wants to reach files.slack.com. Allow?",
    );
    expect(networkCardText(view.detail, "zh").title).toBe("智能体想访问 2 个域名，允许吗？");
    expect(networkCardText(view.detail, "en").title).toBe(
      "The agent wants to reach 2 domains. Allow?",
    );
    // one host: the preview has no line about deciding for all of them
    expect(networkCardText(one, "en").inputPreview).toBe("files.slack.com\n\ncurl x");
  });

  // browser use spec §7.1: a device service's ask names the agent's browser, the page when known
  // and that open network mode stops the asks
  it("a device service's card: the browser title, the page and the open-network note", () => {
    const svc = {
      kind: "service" as const,
      hosts: ["example.org"],
      url: "https://example.org/s3cr3t",
      appliesAt: "next-use" as const,
    };
    expect(networkCardText(svc, "zh").title).toBe("智能体的浏览器想访问 example.org");
    const en = networkCardText(svc, "en", redact, ["always"]);
    expect(en.title).toBe("The agent's browser wants to reach example.org");
    expect(en.inputPreview).toBe(
      [
        "example.org",
        "",
        "https://example.org/***",
        "",
        "Add to this device's list: Applies the next time the device is used",
        "",
        "Open network mode stops these asks",
      ].join("\n"),
    );
    expect(networkCardText({ ...svc, url: null }, "zh").inputPreview).toBe(
      "example.org\n\n开放网络模式下不会再询问",
    );
  });

  // browser loopback port grants: the extension's tool asked, not a shell command
  it("a loopback port card names the extension's tool, the port and the session choice", async () => {
    const loopback = {
      ...view,
      detail: {
        kind: "loopback" as const,
        deviceId: "d1",
        service: "browser.daemon",
        url: "http://127.0.0.1:3999/",
        port: 3999,
        database: false,
        attempt: 1,
      },
      toolKey: "plugin__browser__navigate",
      toolName: "navigate",
      extension: { name: "browser", displayName: { zh: "浏览器", en: "Browser" } },
      scopes: ["session"],
    };
    const en = await approvalCard(deps(loopback), "na1", "https://cap.example", "en");
    expect(en).toMatchObject({
      title: "Allow the browser to reach port 3999 on this device?",
      toolName: "Browser [navigate]",
      inputPreview: "http://127.0.0.1:3999/",
      scopes: ["session"],
      scopeLabels: { session: "Allow for this conversation" },
    });
  });

  it("the card: Bash, the hosts, the clipped redacted command, the all-hosts line, both scopes and when the list applies", async () => {
    const zh = await approvalCard(deps(view), "na1", "https://cap.example", "zh", redact);
    expect(zh).toMatchObject({
      kind: "approval",
      title: "智能体想访问 2 个域名，允许吗？",
      toolName: "Bash",
      // a per-operation device whose own list takes the hosts offers both
      scopes: ["once", "always"],
      scopeLabels: { once: "这次允许", always: "加入此设备的列表" },
      state: "pending",
      webUrl: "https://cap.example/chat/c1",
    });
    const lines = zh?.inputPreview.split("\n") ?? [];
    expect(lines[0]).toBe("files.slack.com");
    expect(lines[1]).toBe("slack-edge.com");
    const command = lines[3] as string;
    expect(command).toHaveLength(CARD_SUMMARY_MAX);
    expect(command.endsWith("…")).toBe(true);
    expect(command).toContain("X-Token: ***");
    expect(zh?.inputPreview).not.toContain("s3cr3t");
    expect(lines.at(-3)).toBe("这个决定对以上所有域名生效");
    // when "add to this device's list" takes effect, under the rest
    expect(lines.at(-1)).toBe("加入此设备的列表：从下一条命令起生效");
    // the description stays on the web
    expect(zh?.inputPreview).not.toContain("Download the file");
    const en = await approvalCard(deps(view), "na1", "https://cap.example", "en", redact);
    expect(en?.scopeLabels).toEqual({
      once: "Allow this time",
      always: "Add to this device's list",
    });
    expect(en?.inputPreview.split("\n").slice(-3)).toEqual([
      "This decision applies to all the domains above",
      "",
      "Add to this device's list: Applies from the next command",
    ]);
  });

  it("a network card labels always as add to this device's list, with the applies line", async () => {
    const listOnlyAsk = {
      ...view,
      scopes: ["always"],
      detail: { ...view.detail, appliesAt: "files-reset" },
    };
    const card = await approvalCard(deps(listOnlyAsk), listOnlyAsk.id, "https://cap.example", "zh");
    expect(card?.scopes).toEqual(["always"]);
    expect(card?.scopeLabels?.always).toBe("加入此设备的列表");
    expect(card?.scopeLabels).not.toHaveProperty("once");
    expect(card?.inputPreview.split("\n").at(-1)).toBe("加入此设备的列表：重建文件后生效");
    const en = await approvalCard(deps(listOnlyAsk), listOnlyAsk.id, "https://cap.example", "en");
    expect(en?.inputPreview.split("\n").at(-1)).toBe(
      "Add to this device's list: Applies after the files are rebuilt",
    );
    const nextUse = { ...listOnlyAsk, detail: { ...view.detail, appliesAt: "next-use" } };
    const zh = await approvalCard(deps(nextUse), "na1", "https://cap.example", "zh");
    expect(zh?.inputPreview.split("\n").at(-1)).toBe("加入此设备的列表：下次使用这台设备时生效");
  });

  it("an ask the device takes only once labels only once; skipped is a state", async () => {
    const card = await approvalCard(
      deps({ ...view, scopes: ["once"], status: "skipped", decidedBy: null }),
      "na1",
      "https://cap.example",
      "en",
    );
    expect(card).toMatchObject({ scopes: ["once"], state: "skipped" });
    expect(card?.scopeLabels).toEqual({ once: "Allow this time" });
    // nothing to add to the device's list: no applies line
    expect(card?.inputPreview).not.toContain("Applies");
  });

  it("the text fallback carries the title, the hosts and the scope labels", async () => {
    const card = await approvalCard(deps(view), "na1", "https://cap.example", "en", redact);
    const text = renderCardAsText(card as NonNullable<typeof card>, "en");
    expect(text).toContain("The agent wants to reach 2 domains. Allow?");
    expect(text).toContain("files.slack.com");
    expect(text).toContain("This decision applies to all the domains above");
    expect(text).toContain("Allow this time");
    expect(text).toContain("Add to this device's list");
    expect(text).not.toContain("Always allow");
    const zh = await approvalCard(deps(view), "na1", "https://cap.example", "zh", redact);
    const zhText = renderCardAsText(zh as NonNullable<typeof zh>, "zh");
    expect(zhText).toContain("这次允许");
    expect(zhText).toContain("加入此设备的列表");
    expect(zhText).not.toContain("一直允许");
  });
});

describe("a git push ask card (sandbox git credentials spec §7)", () => {
  const view = {
    id: "ga1",
    kind: "git",
    detail: null,
    git: {
      host: "github.com",
      repo: "acme/app",
      refs: ["refs/heads/feat/x", "refs/tags/v1"],
      command: "git push https://x-access-token:s3cr3t@github.com/acme/app feat/x",
    },
    toolKey: "Bash",
    toolName: "Bash",
    connector: { id: "c1", name: "GitHub", slug: "github" },
    extension: null,
    agent: { id: "ag1", name: "Helper" },
    input: {},
    summary: null,
    scopes: ["once", "always"],
    requestedFor: "a1",
    expiresAt: "2026-11-13T12:00:00.000Z",
    status: "pending",
    decidedBy: null,
    denyReason: null,
    conversationPath: "/chat/c1",
  };
  const deps = (v: object) =>
    ({
      db: {} as never,
      approvals: { describe: async () => v },
      registry: {
        builtinSpecs: () => {
          throw new Error("a git ask needs no tool display");
        },
        extensionToolSpecs: () => [],
      },
    }) as never;
  const redact = (s: string) => s.replaceAll("s3cr3t", "***");

  it("names the repository, the refs and the redacted command; labels its scopes", async () => {
    expect(gitCardText(view.git, "zh").title).toBe("智能体想推送到 acme/app，允许吗？");
    const en = await approvalCard(deps(view), "ga1", "https://cap.example", "en", redact);
    expect(en).toMatchObject({
      kind: "approval",
      title: "The agent wants to push to acme/app. Allow?",
      toolName: "Bash",
      scopes: ["once", "always"],
      scopeLabels: { once: "Allow this time", always: "Always allow this repository" },
    });
    expect(en?.inputPreview.split("\n")).toEqual([
      "github.com/acme/app",
      "feat/x, refs/tags/v1",
      "",
      "git push https://x-access-token:***@github.com/acme/app feat/x",
    ]);
    // an org connector's ask offers once only, and labels only that
    const zh = await approvalCard(deps({ ...view, scopes: ["once"] }), "ga1", "https://x", "zh");
    expect(zh?.scopeLabels).toEqual({ once: "这次允许" });
  });
});
