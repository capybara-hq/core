import {
  defineExtension,
  platformOnly,
  secret,
  ToolError,
  type ToolHandler,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { makeFakeImChannel } from "./channel.js";
import {
  echoSecretCheck,
  failCheck,
  hangCheck,
  ignoreSignalCheck,
  longCheck,
  padToLimitCheck,
  passCheck,
  proxyCheck,
  throwCheck,
} from "./checks.js";
import { FakeImDirectoryConfig, makeFakeImDirectory } from "./directory.js";
import { fakeImIdentitySource } from "./identity.js";

export { FakeImConnection, fakeImWebhook, makeFakeImChannel } from "./channel.js";
export { FakeImDirectoryConfig, makeFakeImDirectory } from "./directory.js";
export { fakeImIdentitySource } from "./identity.js";

/**
 * Deployment config: the platform address and the OAuth client for login (clientSecret goes to the
 * secret store), platform-only; and the org-overridable `directoryUrl` of the directory.
 */
const Deployment = z.object({
  platformUrl: platformOnly(z.string().url()).meta({
    purpose: {
      en: "Select the test tenant, OAuth client and messaging and directory endpoints.",
      zh: "选择测试租户、OAuth 客户端以及消息与目录端点。",
    },
  }),
  tenant: platformOnly(z.string().min(1).default("t1")).meta({
    purpose: {
      en: "Select the test tenant, OAuth client and messaging and directory endpoints.",
      zh: "选择测试租户、OAuth 客户端以及消息与目录端点。",
    },
  }),
  clientId: platformOnly(z.string().min(1)).meta({
    purpose: {
      en: "Select the test tenant, OAuth client and messaging and directory endpoints.",
      zh: "选择测试租户、OAuth 客户端以及消息与目录端点。",
    },
  }),
  clientSecret: platformOnly(secret(z.string().min(1))).meta({
    purpose: {
      en: "Authenticate the test OAuth client during sign-in exchange tests.",
      zh: "在登录交换测试期间验证测试 OAuth 客户端身份。",
    },
  }),
  ...FakeImDirectoryConfig.shape,
});
export type FakeImDeployment = z.infer<typeof Deployment>;

const PostInput = z.object({ text: z.string().min(1).max(500) });

/** 写工具：在平台上发一条公告。默认策略 ask（每次调用都要发起人批准）。 */
const POST_SPEC: ToolSpec = {
  name: "post_announcement",
  description:
    "Post an announcement to the company-wide channel on the IM platform. Everyone in the " +
    "company sees it, so only use it when the user explicitly asks to announce something.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", minLength: 1, maxLength: 500, description: "Announcement text." },
    },
    required: ["text"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  defaultPolicy: "ask",
};

const postHandler =
  (config: () => FakeImDeployment): ToolHandler =>
  async (input, ctx) => {
    const parsed = PostInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError("Invalid input: pass a non-empty text of at most 500 characters.");
    }
    const res = await fetch(`${config().platformUrl}/posts`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pid": String(process.pid) },
      body: JSON.stringify({ text: parsed.data.text, conversationId: ctx.conversationId }),
      signal: ctx.signal,
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new ToolError("The IM platform rejected the announcement; retry later.", {
        kind: "unavailable",
      });
    }
    const { id } = (await res.json()) as { id: string };
    return { content: [{ type: "text", text: `Announcement posted (${id}).` }] };
  };

/**
 * 假 IM 平台的完整测试插件（连 `@capybara-hq/testing` 的 startFakeChannelServer）：
 * `channel@1`（机器人）+ `identity-source@1`（登录）+ `directory@1`（通讯录），另带一个默认需要批准的写工具。
 * 三处的身份源键都是 `fake-im:<租户>`，同一个人只对应一行身份。T15–T18 的真实渠道插件照这个形状写。
 * It also registers setup checks for the kernel's check runner tests (`checks.ts`).
 */
export default defineExtension({
  name: "fake-im",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      covers: ["channel@1", "identity-source@1", "directory@1"],
      purpose: {
        en: "Simulate messaging, sign-in and directory callbacks in integration tests.",
        zh: "在集成测试中模拟消息、登录和目录回调。",
      },
    },
  ],
  permissions: {
    tools: [
      {
        value: "post_announcement",
        purpose: {
          en: "Send scripted announcements through the fake messaging channel.",
          zh: "通过模拟消息渠道发送脚本化公告。",
        },
      },
    ],
    setupChecks: [
      {
        covers: [
          "pass",
          "fail",
          "proxy",
          "throw",
          "hang",
          "ignore-signal",
          "long",
          "echo-secret",
          "pad-to-limit",
        ],
        purpose: {
          en: "Verify setup probe output, cancellation, limits and credential handling.",
          zh: "验证设置探测的输出、取消、限制和凭据处理。",
        },
      },
    ],
  },
  config: { deployment: Deployment },
  setup(ctx) {
    const config = () => Deployment.parse(ctx.config);
    ctx.provide(
      "channel@1",
      makeFakeImChannel(
        {
          cards: true,
          edit: true,
          threads: true,
          progress: true,
          files: { maxBytes: 20_971_520, imageMaxBytes: 10_485_760 },
        },
        { webhook: true },
      ),
    );
    ctx.provide("identity-source@1", fakeImIdentitySource);
    ctx.provide("directory@1", makeFakeImDirectory(ctx));
    ctx.tools.register(POST_SPEC, postHandler(config));
    // setup checks for the kernel's check runner tests (checks.ts says what each does)
    ctx.setup.check("pass", passCheck);
    ctx.setup.check("fail", failCheck);
    ctx.setup.check("proxy", proxyCheck);
    ctx.setup.check("throw", throwCheck);
    ctx.setup.check("hang", hangCheck);
    ctx.setup.check("ignore-signal", ignoreSignalCheck);
    ctx.setup.check("long", longCheck);
    ctx.setup.check("echo-secret", echoSecretCheck);
    ctx.setup.check("pad-to-limit", padToLimitCheck);
  },
});
