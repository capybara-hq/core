import { createHmac } from "node:crypto";
import { type ChannelCredentialDeclaration, SLACK_SOCKET_PROFILE } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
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
