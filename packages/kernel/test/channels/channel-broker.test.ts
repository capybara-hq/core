import { createHmac } from "node:crypto";
import { inspect } from "node:util";
import {
  type ChannelCredentialDeclaration,
  type ChannelWebhookRequest,
  LARK_SOCKET_PROFILE,
  SLACK_SOCKET_PROFILE,
} from "@capybara-hq/plugin-sdk";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { describe, expect, it, vi } from "vitest";
import {
  authenticate,
  bindChannelConfig,
  brokeredChannel,
  channelAuthority,
  channelSchema,
  slackDestination,
} from "../../src/channels/broker.js";
import { decode, encode } from "../../src/channels/lark-codec.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import { withoutSecrets } from "../../src/config/fields.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createExtensionNet } from "../../src/ctx/net.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { isolatedDeploymentSchema } from "../../src/extensions/isolated/admission.js";
import { projectProviderConfig } from "../../src/extensions/isolated/codecs/provider-config.js";
import { channelFixtureFor } from "../../src/extensions/isolation-test-seam.js";
import { KERNEL_CHANNEL_FIXTURE, KERNEL_FIXTURE_TRUST } from "../../src/lifecycle/tokens.js";
import * as proxy from "../../src/net/proxy.js";
import { receiveMultipart } from "./multipart-receiver.js";

const purpose = { zh: "测试", en: "Test" };
const declarations: ChannelCredentialDeclaration[] = [
  { scheme: "slack-bot", operation: "channel.verify", purpose },
  { scheme: "slack-signature", operation: "channel.webhook", purpose },
  { scheme: "slack-socket", operation: "channel.connect", profile: SLACK_SOCKET_PROFILE, purpose },
];
const secret = { type: "string", "x-secret": true };
const schema = {
  type: "object",
  properties: { botToken: secret, signingSecret: secret, appToken: secret },
  required: ["botToken"],
};
const config = {
  botToken: "xoxb-hidden",
  signingSecret: "hidden-signature",
  appToken: "xapp-hidden",
};
it("accepts only the reviewed Slack socket family and port", () => {
  for (const host of ["wss-primary", "wss-backup", "wss-123"])
    expect(slackDestination(`wss://${host}.slack.com/link?ticket=one`).hostname).toBe(
      `${host}.slack.com`,
    );
  for (const target of [
    "ws://wss-primary.slack.com",
    "wss://user@wss-primary.slack.com",
    "wss://wss-primary.slack.com:444",
    "wss://wss-123.slack.com.bad",
    "wss://wss-primary.slack.com/#fragment",
    "wss://open.larksuite.com",
  ])
    expect(() => slackDestination(target)).toThrow();
});
it("checks connection marks and named token formats in the host", () => {
  expect(channelSchema(schema, declarations).safeParse(config).success).toBe(true);
  expect(
    channelSchema(schema, declarations).safeParse({ ...config, botToken: "bad" }).success,
  ).toBe(false);
  expect(() =>
    channelSchema({ ...schema, properties: { ...schema.properties, other: secret } }, declarations),
  ).toThrow();
});
it("authenticates original bytes and removes credential material before dispatch", () => {
  const body = Buffer.from(
    JSON.stringify({ event: { token: "secret", response_url: "signed", text: "hi" } }),
  );
  const signature = createHmac("sha256", config.signingSecret)
    .update("v0:100:")
    .update(body)
    .digest("hex");
  const req = {
    method: "POST" as const,
    headers: {
      "x-slack-request-timestamp": "100",
      "x-slack-signature": `v0=${signature}`,
      authorization: "hidden",
    },
    body,
    receivedAt: 100000,
  };
  const verified = authenticate("slack-signature", config, req);
  if (!("body" in verified)) throw new Error("not verified");
  expect(verified.headers).toEqual({ "content-type": "application/json" });
  expect(JSON.parse(Buffer.from(verified.body).toString())).toEqual({ event: { text: "hi" } });
  for (const changed of [
    { ...req, body: Buffer.from("{}") },
    { ...req, receivedAt: 401000 },
  ])
    expect(authenticate("slack-signature", config, changed)).toEqual({
      kind: "reject",
      status: 401,
    });
  expect(authenticate("telegram-secret-header", { webhookSecret: "test" }, req)).toMatchObject({
    kind: "reject",
  });
  expect(authenticate("lark-event", { verificationToken: "test" }, req)).toMatchObject({
    kind: "reject",
  });
});
it("binds a credential to the method, destination, live grant and invocation", async () => {
  const grant = new AbortController(),
    fetch = vi.fn(async () => Response.json({ ok: true, user_id: "U123" }));
  const authority = channelAuthority({
    declarations,
    net: { fetch },
    deployment: { apiUrl: "https://slack.com/api/" },
    network: ["slack.com"],
    grant: async () => grant.signal,
    org: "org-a",
    signal: new AbortController().signal,
    operation: "channel.verify",
    config,
  });
  expect(JSON.stringify(authority.broker)).not.toContain("hidden");
  await expect(
    authority.broker.request({ platform: "slack", method: "chat.postMessage" }),
  ).rejects.toThrow();
  await expect(authority.broker.openSocket()).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await authority.broker.request({ platform: "slack", method: "auth.test" });
  expect(fetch).toHaveBeenCalledTimes(1);
  grant.abort();
  await expect(
    authority.broker.request({ platform: "slack", method: "auth.test" }),
  ).rejects.toThrow();
  authority.close();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("projects verified Telegram and Lark webhooks and handles the Lark challenge in the host", () => {
  const req = {
    method: "POST" as const,
    receivedAt: 10000,
    headers: { "x-telegram-bot-api-secret-token": "tg" },
    body: Buffer.from('{"update_id":5}'),
  };
  const telegram = authenticate("telegram-secret-header", { webhookSecret: "tg" }, req);
  expect(telegram).toMatchObject({ headers: { "content-type": "application/json" } });
  expect(JSON.stringify(telegram)).not.toContain("tg");
  const lark = (body: unknown) =>
    authenticate(
      "lark-event",
      { verificationToken: "verified" },
      { ...req, body: Buffer.from(JSON.stringify(body)) },
    );
  expect(lark({ type: "url_verification", token: "verified", challenge: "hi" })).toMatchObject({
    kind: "respond",
    response: { body: '{"challenge":"hi"}' },
  });
  const event = lark({ header: { token: "verified", event_id: "1" } });
  if (!("body" in event)) throw new Error("rejected");
  expect(JSON.parse(Buffer.from(event.body).toString())).toEqual({ header: { event_id: "1" } });
  expect(lark({ header: { token: "verified" }, echo: "verified" })).toMatchObject({
    kind: "reject",
  });
  expect(
    lark({ type: "url_verification", token: "verified", challenge: "verified" }),
  ).toMatchObject({ kind: "reject" });
  expect(lark({ header: { token: "wrong" } })).toEqual({ kind: "reject", status: 401 });
});

it("keeps discovery tickets host-only and refuses reflected secrets", async () => {
  const grant = new AbortController();
  const fetch = vi.fn(async () =>
    Response.json({ ok: true, url: "wss://wss-primary.slack.com/t?ticket=hidden" }),
  );
  const websocket = vi.fn(
    async () =>
      ({
        url: "secret",
        addEventListener: vi.fn(),
        close: vi.fn(),
      }) as unknown as import("@capybara-hq/plugin-sdk").ExtensionWebSocket,
  );
  const env = {
    declarations,
    net: { fetch, websocket },
    deployment: { apiUrl: "https://slack.com/api/" },
    network: ["slack.com"],
    grant: async () => grant.signal,
    org: "org-a",
    signal: new AbortController().signal,
    config,
  };
  const a = channelAuthority({ ...env, operation: "channel.connect" });
  const opened = await a.broker.openSocket();
  expect(opened.socket.url).toEqual("wss://wss-primary.slack.com");
  expect(websocket).toHaveBeenCalledWith(
    "wss://wss-primary.slack.com/t?ticket=hidden",
    expect.objectContaining({ redirect: "error" }),
    undefined,
    expect.any(AbortSignal),
    "slack-v1",
  );
  a.close();
  const b = channelAuthority({ ...env, operation: "channel.verify" });
  fetch.mockImplementationOnce(async () => Response.json({ ok: true, value: config.botToken }));
  await expect(b.broker.request({ platform: "slack", method: "auth.test" })).rejects.toThrow(
    "Channel operation refused",
  );
  b.close();
});

it("keeps the packed secret marks and scopes a projected version to one org and connection", async () => {
  let org = "org-a";
  const signal = new AbortController().signal;
  const wrapped = brokeredChannel(
    {
      features: { threads: false, cards: false, edit: false },
      connectionSchema: channelSchema(schema, declarations),
      async verify(args) {
        expect(args.config).toEqual({});
        return { botUserId: "bot", tenantId: "tenant", botName: args.broker?.configVersion ?? "" };
      },
      connect: vi.fn(),
      send: vi.fn(),
      update: vi.fn(),
    },
    {
      declarations,
      net: { fetch: vi.fn() },
      network: [],
      deployment: () => ({}),
      org: () => org,
      version: (value) => createHmac("sha256", "test").update(JSON.stringify(value)).digest("hex"),
      grant: async () => signal,
    },
  );
  async function version(id: string, botToken = config.botToken) {
    const saved = { ...config, botToken };
    bindChannelConfig(saved, id);
    return (await wrapped.verify({ config: saved, signal })).botName;
  }
  const first = await version("one");
  expect(first).toHaveLength(64);
  expect(await version("one")).toBe(first);
  expect(await version("two")).not.toBe(first);
  expect(await version("one", "xoxb-rotated")).not.toBe(first);
  org = "org-b";
  expect(await version("one")).not.toBe(first);
});

describe("Telegram webhook identity", () => {
  const api = { platform: "telegram", method: "getMe" } as const;
  const incoming = {
    method: "POST" as const,
    headers: { "x-telegram-bot-api-secret-token": "signed" },
    body: Buffer.from('{"update_id":1}'),
    receivedAt: 1000,
  };
  function fixture(
    operation:
      | "channel.verify"
      | "channel.connect"
      | "channel.webhook"
      | "channel.send"
      | "channel.sendFile"
      | "channel.update" = "channel.webhook",
    apiUrl = "https://api.telegram.org",
    botToken = "42:fixture",
  ) {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ ok: true, result: { id: 42, username: "bot" } }),
    );
    const granted = new AbortController().signal;
    const auth = channelAuthority({
      declarations: [
        { scheme: "telegram-bot", operation, purpose },
        { scheme: "telegram-secret-header", operation: "channel.webhook", purpose },
      ],
      network: ["api.telegram.org"],
      net: { fetch },
      deployment: { apiUrl },
      grant: async () => granted,
      config: { botToken, webhookSecret: "signed" },
      org: "org",
      signal: new AbortController().signal,
      operation,
    });
    return { ...auth, fetch };
  }
  it.each([
    "channel.verify",
    "channel.connect",
    "channel.webhook",
    "channel.send",
    "channel.update",
    "channel.sendFile",
  ] as const)("provides only the public bot ID for %s", (operation) => {
    const a = fixture(operation, undefined, "9007199254740993:secret_SENTINEL-x");
    try {
      expect(a.broker.identity).toEqual({ botId: "9007199254740993" });
      expect(a.projection).toEqual({});
      expect(JSON.stringify([a.projection, a.broker])).not.toContain("secret_SENTINEL-x");
      expect(a.fetch).not.toHaveBeenCalled();
    } finally {
      a.close();
    }
  });
  it.each([1, 20, 21])(
    "bounds the bot ID at schema and broker entry (%i digits)",
    async (digits) => {
      const id = "9".repeat(digits);
      const botToken = id + ":secret_SENTINEL-x";
      const schema = channelSchema(
        { type: "object", properties: { botToken: secret }, required: ["botToken"] },
        [{ scheme: "telegram-bot", operation: "channel.verify", purpose }],
      );
      const a = fixture("channel.verify", undefined, botToken);
      try {
        expect.soft(schema.safeParse({ botToken }).success).toBe(digits <= 20);
        expect.soft(a.broker.identity).toEqual(digits <= 20 ? { botId: id } : undefined);
        if (digits > 20) {
          await expect(a.broker.request(api)).rejects.toThrow("Channel operation refused");
          expect(a.fetch).not.toHaveBeenCalled();
        }
      } finally {
        a.close();
      }
    },
  );
  it.each([
    "abc:secret_SENTINEL-x",
    "42:",
    "42:bad:extra",
    "42:bad/path",
    "42",
    ":secret_SENTINEL-x",
  ])("refuses malformed Telegram credentials without exposing an identity (%#)", async (token) => {
    const a = fixture("channel.verify", undefined, token);
    try {
      expect(a.broker.identity).toBeUndefined();
      await expect(a.broker.request(api)).rejects.toThrow("Channel operation refused");
      expect(a.fetch).not.toHaveBeenCalled();
    } finally {
      a.close();
    }
  });
  it("refuses a secret suffix reflected by the API or webhook", async () => {
    const suffix = "secret_SENTINEL-x";
    const a = fixture("channel.webhook", undefined, "42:" + suffix);
    try {
      expect(
        await a.webhook({ ...incoming, body: Buffer.from(JSON.stringify({ text: suffix })) }),
      ).toMatchObject({ kind: "reject" });
      await a.webhook(incoming);
      a.fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { text: suffix } }));
      await expect(a.broker.request(api)).rejects.toThrow("Channel operation refused");
    } finally {
      a.close();
    }
  });
  it("permits a bodyless POST to the host-selected getMe path only after verification", async () => {
    const a = fixture();
    try {
      expect(await a.webhook(incoming)).toHaveProperty("body");
      const result = await a.broker.request(api);
      expect(await result.json()).toEqual({ ok: true, result: { id: 42, username: "bot" } });
      await expect(a.broker.request(api)).rejects.toThrow();
      expect(a.fetch).toHaveBeenCalledExactlyOnceWith(
        "https://api.telegram.org/bot42:fixture/getMe",
        expect.objectContaining({ method: "POST", redirect: "error" }),
        { orgId: "org" },
      );
      expect(a.fetch.mock.calls[0]?.[1]).not.toHaveProperty("body");
      expect(JSON.stringify(a.broker)).not.toContain("42:fixture");
    } finally {
      a.close();
    }
  });
  it("keeps a token-bearing Telegram transport error out of logs and the webhook reply", async () => {
    const a = fixture();
    const logs = [
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "log").mockImplementation(() => {}),
    ];
    try {
      await a.webhook(incoming);
      a.fetch.mockImplementationOnce(async (url) => {
        throw new Error(url);
      });
      const error = await a.broker.request(api).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toBe("Error: Channel operation refused");
      expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain("42:fixture");
    } finally {
      for (const log of logs) log.mockRestore();
      a.close();
    }
  });
  it.each(["success", "transport failure", "refused"] as const)(
    "keeps the getMe token out of logs and errors on %s",
    async (outcome) => {
      const sentinel = "secret_SENTINEL-x";
      const logs = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {}),
      );
      const a = fixture("channel.webhook", undefined, "42:" + sentinel);
      try {
        if (outcome !== "refused") await a.webhook(incoming);
        if (outcome === "transport failure")
          a.fetch.mockImplementationOnce(async (url) => {
            throw new Error("transport failure", { cause: new Error(url) });
          });
        const errors: unknown[] = [];
        const attempt = () =>
          a.broker.request(api).catch((error: unknown) => {
            errors.push(error);
          });
        const result = await attempt();
        if (outcome === "success") {
          expect(await result?.json()).toEqual({ ok: true, result: { id: 42, username: "bot" } });
          expect(errors).toHaveLength(0);
        } else {
          expect(result).toBeUndefined();
          expect(errors).toHaveLength(1);
        }
        // A failed lookup consumes the same single-use permission as a successful one.
        expect(await attempt()).toBeUndefined();
        expect(errors).toHaveLength(outcome === "success" ? 1 : 2);
        for (const error of errors) {
          expect(error).toBeInstanceOf(Error);
          expect(inspect(error, { depth: null })).not.toContain(sentinel);
        }
        expect(a.fetch).toHaveBeenCalledTimes(outcome === "refused" ? 0 : 1);
        if (outcome !== "refused") expect(a.fetch.mock.calls[0]?.[0]).toContain(sentinel);
        expect(
          inspect(
            logs.map((log) => log.mock.calls),
            { depth: null, maxArrayLength: null, maxStringLength: null },
          ),
        ).not.toContain(sentinel);
      } finally {
        a.close();
        for (const log of logs) log.mockRestore();
      }
    },
  );
  it("rejects a prefixed Bot API path", async () => {
    const a = fixture("channel.webhook", "https://api.telegram.org/extra");
    try {
      await a.webhook(incoming);
      await expect(a.broker.request(api)).rejects.toThrow();
      expect(a.fetch).not.toHaveBeenCalled();
    } finally {
      a.close();
    }
  });
  it.each(["before", "failed"] as const)("refuses getMe with %s authentication", async (when) => {
    const a = fixture();
    try {
      if (when === "failed")
        expect(await a.webhook({ ...incoming, headers: {} })).toMatchObject({ kind: "reject" });
      await expect(a.broker.request(api)).rejects.toThrow();
      expect(a.fetch).not.toHaveBeenCalled();
    } finally {
      a.close();
    }
  });
  it.each(["channel.send", "channel.update", "channel.sendFile"] as const)(
    "refuses getMe from %s",
    async (operation) => {
      const a = fixture(operation);
      try {
        await expect(a.broker.request(api)).rejects.toThrow();
        expect(a.fetch).not.toHaveBeenCalled();
      } finally {
        a.close();
      }
    },
  );
  it.each([
    [{ method: "getUpdates" }, undefined],
    [{ method: "getMe?x=1" }, undefined],
    [{ method: "../getMe" }, undefined],
    [{ path: "/getUpdates" }, undefined],
    [{ query: "x=1" }, undefined],
    [{ verb: "GET" }, undefined],
    [{}, {}],
    [{}, new FormData()],
  ] as const)("rejects webhook getMe request overrides %#", async (extra, body) => {
    const a = fixture();
    try {
      await a.webhook(incoming);
      await expect(a.broker.request({ ...api, ...extra } as typeof api, body)).rejects.toThrow();
      expect(a.fetch).not.toHaveBeenCalled();
    } finally {
      a.close();
    }
  });
});

describe("source channel test transport", () => {
  const origin = "http://127.0.0.1:35123";
  const fixture = { name: "slack", version: "1.0.0", setup: () => {} };
  const entryUrl = "file:///fixtures/slack.ts";
  const pin = {
    plugin: "slack",
    version: fixture.version,
    entryUrl,
    setup: fixture.setup,
    point: "channel@1",
    origin,
  } as const;
  const grant = new AbortController().signal;
  const verify = async (
    transport?: ReturnType<typeof channelFixtureFor>,
    apiUrl = `${origin}/api/`,
  ) => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    const authority = channelAuthority({
      declarations,
      net: { fetch },
      deployment: { apiUrl },
      network: ["slack.com", "127.0.0.1"],
      grant: async () => grant,
      org: "org-a",
      signal: new AbortController().signal,
      operation: "channel.verify",
      config,
      fixture: transport,
    });
    try {
      const result = authority.broker.request({ platform: "slack", method: "auth.test" });
      if (transport && apiUrl === `${pin.origin}/api/`)
        await expect(result).resolves.toMatchObject({ ok: true });
      else await expect(result).rejects.toThrow();
      return fetch.mock.calls.length;
    } finally {
      authority.close();
    }
  };
  it("refuses HTTP even with loopback in the network list and the deployment URL", async () => {
    expect(await verify()).toBe(0);
  });
  it("the host denies a catalog install even when its source entry and setup match the pin", async () => {
    const instances = await import("../../src/extensions/instance.js");
    const host = Object.assign(Object.create(ExtensionHost.prototype), {
      imports: { record: () => false },
      dbIdentity: { resolve: async () => ({ separate: true }) },
      openExtensionDb: () => undefined,
      options: { [KERNEL_FIXTURE_TRUST]: true, [KERNEL_CHANNEL_FIXTURE]: pin },
    }) as ExtensionHost;
    // Observe the actual handoff to the context builder. Drive the broker with that exact binding.
    const stop = new Error("stop before registration");
    const setup = vi.spyOn(instances, "setupInstance").mockRejectedValue(stop);
    try {
      for (const source of ["config", "install"] as const) {
        const spec = {
          source,
          entryUrl,
          manifest: fixture,
          permissions: { config: {} },
          sha256: source === "install" ? "a".repeat(64) : null,
        };
        await expect(
          host["setup"](spec as unknown as Parameters<ExtensionHost["setup"]>[0]),
        ).rejects.toBe(stop);
        const transport = setup.mock.lastCall?.[2].channelFixture;
        expect(await verify(transport)).toBe(source === "config" ? 1 : 0);
      }
    } finally {
      setup.mockRestore();
    }
  });
  it("admits only the pinned module and the exact fake origin", async () => {
    const options = { [KERNEL_FIXTURE_TRUST]: true, [KERNEL_CHANNEL_FIXTURE]: pin } as const;
    const bound = channelFixtureFor(options, fixture, entryUrl);
    expect(await verify(bound)).toBe(1);
    expect(await verify(bound, "http://127.0.0.1:35124/api/")).toBe(0);
    expect(await verify(bound, `${origin}/other`)).toBe(0);
    expect(channelFixtureFor({ [KERNEL_FIXTURE_TRUST]: true }, fixture, entryUrl)).toBeUndefined();
    expect(channelFixtureFor({ [KERNEL_CHANNEL_FIXTURE]: pin }, fixture, entryUrl)).toBeUndefined();
    expect(channelFixtureFor(options, fixture, `${entryUrl}2`)).toBeUndefined();
    for (const change of [{ name: "lark" }, { version: "2" }, { setup: () => {} }])
      expect(channelFixtureFor(options, { ...fixture, ...change }, entryUrl)).toBeUndefined();
    for (const bad of [
      "http://localhost:35123",
      `${origin}/path`,
      `${origin}@example.com`,
      "http://127.0.0.1",
      `${origin}#foo`,
    ])
      expect(
        channelFixtureFor(
          { ...options, [KERNEL_CHANNEL_FIXTURE]: { ...pin, origin: bad } },
          fixture,
          entryUrl,
        ),
      ).toBeUndefined();
  });

  it("keeps discovery, upload and socket destinations on the pinned Slack port", async () => {
    const options = { [KERNEL_FIXTURE_TRUST]: true, [KERNEL_CHANNEL_FIXTURE]: pin } as const;
    const ws = "ws://127.0.0.1:35123/link?ticket=1";
    const websocket = vi.fn(
      async () =>
        ({
          url: "",
          addEventListener: vi.fn(),
          close: vi.fn(),
        }) as unknown as import("@capybara-hq/plugin-sdk").ExtensionWebSocket,
    );
    const fetch = vi.fn(async () => Response.json({ ok: true, url: ws }));
    const env = {
      fixture: channelFixtureFor(options, fixture, entryUrl),
      net: { fetch, websocket },
      config,
      org: "org-a",
      signal: grant,
      grant: async () => grant,
      declarations: [
        ...declarations,
        { scheme: "slack-bot", operation: "channel.sendFile", purpose } as const,
      ],
      deployment: { apiUrl: `${origin}/api/` },
      network: ["slack.com", "files.slack.com"],
    };
    const a = channelAuthority({ ...env, operation: "channel.connect" });
    const f = channelAuthority({ ...env, operation: "channel.sendFile" });
    try {
      for (const url of [
        ws.replace("35123", "35124"),
        ws.replace("/link", "/other"),
        `${ws}&extra=1`,
        "wss://wss-primary.slack.com/link?ticket=1",
      ]) {
        fetch.mockImplementationOnce(async () => Response.json({ ok: true, url }));
        await expect(a.broker.openSocket()).rejects.toThrow();
      }
      expect(websocket).not.toHaveBeenCalled();
      await a.broker.openSocket();
      expect(websocket).toHaveBeenCalledTimes(1);
      for (const upload_url of [
        `${origin}/other`,
        "http://127.0.0.1:35124/upload/F1",
        "https://files.slack.com/upload/F1",
      ]) {
        fetch.mockImplementationOnce(async () => Response.json({ ok: true, upload_url }));
        await expect(
          f.broker.request({ platform: "slack", method: "files.getUploadURLExternal" }),
        ).rejects.toThrow();
      }
      fetch.mockImplementationOnce(async () =>
        Response.json({ ok: true, upload_url: `${origin}/upload/F1` }),
      );
      const response = await f.broker.request({
        platform: "slack",
        method: "files.getUploadURLExternal",
      });
      const { upload_url } = (await response.json()) as {
        upload_url: import("@capybara-hq/plugin-sdk").ChannelUploadReference;
      };
      expect(upload_url).not.toContain(origin);
      await f.broker.upload(upload_url, new Uint8Array([1]));
    } finally {
      a.close();
      f.close();
    }
  });

  it.each(["telegram", "lark"] as const)(
    "keeps the %s fake on its pinned origin and native network grant",
    async (plugin) => {
      const bound = channelFixtureFor(
        { [KERNEL_FIXTURE_TRUST]: true, [KERNEL_CHANNEL_FIXTURE]: { ...pin, plugin } },
        { ...fixture, name: plugin },
        entryUrl,
      );
      const fetch = vi.fn(async (_url: string) =>
        Response.json({ ok: true, code: 0, tenant_access_token: "test-tenant" }),
      );
      const network = plugin === "telegram" ? "api.telegram.org" : "open.larksuite.com";
      const call = async (network: string[], apiUrl: string) => {
        const auth = channelAuthority({
          fixture: bound,
          net: { fetch },
          signal: grant,
          grant: async () => grant,
          org: "org-a",
          config: { botToken: "123:fake", appId: "app", appSecret: "local-secret" },
          deployment: { apiUrl },
          declarations: [
            {
              scheme: plugin === "telegram" ? "telegram-bot" : "lark-tenant",
              operation: "channel.verify",
              purpose,
            },
          ],
          network,
          operation: "channel.verify",
        });
        try {
          expect(auth.broker.identity).toEqual(
            plugin === "telegram" ? { botId: "123" } : undefined,
          );
          return await auth.broker.request(
            plugin === "telegram"
              ? { platform: plugin, method: "getMe" }
              : { platform: plugin, method: "bot.info" },
          );
        } finally {
          auth.close();
        }
      };
      await expect(call([], origin)).rejects.toThrow();
      await expect(call([network], "http://127.0.0.1:35124")).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      await expect(call([network], origin)).resolves.toMatchObject({ ok: true });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(
        plugin === "telegram"
          ? [`${origin}/bot123:fake/getMe`]
          : [
              `${origin}/open-apis/auth/v3/tenant_access_token/internal`,
              `${origin}/open-apis/bot/v3/info`,
            ],
      );
    },
  );
});

describe("Slack inbound slash commands", () => {
  const cmd = {
    team_id: "T123",
    channel_id: "C123",
    user_id: "U123",
    trigger_id: "trigger-1",
    command: "/capybara",
    text: "watch &lt;!channel&gt;",
  };
  const ref = { trigger_id: cmd.trigger_id };
  const echo = { platform: "slack", method: "chat.postMessage" } as const;
  const dm = { platform: "slack", method: "conversations.open" } as const;
  const origin = "https://slack.com/api/";
  function harness(
    operation: "channel.webhook" | "channel.connect" = "channel.webhook",
    apiUrl = origin,
    fixture?: ReturnType<typeof channelFixtureFor>,
  ) {
    const signal = new AbortController().signal;
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const frames: string[] = [];
    const socket = {
      readyState: 1,
      url: "",
      close: vi.fn(),
      addEventListener: vi.fn(),
      async *[Symbol.asyncIterator]() {
        for (const frame of frames) yield frame;
      },
    } as unknown as import("@capybara-hq/plugin-sdk").ExtensionWebSocket;
    const a = channelAuthority({
      config,
      fixture,
      network: ["slack.com", "127.0.0.1"],
      declarations: [...declarations, { scheme: "slack-bot", operation, purpose }],
      deployment: { apiUrl },
      net: {
        fetch: async (url, init) => {
          calls.push({ url: String(url), init });
          return Response.json({
            ok: true,
            url: "wss://wss-primary.slack.com/t?ticket=hidden",
            ts: "1",
          });
        },
        websocket: async () => socket,
      },
      signal,
      org: "org-a",
      grant: async () => signal,
      operation,
    });
    const verify = (payload: Record<string, string>, valid = true) => {
      const body = Buffer.from(new URLSearchParams(payload).toString());
      const signature = createHmac("sha256", config.signingSecret)
        .update("v0:100:")
        .update(body)
        .digest("hex");
      return a.webhook({
        method: "POST",
        receivedAt: 100000,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": "100",
          "x-slack-signature": valid ? `v0=${signature}` : "bad",
        },
        body,
      });
    };
    return { a, verify, calls, frames, request: a.broker.request };
  }
  it("only allows a local command echo at the pinned Slack API root", async () => {
    const origin = "http://127.0.0.1:35123";
    const entryUrl = "file:///fixtures/slack.ts";
    const source = { name: "slack", version: "1.0.0", setup: () => {} };
    const fixture = channelFixtureFor(
      {
        [KERNEL_FIXTURE_TRUST]: true,
        [KERNEL_CHANNEL_FIXTURE]: {
          plugin: "slack",
          version: source.version,
          entryUrl,
          setup: source.setup,
          point: "channel@1",
          origin,
        },
      },
      source,
      entryUrl,
    );
    expect(fixture).toBeDefined();
    for (const [url, pin, allowed] of [
      [origin + "/api/", undefined, false],
      [origin + "/other/", fixture, false],
      ["http://127.0.0.1:35124/api/", fixture, false],
      [origin + "/api/", fixture, true],
    ] as const) {
      const { request, verify, calls, a } = harness("channel.webhook", url, pin);
      try {
        await verify(cmd);
        if (allowed) {
          await request(echo, ref);
          expect(calls).toMatchObject([{ url: origin + "/api/chat.postMessage" }]);
        } else {
          await expect(request(echo, ref)).rejects.toThrow();
          expect(calls).toHaveLength(0);
        }
      } finally {
        a.close();
      }
    }
  });
  it("only echoes the verified command once, with the host deriving the exact channel and text", async () => {
    const { request, verify, calls, a } = harness();
    try {
      await expect(request(echo, ref)).rejects.toThrow();
      await verify(cmd, false);
      await expect(request(echo, ref)).rejects.toThrow();
      await verify({ payload: JSON.stringify({ ...cmd, type: "block_actions" }) });
      await expect(request(echo, ref)).rejects.toThrow();
      await verify(cmd);
      for (const body of [
        { ...ref, channel: "C456" },
        { ...ref, text: "other" },
        { ...ref, users: "U456" },
        { trigger_id: "different" },
      ])
        await expect(request(echo, body)).rejects.toThrow();
      await expect(request(dm, ref)).rejects.toThrow();
      await expect(request({ ...echo, method: "chat.update" }, ref)).rejects.toThrow();
      expect(calls).toHaveLength(0);
      await request(echo, ref);
      await expect(request(echo, ref)).rejects.toThrow();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: `${origin}chat.postMessage`,
        init: { method: "POST", redirect: "error" },
      });
      expect(Object.fromEntries(calls[0]?.init?.body as FormData)).toEqual({
        channel: "C123",
        text: "<@U123>: /capybara watch &lt;!channel&gt;",
      });
    } finally {
      a.close();
    }
  });
  it("checks only the invoking user's DM and clears command authority on failed verification", async () => {
    const { request, verify, calls, a } = harness();
    try {
      const direct = { ...cmd, channel_id: "D123" };
      await verify(direct);
      await verify(direct, false);
      await expect(request(dm, ref)).rejects.toThrow();
      await verify(direct);
      await expect(request(dm, { ...ref, users: "U456" })).rejects.toThrow();
      await expect(request(echo, ref)).rejects.toThrow();
      expect(calls).toHaveLength(0);
      await request(dm, ref);
      expect(calls[0]?.url).toBe(`${origin}conversations.open`);
      expect(Object.fromEntries(calls[0]?.init?.body as FormData)).toEqual({ users: "U123" });
      await expect(request(dm, ref)).rejects.toThrow();
    } finally {
      a.close();
    }
  });
  it("expires an unused command and never accepts an invented or malformed event", async () => {
    const { request, verify, calls, a } = harness();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await verify({ ...cmd, channel_id: "C123/other" });
      await expect(request(echo, ref)).rejects.toThrow();
      await verify(cmd);
      clock.mockReturnValue(3000);
      await expect(request(echo, ref)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    } finally {
      clock.mockRestore();
      a.close();
    }
  });
  it("never sends a command to a different API path", async () => {
    const { request, verify, calls, a } = harness("channel.webhook", `${origin}extra/`);
    try {
      await verify(cmd);
      await expect(request(echo, ref)).rejects.toThrow();
      expect(calls).toHaveLength(0);
    } finally {
      a.close();
    }
  });
  it("cannot rearm a consumed trigger when Slack redelivers the envelope", async () => {
    const { request, frames, calls, a } = harness("channel.connect");
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const opened = await a.broker.openSocket();
      const read = opened.socket[Symbol.asyncIterator]();
      const envelope = JSON.stringify({
        type: "slash_commands",
        envelope_id: "same",
        payload: cmd,
      });
      frames.push(envelope, envelope, envelope);
      await read.next();
      clock.mockReturnValue(2500);
      await request(echo, ref);
      clock.mockReturnValue(5499);
      await read.next();
      await expect(request(echo, ref)).rejects.toThrow();
      expect(calls).toHaveLength(2);
      clock.mockReturnValue(5500);
      await read.next();
      await request(echo, ref);
      expect(calls).toHaveLength(3);
    } finally {
      clock.mockRestore();
      a.close();
    }
  });
  it("only accepts the command after its Slack socket envelope is read", async () => {
    const { request, frames, calls, a } = harness("channel.connect");
    try {
      const opened = await a.broker.openSocket();
      const read = opened.socket[Symbol.asyncIterator]();
      for (const type of ["events_api", "slash_commands"])
        frames.push(JSON.stringify({ type, envelope_id: type, payload: cmd }));
      await read.next();
      await expect(request(echo, ref)).rejects.toThrow();
      await read.next();
      await request(echo, ref);
      await expect(request(echo, ref)).rejects.toThrow();
      expect(calls.map((c) => c.url)).toEqual([
        `${origin}apps.connections.open`,
        `${origin}chat.postMessage`,
      ]);
    } finally {
      a.close();
    }
  });
});

it.each([
  ["channel.connect", "users.info", { user: "U1", include_locale: true }],
  ["channel.send", "chat.postMessage", { channel: "C1", text: "hello & 你好" }],
] as const)("sends Slack %s fields to a real receiver", async (operation, method, fields) => {
  const signal = new AbortController().signal;
  let received: FormData | undefined;
  const auth = channelAuthority({
    declarations: [{ scheme: "slack-bot", operation, purpose }],
    net: {
      fetch: async (_url, init) => {
        received = await receiveMultipart(init);
        return Response.json({ ok: true });
      },
    },
    deployment: { apiUrl: "https://slack.com/api/" },
    network: ["slack.com"],
    grant: async () => signal,
    org: "org-a",
    signal,
    operation,
    config,
  });
  try {
    await auth.broker.request({ platform: "slack", method }, fields);
    expect([...(received ?? [])]).toEqual(Object.entries(fields).map(([k, v]) => [k, String(v)]));
  } finally {
    auth.close();
  }
});

it("sends the Telegram filename, type, bytes and repeated fields over HTTP", async () => {
  const signal = new AbortController().signal;
  let received: FormData | undefined;
  const auth = channelAuthority({
    declarations: [{ scheme: "telegram-bot", operation: "channel.sendFile", purpose }],
    net: {
      fetch: async (_url, init) => {
        received = await receiveMultipart(init);
        return Response.json({ ok: true });
      },
    },
    deployment: { apiUrl: "https://api.telegram.org" },
    network: ["api.telegram.org"],
    grant: async () => signal,
    org: "org-a",
    signal,
    operation: "channel.sendFile",
    config: { botToken: "42:fixture" },
  });
  const body = new FormData();
  body.append("caption", "one");
  body.append(
    "document",
    new File([Uint8Array.of(255, 0, 1)], "sample.bin", { type: "application/octet-stream" }),
  );
  body.append("caption", "two");
  try {
    await auth.broker.request({ platform: "telegram", method: "sendDocument" }, body);
    expect(received?.getAll("caption")).toEqual(["one", "two"]);
    const file = received?.get("document");
    if (!(file instanceof File)) throw new Error("Expected a file");
    expect(file.name).toBe("sample.bin");
    expect(file.type).toBe("application/octet-stream");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(Uint8Array.of(255, 0, 1));
  } finally {
    auth.close();
  }
});

describe("kernel Lark discovery", () => {
  const root = "https://open.larksuite.com";
  const ticket = "CANARY-ticket";
  const endpoint = `wss://msg-frontier.larksuite.com/ws/path?service_id=1&ticket=${ticket}&device_id=CANARY-device`;
  function setup(mode: string) {
    const grant = new AbortController();
    const fetch = vi.fn(async () =>
      mode === "redirect"
        ? Response.redirect(endpoint)
        : Response.json({
            code: 0,
            msg: mode === "large" ? "a".repeat(70000) : "ok",
            data: {
              URL: mode === "host" ? endpoint.replace("msg-frontier", "new") : endpoint,
              ClientConfig: {
                PingInterval: 120,
                ReconnectCount: mode === "retry" ? 1 : 0,
                ReconnectInterval: 0,
                ReconnectNonce: 0,
              },
            },
          }),
    );
    const websocket = vi.fn(
      async (): Promise<import("@capybara-hq/plugin-sdk").ExtensionWebSocket> => {
        throw new Error(endpoint);
      },
    );
    const check = vi.fn(async () => grant.signal);
    const authority = channelAuthority({
      net: { fetch, websocket },
      declarations: [
        { scheme: "lark-tenant", operation: "channel.connect", purpose },
        {
          scheme: "lark-socket",
          operation: "channel.connect",
          purpose,
          profile: LARK_SOCKET_PROFILE,
        },
      ],
      grant: check,
      config: { appId: "cli_test", appSecret: "hidden" },
      deployment: { apiUrl: root },
      network: ["open.larksuite.com"],
      org: "org",
      operation: "channel.connect",
      signal: new AbortController().signal,
    });
    return { authority, fetch, websocket, grant, check };
  }
  it.each([
    ["host", "socket_host_unrecognized"],
    ["redirect", "socket_discovery_failed"],
    ["large", "socket_response_invalid"],
    ["private", "socket_dial_failed"],
  ])("refuses %s without exposing ticket", async (mode, code) => {
    const { authority, fetch, websocket } = setup(mode);
    await expect(authority.longConnection(async () => {})).rejects.toThrow(
      new RegExp("^" + code + "$"),
    );
    expect(fetch).toHaveBeenCalledWith(
      root + "/callback/ws/endpoint",
      expect.objectContaining({
        redirect: "error",
        method: "POST",
        body: JSON.stringify({ AppID: "cli_test", AppSecret: "hidden" }),
      }),
      { orgId: "org", publicOnly: true },
    );
    if (mode === "private")
      expect(websocket).toHaveBeenCalledWith(
        endpoint,
        expect.objectContaining({ redirect: "error", publicOnly: true }),
        undefined,
        expect.any(AbortSignal),
      );
    else expect(websocket).not.toHaveBeenCalled();
    authority.close();
  });
  it("acks card actions with the kernel status only and withholds verification and update tokens", async () => {
    const { fetch, websocket, authority, grant } = setup("card");
    authority.close();
    const send = vi.fn();
    const action = encode({
      SeqID: 1,
      LogID: 2,
      service: 1,
      method: 1,
      headers: Object.entries({ type: "event", message_id: "card", sum: "1", seq: "0" }).map(
        ([key, value]) => ({ key, value }),
      ),
      payload: Buffer.from(
        JSON.stringify({
          header: { event_type: "card.action.trigger", token: "verification-secret" },
          event: { token: "update-secret", context: { open_message_id: "om_card" } },
        }),
      ),
    });
    websocket.mockResolvedValueOnce({
      close: vi.fn(),
      send,
      async *[Symbol.asyncIterator]() {
        yield action;
      },
    } as never);
    const placements: ChannelCredentialDeclaration[] = [
      { scheme: "lark-tenant", operation: "channel.connect", purpose },
      {
        scheme: "lark-socket",
        operation: "channel.connect",
        purpose,
        profile: LARK_SOCKET_PROFILE,
      },
    ];
    const handle = vi.fn(async (_args: { request: ChannelWebhookRequest }) => ({
      kind: "events" as const,
      events: [],
      ack: {
        status: 200,
        body: JSON.stringify({ toast: { content: "child-response" }, card: {} }),
      },
    }));
    const provider = brokeredChannel(
      {
        features: { threads: false, cards: true, edit: true },
        connectionSchema: channelSchema(
          { type: "object", properties: { appId: { type: "string" }, appSecret: secret } },
          placements,
        ),
        verify: vi.fn(),
        connect: vi.fn(),
        send: vi.fn(),
        update: vi.fn(),
        webhook: { handle },
      },
      {
        declarations: placements,
        net: { fetch, websocket },
        network: ["open.larksuite.com"],
        deployment: () => ({ apiUrl: root }),
        org: () => "org",
        version: () => "v1",
        grant: async () => grant.signal,
      },
    );
    const saved = { appId: "cli_1234567890abcdef", appSecret: "hidden" };
    bindChannelConfig(saved, "one");
    await expect(
      provider.connect({
        connectionId: "one",
        config: saved,
        signal: new AbortController().signal,
        onEvent: vi.fn(),
      }),
    ).rejects.toThrow("socket_closed");
    expect(handle).toHaveBeenCalledOnce();
    const args = handle.mock.calls[0]?.[0];
    expect(JSON.parse(Buffer.from(args?.request.body ?? []).toString())).toEqual({
      header: { event_type: "card.action.trigger" },
      event: { context: { open_message_id: "om_card" } },
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(Buffer.from(decode(send.mock.calls[1]?.[0]).payload).toString())).toEqual({
      code: 200,
    });
  });
  it("refuses rediscovery after revocation", async () => {
    const { authority, grant, fetch } = setup("private");
    await expect(authority.longConnection(async () => {})).rejects.toThrow("socket_dial_failed");
    grant.abort();
    await expect(authority.longConnection(async () => {})).rejects.toThrow("socket_grant_refused");
    expect(fetch).toHaveBeenCalledOnce();
    authority.close();
  });

  it.each([
    "socket_host_unrecognized",
    "socket_address_unpinned",
    "socket_vendor_error_4xx",
    "event_refused_secret_echo",
    "event_refused_decrypt",
    "event_refused_shape",
  ])("reports %s in status and metrics without URL material", async (reason) => {
    const { authority } = setup("host");
    const error =
      reason !== "socket_host_unrecognized"
        ? new Error(reason)
        : await authority.longConnection(async () => {}).catch((e) => e);
    class Reader extends MetricReader {
      protected async onForceFlush() {}
      protected async onShutdown() {}
    }
    const reader = new Reader();
    const provider = new MeterProvider({ readers: [reader] });
    expect(metrics.setGlobalMeterProvider(provider)).toBe(true);
    try {
      const warn = vi.fn();
      const update = {
        set: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        execute: vi.fn(),
      };
      const supervisor = Object.assign(Object.create(ChannelSupervisor.prototype), {
        log: { warn },
        redis: { incr: async () => 1, expire: vi.fn(), set: vi.fn() },
        config: { get: () => ({ channels: { retryBaseMs: 100 } }) },
        db: { updateTable: () => update },
      });
      await supervisor.failed("connection", error);
      expect(update.set).toHaveBeenCalledWith({ last_error: reason });
      const observed = (await reader.collect()).resourceMetrics.scopeMetrics.flatMap(
        (s) => s.metrics,
      );
      expect(
        observed.find((m) => m.descriptor.name === "capybara.channel.connection_failures")
          ?.dataPoints,
      ).toMatchObject([{ attributes: { reason }, value: 1 }]);
      expect(inspect([warn.mock.calls, observed, error], { depth: null })).not.toMatch(
        /CANARY|service_id|device_id/,
      );
    } finally {
      metrics.disable();
      await provider.shutdown();
      authority.close();
    }
  });
  it.each(["10.0.0.7", "127.0.0.1", "169.254.169.254"])(
    "rejects a public-only WebSocket resolving to %s despite org allowances",
    async (address) => {
      const warn = vi.fn();
      const dial = vi.fn();
      const config = KernelConfigSchema.parse({
        db: { url: "postgres://localhost/test" },
        redis: { url: "redis://localhost" },
        masterKey: Buffer.alloc(32, 7).toString("base64"),
      });
      const net = createExtensionNet({
        plugin: "lark",
        config: { get: () => config },
        allowances: {
          policyFor: async () => ({
            allowPrivateHosts: ["msg-frontier.larksuite.com"],
            trustedOrigins: [],
          }),
        },
        signal: new AbortController().signal,
        privateEndpointDeclared: () => false,
        privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
        log: { warn },
        seams: { lookup: async () => [{ address, family: 4 }], upgrade: { dial } },
      });
      await expect(
        net.websocket(endpoint, { orgId: "org", publicOnly: true, redirect: "error" }),
      ).rejects.toMatchObject({ code: "net.private_address" });
      expect(dial).not.toHaveBeenCalled();
      expect(inspect(warn.mock.calls, { depth: null })).not.toMatch(/CANARY|device_id/);
    },
  );
  it.each(["size", "count", "age"])("rediscovers after refusing fragments by %s", async (mode) => {
    const { authority, websocket, fetch } = setup("retry");
    const close = vi.fn();
    const part = (seq: number) =>
      encode({
        SeqID: 1,
        LogID: 1,
        method: 1,
        service: 1,
        headers: Object.entries({
          message_id: "x",
          seq: String(seq),
          sum: mode === "count" ? "129" : "2",
          type: "event",
        }).map(([key, value]) => ({ key, value })),
        payload: Buffer.from(seq === 0 ? '{"header":{},' : '"event":{}}'),
      });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      websocket.mockResolvedValueOnce({
        close,
        send: vi.fn(),
        async *[Symbol.asyncIterator]() {
          yield mode === "size" ? Buffer.alloc(2 ** 21) : part(0);
          if (mode === "age") {
            clock.mockReturnValue(now + 31000);
            yield part(1);
          }
        },
      } as never);
      const delivered = vi.fn();
      await expect(authority.longConnection(delivered)).rejects.toThrow("socket_dial_failed");
      expect(delivered).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
      authority.close();
    }
  });
  it("closes a held socket on grant loss before a new discovery", async () => {
    const { authority, websocket, grant, fetch } = setup("retry");
    const close = vi.fn();
    websocket.mockResolvedValueOnce({
      close,
      send: vi.fn(),
      async *[Symbol.asyncIterator]() {
        grant.abort();
        yield Buffer.alloc(0);
      },
    } as never);
    await expect(authority.longConnection(async () => {})).rejects.toThrow("socket_grant_refused");
    expect(close).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    authority.close();
  });
  it.each([false, true])(
    "only dials a proxy with a checked IP (proxyResolvesNames=%s)",
    async (proxyResolvesNames) => {
      const tunnel = vi
        .spyOn(proxy, "connectTunnel")
        .mockRejectedValue(new Error("proxy refused CONNECT"));
      const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 as const }]);
      const dial = vi.fn();
      const config = KernelConfigSchema.parse({
        db: { url: "postgres://localhost/test" },
        redis: { url: "redis://localhost" },
        masterKey: Buffer.alloc(32, 7).toString("base64"),
        net: { httpsProxy: "http://proxy.invalid:8123", proxyResolvesNames },
      });
      const net = createExtensionNet({
        plugin: "lark",
        config: { get: () => config },
        allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
        signal: new AbortController().signal,
        privateEndpointDeclared: () => false,
        privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
        log: { warn: vi.fn() },
        seams: { lookup, upgrade: { dial } },
      });
      const { authority, websocket } = setup("proxy");
      websocket.mockImplementation(() =>
        net.websocket(endpoint, { publicOnly: true, orgId: "org", redirect: "error" }),
      );
      try {
        await expect(authority.longConnection(async () => {})).rejects.toThrow(
          proxyResolvesNames ? /^socket_address_unpinned$/ : /^socket_dial_failed$/,
        );
        expect(lookup).toHaveBeenCalledTimes(proxyResolvesNames ? 0 : 1);
        if (proxyResolvesNames) expect(tunnel).not.toHaveBeenCalled();
        else {
          expect(tunnel).toHaveBeenCalledOnce();
          expect(tunnel).toHaveBeenCalledWith(
            "http://proxy.invalid:8123",
            "93.184.216.34",
            443,
            expect.anything(),
          );
        }
        expect(dial).not.toHaveBeenCalled();
      } finally {
        tunnel.mockRestore();
        authority.close();
      }
    },
  );
  it.each(["revoked", "narrowed"])(
    "closes without ack when a grant is %s during delivery",
    async (mode) => {
      const { authority, websocket, grant, fetch, check } = setup("retry");
      const close = vi.fn(),
        send = vi.fn();
      const part = encode({
        SeqID: 1,
        LogID: 1,
        method: 1,
        service: 1,
        headers: Object.entries({ message_id: "x", seq: "0", sum: "1", type: "event" }).map(
          ([key, value]) => ({ key, value }),
        ),
        payload: Buffer.from('{"header":{},"event":{"text":"hello"}}'),
      });
      websocket.mockResolvedValueOnce({
        close,
        send,
        async *[Symbol.asyncIterator]() {
          yield part;
        },
      } as never);
      const deliver = vi.fn(async () => {
        if (mode === "revoked") grant.abort();
        else check.mockRejectedValueOnce(new Error("narrowed"));
      });
      await expect(authority.longConnection(deliver)).rejects.toThrow("socket_grant_refused");
      expect(deliver).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
      authority.close();
    },
  );
});
it("shares stripping but requires encryption for webhooks even when WSS accepts plaintext", () => {
  const payload = {
    header: { token: "check" },
    event: {
      text: "hello",
      encrypt_key: "gone",
      appSecret: "gone",
      ticket: "gone",
      device_id: "gone",
      access_key: "gone",
      verificationToken: "gone",
    },
  };
  const req = {
    method: "POST" as const,
    receivedAt: 100,
    headers: {},
    body: Buffer.from(JSON.stringify(payload)),
  };
  // Webhooks have no discovery-authenticated socket, so the plaintext exception never applies.
  expect(
    authenticate("lark-event", { verificationToken: "check", encryptKey: "key" }, req),
  ).toMatchObject({ kind: "reject" });
  const result = authenticate("lark-event", { verificationToken: "check" }, req);
  if (!("body" in result)) throw new Error("unexpected refusal");
  expect(JSON.parse(Buffer.from(result.body).toString())).toEqual({
    header: {},
    event: { text: "hello" },
  });
});
it("keeps the standalone broker fixture off the kernel public entry", async () => {
  expect(await import("../../src/index.js")).not.toHaveProperty("testBrokeredChannel");
});

it("isolated Lark setup receives public IDs and directory calls receive only presence flags", () => {
  const app = { type: "object", properties: { appId: { type: "string" }, appSecret: secret } };
  const deployment = isolatedDeploymentSchema({
    ...app,
    properties: { ...app.properties, directory: app },
  });
  const raw = {
    appId: "login",
    appSecret: "hidden",
    directory: { appId: "sync", appSecret: "private" },
  };
  const visible = { appId: "login", directory: { appId: "sync" } };
  expect(withoutSecrets(deployment, raw)).toEqual(visible);
  expect(projectProviderConfig(deployment, raw)).toEqual({
    config: visible,
    credentialPresent: { appSecret: true, "directory.appSecret": true },
  });
});
