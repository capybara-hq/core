import { createHmac } from "node:crypto";
import { inspect } from "node:util";
import { type ChannelCredentialDeclaration, SLACK_SOCKET_PROFILE } from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  authenticate,
  bindChannelConfig,
  brokeredChannel,
  channelAuthority,
  channelSchema,
  slackDestination,
} from "../../src/channels/broker.js";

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
      | "channel.webhook"
      | "channel.send"
      | "channel.sendFile"
      | "channel.update" = "channel.webhook",
    apiUrl = "https://api.telegram.org",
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
      config: { botToken: "42:fixture", webhookSecret: "signed" },
      org: "org",
      signal: new AbortController().signal,
      operation,
    });
    return { ...auth, fetch };
  }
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
      const sentinel = "42:fixture";
      const logs = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {}),
      );
      const a = fixture();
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
