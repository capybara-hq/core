import { createDecipheriv, createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Channel,
  type ChannelApiRequest,
  type ChannelBroker,
  type ChannelWebhookRequest,
  type ChannelWebhookResult,
  channelCredentialKey,
  configJsonSchema,
  type ChannelCredentialDeclaration as Declaration,
  LARK_SOCKET_PROFILE as lark,
  type SetupCheckArgs,
  type SetupCheckTarget,
  SLACK_SOCKET_PROFILE as slack,
  validateConfigUi,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { configFields } from "../config/fields.js";
import type { KernelExtensionNet } from "../ctx/net.js";
import { isolatedDeploymentSchema } from "../extensions/isolated/admission.js";
import { recordChannelFailure } from "../infra/metrics/kernel-metrics.js";
import { linkSignals } from "../linked-signal.js";
import type { PlatformBoundFetch } from "../net/platform-routes.js";
import { TELEGRAM_PUBLIC, telegramMethods } from "../net/telegram-endpoint.js";
import { type EventRefusal, sanitizedLark } from "./lark-codec.js";
import { discover, serve } from "./lark-socket.js";
import { SlackCommands } from "./slack-command.js";

// Keep decimal IDs as strings. Only the first capture is public.
const telegramToken = /^([0-9]{1,20}):([A-Za-z0-9_-]+)$/;
function telegramParts(token: unknown) {
  return typeof token === "string" && token.length <= 4096 ? telegramToken.exec(token) : null;
}

type Fields = Record<string, unknown>;
type Scheme = Declaration["scheme"];
type Operation = Declaration["operation"];
type Probe = NonNullable<Extract<SetupCheckTarget, { kind: "channel-connection" }>["probe"]>;
function deny(): never {
  throw new Error("Channel operation refused");
}
function object(value: unknown): Fields {
  if (typeof value !== "object" || !value || Array.isArray(value)) return deny();
  return value as Fields;
}
function field(data: Fields, key: string) {
  const value = data[key];
  return typeof value === "string" && value.length > 0 && value.length <= 4096 ? value : deny();
}
const sources: Record<Scheme, string[]> = {
  "slack-bot": ["botToken"],
  "slack-signature": ["signingSecret"],
  "slack-socket": ["appToken"],
  "slack-app-probe": ["appToken"],
  "telegram-bot": ["botToken"],
  "telegram-secret-header": ["webhookSecret"],
  "lark-login-tenant": [],
  "lark-tenant": ["appSecret"],
  "lark-socket": ["appSecret"],
  "lark-event": ["encryptKey", "verificationToken"],
};
export function channelSchema(raw: unknown, items: readonly Declaration[]) {
  const schema = isolatedDeploymentSchema(raw);
  const marks = new Set(
    configFields(schema)
      .filter((f) => f.meta?.secret)
      .map((f) => f.path),
  );
  const expected = new Set(items.flatMap((d) => sources[d.scheme]));
  if (
    marks.size !== expected.size ||
    [...marks].some((path) => !expected.has(path)) ||
    validateConfigUi(object(raw), "connection").length
  )
    return deny();
  const vendor = items[0]?.scheme.split("-")[0];
  return schema.superRefine((value, ctx) => {
    const fields = object(value);
    const formats: Record<string, RegExp> =
      vendor === "slack"
        ? { botToken: /^xoxb-/, appToken: /^xapp-/ }
        : vendor === "telegram"
          ? { botToken: telegramToken, webhookSecret: /^[A-Za-z0-9_-]{1,256}$/ }
          : vendor === "lark"
            ? { appId: /^cli_[0-9a-fA-F]{16}$/ }
            : {};
    for (const key of new Set([...expected, ...Object.keys(formats)])) {
      const v = fields[key];
      if (
        v !== undefined &&
        (typeof v !== "string" || !v.length || v.length > 4096 || formats[key]?.test(v) === false)
      )
        ctx.addIssue({ code: "custom", path: [key], message: "Invalid channel credential format" });
    }
  });
}

function same(value: unknown, expected: unknown) {
  if (typeof value !== "string" || typeof expected !== "string" || !expected) return false;
  return timingSafeEqual(
    createHash("sha256").update(value).digest(),
    createHash("sha256").update(expected).digest(),
  );
}
function fresh(ts: string | undefined, now: number): ts is string {
  return !!ts && /^\d{1,12}$/.test(ts) && Math.abs(now / 1000 - Number(ts)) <= 300;
}
export function sanitized(value: unknown, privateValues: readonly string[] = []): string {
  const json = JSON.stringify(value, (key, v) =>
    /^(?:token|.*_token|response_urls?|upload_url|authorization|app_secret|secret)$/i.test(key)
      ? undefined
      : v,
  );
  if (
    !json ||
    privateValues.some(
      (secret) => secret && (json.includes(secret) || json.includes(encodeURIComponent(secret))),
    )
  )
    return deny();
  return json;
}

/** Only a host webhook dispatch enters this function. No decrypt or signing RPC exists. */
export function authenticate(
  scheme: Scheme,
  c: Fields,
  r: ChannelWebhookRequest,
): ChannelWebhookRequest | ChannelWebhookResult {
  const rejected = { kind: "reject", status: 401 } as const;
  const h = r.headers;
  let payload: Fields;
  try {
    if (scheme === "slack-signature") {
      const ts = h["x-slack-request-timestamp"];
      if (
        !fresh(ts, r.receivedAt) ||
        !same(
          h["x-slack-signature"],
          "v0=" +
            createHmac("sha256", field(c, "signingSecret"))
              .update(`v0:${ts}:`)
              .update(r.body)
              .digest("hex"),
        )
      )
        return rejected;
    } else if (scheme === "telegram-secret-header") {
      if (!same(h["x-telegram-bot-api-secret-token"], c.webhookSecret)) return rejected;
    } else if (scheme !== "lark-event" || (!c.encryptKey && !c.verificationToken)) return rejected;
    const raw = Buffer.from(r.body).toString();
    if (
      scheme === "slack-signature" &&
      h["content-type"]?.split(";")[0] === "application/x-www-form-urlencoded"
    ) {
      const data = Object.fromEntries(new URLSearchParams(raw));
      payload = data.payload ? object(JSON.parse(data.payload)) : data;
    } else payload = object(JSON.parse(raw));
    if (scheme === "lark-event") {
      if (c.encryptKey) {
        const key = field(c, "encryptKey"),
          signature = h["x-lark-signature"],
          ts = h["x-lark-request-timestamp"],
          nonce = h["x-lark-request-nonce"];
        if (
          signature !== undefined &&
          (!nonce ||
            !fresh(ts, r.receivedAt) ||
            !same(
              signature.toLowerCase(),
              createHash("sha256")
                .update(ts + nonce + key)
                .update(r.body)
                .digest("hex"),
            ))
        )
          return rejected;
        if (typeof payload.encrypt !== "string") return rejected;
        const bytes = Buffer.from(payload.encrypt, "base64");
        const decipher = createDecipheriv(
          "aes-256-cbc",
          createHash("sha256").update(key).digest(),
          bytes.subarray(0, 16),
        );
        payload = object(
          JSON.parse(
            Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]).toString(),
          ),
        );
        if (!signature && payload.type !== "url_verification") return rejected;
      } else if (payload.encrypt !== undefined) return rejected;
      if (
        c.verificationToken &&
        !same(
          payload.type === "url_verification"
            ? payload.token
            : ((payload.header as Fields | undefined)?.token ?? payload.token),
          c.verificationToken,
        )
      )
        return rejected;
    }
    const privateValues = Object.values(sources)
      .flat()
      .map((key) => c[key])
      .filter((v): v is string => typeof v === "string" && !!v);
    if (scheme === "telegram-secret-header") {
      const suffix = telegramParts(c.botToken)?.[2];
      if (suffix) privateValues.push(suffix);
    }
    if (
      (scheme === "slack-signature" || scheme === "lark-event") &&
      payload.type === "url_verification"
    ) {
      if (typeof payload.challenge !== "string") return { kind: "reject", status: 400 };
      return {
        kind: "respond",
        response: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: sanitized({ challenge: payload.challenge }, privateValues),
        },
      };
    }
    return {
      method: "POST",
      receivedAt: r.receivedAt,
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        scheme === "lark-event"
          ? (sanitizedLark(payload, privateValues) ?? deny())
          : sanitized(payload, privateValues),
      ),
    };
  } catch {
    return scheme === "lark-event" && c.encryptKey ? rejected : { kind: "reject", status: 400 };
  }
}

export function slackDestination(value: unknown) {
  if (typeof value !== "string" || !/^wss:\/\/[^@#\\\s]+$/.test(value)) return deny();
  const url = new URL(value);
  if (
    url.protocol !== slack.protocol ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    !new RegExp(slack.hostPattern).test(url.hostname)
  )
    return deny();
  return url;
}

const allowed: Record<
  ChannelApiRequest["platform"],
  Partial<Record<Operation, readonly string[]>>
> = {
  slack: {
    "channel.verify": ["auth.test"],
    "channel.connect": ["auth.test", "users.info"],
    "channel.webhook": ["auth.test", "users.info"],
    "channel.send": ["conversations.open", "chat.postMessage"],
    "channel.update": ["chat.update"],
    "channel.sendFile": [
      "conversations.open",
      "files.getUploadURLExternal",
      "files.completeUploadExternal",
    ],
  },
  telegram: telegramMethods,
  lark: {
    "channel.verify": ["bot.info", "tenant.query", "login-tenant.query"],
    "channel.connect": ["bot.info", "tenant.query", "login-tenant.query", "users.get"],
    "channel.webhook": ["bot.info", "tenant.query", "users.get"],
    "channel.send": ["messages.create", "messages.reply"],
    "channel.update": ["messages.update"],
    "channel.sendFile": ["images.create", "files.create", "messages.create", "messages.reply"],
  },
};

function larkRoute(api: Extract<ChannelApiRequest, { platform: "lark" }>): [string, string] {
  const id =
    "id" in api && typeof api.id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(api.id)
      ? api.id
      : undefined;
  switch (api.method) {
    case "bot.info":
      return ["GET", "bot/v3/info"];
    case "tenant.query":
    case "login-tenant.query":
      return ["GET", "tenant/v2/tenant/query"];
    case "users.get":
      return ["GET", `contact/v3/users/${id ?? deny()}?user_id_type=open_id`];
    case "messages.create":
      return ["POST", "im/v1/messages?receive_id_type=chat_id"];
    case "messages.reply":
      return ["POST", `im/v1/messages/${id ?? deny()}/reply`];
    case "messages.update":
      return ["PATCH", `im/v1/messages/${id ?? deny()}`];
    case "images.create":
      return ["POST", "im/v1/images"];
    case "files.create":
      return ["POST", "im/v1/files"];
    default:
      return deny();
  }
}

type Environment = {
  fixture?: ReturnType<typeof import("../extensions/isolation-test-seam.js").channelFixtureFor>;
  net: KernelExtensionNet;
  platformFetch?: PlatformBoundFetch | undefined;
  declarations: readonly Declaration[];
  network: readonly string[];
  deployment: unknown;
  grant: (key: string) => Promise<AbortSignal>;
  version?: string;
  org: string;
  signal: AbortSignal;
  config: unknown;
  operation: Operation;
};
async function read(response: Response, limit = 4 * 1024 * 1024) {
  if (!response.body) return deny();
  const reader = response.body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) return deny();
      parts.push(next.value);
    }
    return object(JSON.parse(Buffer.concat(parts).toString()));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Created only by a registered provider method. No child-supplied connection or grant key. */
export function channelAuthority(env: Environment) {
  const c = object(env.config),
    deployment = object(env.deployment);
  const lifetime = linkSignals([env.signal]);
  const uploads = new Map<string, URL>();
  const keys = new Map<string, AbortSignal>();
  const secrets = new Set<string>();
  const present: Record<string, boolean> = {};
  const projection = { ...c };
  // Never forward an unbound credential from a saved setup target.
  for (const name of Object.values(sources).flat()) delete projection[name];
  for (const declaration of env.declarations) {
    for (const key of sources[declaration.scheme]) {
      present[key] = !!c[key];
      if (c[key]) secrets.add(field(c, key));
      delete projection[key];
    }
  }
  const telegram = env.declarations.some(
    (d) => d.scheme === "telegram-bot" && d.operation === env.operation,
  )
    ? telegramParts(c.botToken)
    : null;
  if (telegram?.[2]) secrets.add(telegram[2]);
  const bindGrant = async (key: string) => {
    const signal = await env.grant(key);
    signal.throwIfAborted();
    if (keys.has(key) && keys.get(key) !== signal) return deny();
    if (!keys.has(key)) {
      keys.set(key, signal);
      lifetime.follow(signal);
    }
    lifetime.signal.throwIfAborted();
  };
  const authorize = async (scheme: Scheme) => {
    lifetime.signal.throwIfAborted();
    const declaration = env.declarations.find(
      (d) => d.scheme === scheme && d.operation === env.operation,
    );
    if (!declaration) return deny();
    await bindGrant(channelCredentialKey(declaration));
  };
  const fixture = env.fixture;
  const destination = async (url: URL) => {
    if (fixture) {
      if (
        url.origin !== fixture.origin ||
        url.username ||
        url.password ||
        url.hash ||
        (url.search && fixture.plugin !== "lark")
      )
        return deny();
      const name =
        fixture.plugin === "slack"
          ? url.pathname.startsWith("/upload/")
            ? "files.slack.com"
            : "slack.com"
          : fixture.plugin === "lark"
            ? "open.larksuite.com"
            : "api.telegram.org";
      if (!env.network.includes(name)) return deny();
      await bindGrant(`permissions.network:${name}`);
      return;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return deny();
    const name = env.network.find((entry) => entry === url.hostname || entry === url.origin);
    if (!name) return deny();
    await bindGrant(`permissions.network:${name}`);
  };
  const apiRoot = (vendor: string) => {
    const root = new URL(
      typeof deployment.apiUrl === "string"
        ? deployment.apiUrl
        : vendor === "lark"
          ? "https://open.larksuite.com"
          : deny(),
    );
    if (root.search || root.hash || root.username || root.password) return deny();
    const rootUrl = root.href.replace(/\/+$/, "");
    if (
      fixture &&
      (vendor !== fixture.plugin || rootUrl !== fixture.origin + (vendor === "slack" ? "/api" : ""))
    )
      return deny();
    return rootUrl;
  };
  const run = async <T>(
    scheme: Scheme,
    signal: AbortSignal | undefined,
    action: (signal: AbortSignal) => Promise<T>,
  ) => {
    const call = linkSignals([lifetime.signal, signal]);
    try {
      await authorize(scheme);
      call.signal.throwIfAborted();
      const result = await action(call.signal);
      await authorize(scheme);
      call.signal.throwIfAborted();
      return result;
    } catch {
      return deny();
    } finally {
      call.dispose();
    }
  };
  const fetch = async (
    url: URL,
    signal: AbortSignal,
    method: string,
    body?: Fields | FormData | Buffer,
    bearer?: string,
    publicOnly = false,
  ) => {
    await destination(url);
    signal.throwIfAborted();
    const headers = new Headers();
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    let data: RequestInit["body"] | undefined;
    if (body instanceof FormData) data = body;
    else if (body instanceof Buffer) data = new Uint8Array(body);
    else if (body !== undefined) {
      headers.set("content-type", "application/json");
      data = JSON.stringify(body);
    }
    const response = await env.net.fetch(
      url.href,
      { method, signal, redirect: "error", headers, ...(data !== undefined && { body: data }) },
      { orgId: env.org, ...(publicOnly && { publicOnly: true as const }) },
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return deny();
    }
    return response;
  };
  const slackOrigin = fixture?.origin ?? slack.discoveryOrigin;
  const matchesSlackRoot = () => apiRoot("slack") === `${slackOrigin}/api`;
  const discovery = async (signal: AbortSignal) => {
    if (!matchesSlackRoot()) return deny();
    const response = await fetch(
      new URL(slack.discoveryPath, slackOrigin),
      signal,
      slack.method,
      undefined,
      field(c, "appToken"),
    );
    return { response, value: await read(response) };
  };
  const commands = new SlackCommands();
  // A webhook may need the bot identity on a KV miss. Only the host authenticates
  // the incoming update, and the permission ends with this invocation.
  let telegramIdentityAvailable = false;
  const request: ChannelBroker["request"] = async (input, body, signal) => {
    const api = structuredClone(input);
    const inboundCommand =
      api?.platform === "slack" &&
      (env.operation === "channel.connect" || env.operation === "channel.webhook") &&
      (api.method === "chat.postMessage" || api.method === "conversations.open");
    if (inboundCommand) {
      if (Object.keys(api).length !== 2 || !matchesSlackRoot()) return deny();
      body = commands.take(api.method, body);
      if (!body) return deny();
    } else if (
      !api ||
      !Object.hasOwn(allowed, api.platform) ||
      !allowed[api.platform][env.operation]?.includes(api.method)
    )
      return deny();
    if (
      api.platform === "telegram" &&
      api.method === "getMe" &&
      env.operation === "channel.webhook"
    ) {
      if (
        !telegramIdentityAvailable ||
        body !== undefined ||
        Object.keys(api).length !== 2 ||
        new URL(apiRoot("telegram")).pathname !== "/"
      )
        return deny();
      telegramIdentityAvailable = false;
      commands.clear();
    }
    const login = api.method === "login-tenant.query";
    const scheme =
      api.platform === "lark"
        ? login
          ? "lark-login-tenant"
          : "lark-tenant"
        : api.platform === "slack"
          ? "slack-bot"
          : "telegram-bot";
    return run(scheme, signal, async (live) => {
      const root = apiRoot(api.platform);
      let response: Response;
      const privateValues = [...secrets];
      if (api.platform === "lark") {
        const [verb, path] = larkRoute(api);
        const source = login ? deployment : c;
        const appSecret = field(source, "appSecret");
        const tokenResponse = await fetch(
          new URL(`${root}/open-apis/auth/v3/tenant_access_token/internal`),
          live,
          "POST",
          { app_id: field(source, "appId"), app_secret: appSecret },
        );
        const result = await read(tokenResponse);
        if (!tokenResponse.ok || result.code !== 0) {
          // Preserve the two public invalid-app codes used by the same-tenant check.
          if (result.code === 10014 || result.code === 10015)
            return Response.json({ code: result.code });
          return deny();
        }
        const tenant = field(result, "tenant_access_token");
        privateValues.push(tenant, appSecret);
        await authorize(scheme);
        response = await fetch(
          new URL(`${root}/open-apis/${path}`),
          live,
          verb,
          verb === "GET" ? undefined : body,
          tenant,
        );
      } else if (api.platform === "telegram") {
        if (!telegram) return deny();
        const token = telegram[0];
        if (root === TELEGRAM_PUBLIC || fixture?.plugin === "telegram")
          response = await fetch(new URL(`${root}/bot${token}/${api.method}`), live, "POST", body);
        else {
          if (!env.platformFetch) return deny();
          const init: RequestInit = { method: "POST", redirect: "error", signal: live };
          if (body instanceof FormData) init.body = body;
          else if (body !== undefined) {
            init.headers = { "content-type": "application/json" };
            init.body = JSON.stringify(body);
          }
          response = await env.platformFetch(
            {
              origin: root,
              org: env.org,
              credential: token,
              method: api.method,
              operation: env.operation,
              init,
            },
            bindGrant,
            privateValues,
          );
        }
      } else {
        if (body instanceof FormData) return deny();
        if (body && Object.keys(body).some((key) => /token|authorization|response_url/i.test(key)))
          return deny();
        const data = new FormData();
        for (const [key, value] of Object.entries(body ?? {}))
          data.set(key, typeof value === "string" ? value : JSON.stringify(value));
        response = await fetch(
          new URL(`${root}/${api.method}`),
          live,
          "POST",
          body ? data : undefined,
          field(c, "botToken"),
        );
      }
      const result = await read(response);
      let reference: string | undefined;
      if (api.method === "files.getUploadURLExternal" && result.ok === true) {
        const target = new URL(field(result, "upload_url"));
        if (
          target.origin !== (fixture?.origin ?? "https://files.slack.com") ||
          (fixture && !/^\/upload\/[A-Za-z0-9_-]+$/.test(target.pathname)) ||
          uploads.size >= 4
        )
          return deny();
        await destination(target);
        reference = randomUUID();
        uploads.set(reference, target);
        privateValues.push(target.href);
      }
      const clean = JSON.parse(sanitized(result, privateValues));
      if (reference) clean.upload_url = reference;
      const headers = new Headers();
      for (const name of ["retry-after", "x-ogw-ratelimit-reset"]) {
        const value = response.headers.get(name);
        if (value && /^\d{1,10}$/.test(value)) headers.set(name, value);
      }
      return Response.json(clean, { status: response.status, headers });
    });
  };
  const broker: ChannelBroker = {
    ...(telegram?.[1] && { identity: { botId: telegram[1] } }),
    credentialPresent: present,
    configVersion: env.version ?? randomUUID(),
    request,
    async upload(ref, bytes, signal) {
      const target = uploads.get(ref);
      if (!target || env.operation !== "channel.sendFile" || !(bytes instanceof Uint8Array))
        return deny();
      uploads.delete(ref);
      await run("slack-bot", signal, async (live) => {
        const response = await fetch(target, live, "POST", Buffer.from(bytes));
        await response.body?.cancel();
        if (!response.ok) return deny();
      });
    },
    async openSocket(signal) {
      if (env.operation !== "channel.connect") return deny();
      return run("slack-socket", signal, async (live) => {
        const { response, value } = await discovery(live);
        if (!response.ok || value.ok !== true || !env.net.websocket) return deny();
        const target = fixture ? new URL(field(value, "url")) : slackDestination(value.url);
        if (
          fixture &&
          (target.origin !== fixture.origin.replace("http:", "ws:") ||
            target.username ||
            target.password ||
            target.hash ||
            target.pathname !== "/link" ||
            !/^\?ticket=\d+$/.test(target.search))
        )
          return deny();
        await authorize("slack-socket");
        const socket = await env.net.websocket(
          target.href,
          { orgId: env.org, signal: live, redirect: "error" },
          undefined,
          lifetime.signal,
          "slack-v1",
        );
        commands.observe(socket);
        const close = () => socket.close();
        signal?.addEventListener("abort", close, { once: true });
        socket.addEventListener("close", () => signal?.removeEventListener("abort", close), {
          once: true,
        });
        Object.defineProperty(socket, "url", { value: target.origin });
        return { platform: "slack" as const, socket };
      });
    },
  };
  let probed = false;
  const probe: Probe = async (signal) => {
    if (probed) return deny();
    probed = true;
    const app = env.operation === "channel.setup.app-token";
    if (
      !app &&
      env.operation !== "channel.setup.bot-token" &&
      env.operation !== "channel.setup.bot-scopes"
    )
      return deny();
    return run(app ? "slack-app-probe" : "slack-bot", signal, async (live) => {
      const { response, value } = app
        ? await discovery(live)
        : await (async () => {
            const response = await fetch(
              new URL(`${apiRoot("slack")}/auth.test`),
              live,
              "POST",
              undefined,
              field(c, "botToken"),
            );
            return { response, value: await read(response) };
          })();
      if (!response.ok || value.ok !== true) {
        const error = z
          .enum([
            "invalid_auth",
            "not_authed",
            "token_revoked",
            "token_expired",
            "account_inactive",
            "missing_scope",
            "not_allowed_token_type",
            "ratelimited",
          ])
          .safeParse(value.error);
        return { ok: false, error: error.success ? error.data : ("unavailable" as const) };
      }
      if (app) return { ok: true };
      const scopes = (response.headers.get("x-oauth-scopes") ?? "")
        .split(",")
        .map((v) => v.trim())
        .filter((v) => /^[a-z._:]{1,64}$/.test(v))
        .slice(0, 128);
      return {
        ok: true,
        scopes,
        enterpriseInstall: value.is_enterprise_install === true,
        ...(typeof value.bot_id === "string" &&
          /^B[A-Z0-9]+$/.test(value.bot_id) && { botId: value.bot_id }),
        ...(typeof value.team_id === "string" &&
          /^T[A-Z0-9]+$/.test(value.team_id) && { teamId: value.team_id }),
      };
    });
  };
  // This path belongs to the gateway, outside the RPC invocation. The child
  // gets one short webhook invocation per sanitized event, even on a long lease.
  async function longConnection(
    deliver: (data: Uint8Array, live: AbortSignal) => Promise<void>,
    record?: RecordEvent,
  ) {
    const current = async () => {
      try {
        if (env.operation !== "channel.connect") return deny();
        await authorize("lark-socket");
        await authorize("lark-tenant");
        if (c.encryptKey || c.verificationToken) {
          const event = env.declarations.find((d) => d.scheme === "lark-event");
          if (!event) return deny();
          await bindGrant(channelCredentialKey(event));
        }
      } catch {
        lifetime.abort();
        throw new Error("socket_grant_refused");
      }
    };
    let retries = 0;
    for (;;) {
      await current();
      const root = deployment.apiUrl ?? lark.larkOrigin;
      if (
        typeof root !== "string" ||
        (fixture
          ? fixture.plugin !== "lark" || fixture.origin !== root
          : root !== lark.larkOrigin && root !== lark.feishuOrigin)
      )
        throw new Error("socket_destination_invalid");
      const live = lifetime.signal;
      let response: Response;
      try {
        response = await fetch(
          new URL(lark.discoveryPath, root),
          live,
          lark.method,
          { AppID: field(c, "appId"), AppSecret: field(c, "appSecret") },
          undefined,
          !fixture,
        );
        if (!response.ok) {
          await response.body?.cancel();
          return deny();
        }
      } catch {
        if (env.signal.aborted) return;
        throw new Error("socket_discovery_failed");
      }
      const value = await read(response, 65536).catch(() => {
        throw new Error("socket_response_invalid");
      });
      const session = discover(root, value, fixture?.origin);
      await current();
      const started = Date.now();
      let reason = "socket_dial_failed";
      try {
        if (!env.net.websocket) return deny();
        const ws = await env.net.websocket(
          session.target.href,
          {
            orgId: env.org,
            signal: live,
            redirect: lark.redirect,
            ...(!fixture && { publicOnly: true }),
          },
          undefined,
          live,
        );
        reason = "socket_frame_invalid";
        await serve(
          ws,
          session,
          c,
          async (body) => {
            await current();
            try {
              await deliver(body, live);
            } finally {
              await current();
            }
          },
          live,
          async (refusal) => {
            await current();
            if (!record) return deny();
            await record(refusal);
            recordChannelFailure(refusal.reason);
            await current();
          },
          () => recordChannelFailure("socket_unknown_frame"),
        );
        reason = "socket_closed";
      } catch (e) {
        // Only re-create known reasons. Transport errors can carry ticket material.
        if (
          e instanceof Error &&
          (e.message === "socket_address_unpinned" || e.message === "socket_response_invalid")
        )
          throw new Error(e.message);
      }
      if (env.signal.aborted) return;
      await current();
      const { ReconnectCount, ReconnectNonce, ReconnectInterval } = session.policy;
      if (Date.now() - started > 60000) retries = 0;
      if (retries >= (ReconnectCount < 0 ? 5 : Math.min(5, ReconnectCount)))
        throw new Error(reason);
      const wait = retries++ === 0 ? Math.random() * ReconnectNonce : ReconnectInterval;
      await delay(Math.max(100, wait * 1000), undefined, { signal: live }).catch(() => {});
      if (env.signal.aborted) return;
    }
  }
  return {
    broker,
    longConnection,
    projection,
    probe,
    close: () => {
      lifetime.abort();
      uploads.clear();
      commands.close();
    },
    async webhook(request: ChannelWebhookRequest) {
      telegramIdentityAvailable = false;
      commands.clear();
      const auth = env.declarations.find(
        (d) =>
          d.operation === "channel.webhook" &&
          ["lark-event", "slack-signature", "telegram-secret-header"].includes(d.scheme),
      );
      if (!auth) return deny();
      await authorize(auth.scheme);
      const verified = authenticate(auth.scheme, c, request);
      if (
        auth.scheme === "slack-signature" &&
        "body" in verified &&
        request.headers["content-type"]?.split(";")[0] === "application/x-www-form-urlencoded" &&
        !new URLSearchParams(Buffer.from(request.body).toString()).has("payload")
      )
        commands.verifiedForm(verified.body);
      telegramIdentityAvailable = auth.scheme === "telegram-secret-header" && "body" in verified;
      return verified;
    },
  };
}

// The SDK omits the connection ID on outbound calls. Bind the parsed runtime object only,
// without serializing the binding into plugin config or saving it with a draft.
const runtimeId = Symbol("channel connection");
type RecordEvent = (refusal?: EventRefusal) => Promise<void>;
const eventStatus = Symbol("kernel channel event status");
export function bindChannelConfig(config: object, id: string, record?: RecordEvent) {
  Object.defineProperty(config, runtimeId, { value: id });
  if (record) Object.defineProperty(config, eventStatus, { value: record });
}

type Host = Pick<
  Environment,
  "fixture" | "net" | "network" | "declarations" | "grant" | "platformFetch"
> & {
  deployment: () => unknown;
  org: () => string;
  version: (config: unknown) => string;
};

/** Wrap before the registration gate. The isolated adapter receives only the projection and closures. */
export function brokeredChannel(provider: Channel, host: Host): Channel {
  const connectionSchema = channelSchema(
    configJsonSchema(provider.connectionSchema),
    host.declarations,
  );
  async function invoke<T>(
    operation: Operation,
    args: { config: unknown; signal: AbortSignal },
    run: (a: ReturnType<typeof channelAuthority>) => Promise<T>,
  ) {
    const config = connectionSchema.parse(args.config);
    const org = host.org();
    const connection = (args.config as { [runtimeId]?: string })?.[runtimeId];
    // Only pre-save verification may lack a runtime binding. Reject a cloned
    // config or a connection ID inconsistent with the host's runtime object.
    if (
      (!connection && operation !== "channel.verify") ||
      ("connectionId" in args && args.connectionId !== connection)
    )
      return deny();
    const authority = channelAuthority({
      ...host,
      org,
      deployment: host.deployment(),
      config,
      signal: args.signal,
      operation,
      version: host.version([org, connection ?? randomUUID(), config]),
    });
    try {
      return await run(authority);
    } finally {
      authority.close();
    }
  }
  const project = <T extends { config: unknown }>(
    args: T,
    a: ReturnType<typeof channelAuthority>,
  ) => ({ ...args, config: a.projection, broker: a.broker });
  const file = provider.sendFile?.bind(provider),
    hook = provider.webhook;
  return {
    connectionSchema,
    features: provider.features,
    verify: (args) => invoke("channel.verify", args, (a) => provider.verify(project(args, a))),
    connect: (args) =>
      invoke("channel.connect", args, async (a) => {
        if (!host.declarations.some((d) => d.scheme === "lark-socket"))
          return provider.connect(project(args, a));
        if (!hook) return deny();
        const { config, signal, connectionId, onEvent } = args;
        // Verify the bot and sign-in tenant again on each gateway takeover.
        await provider.verify(project({ config, signal }, a));
        const record = (config as { [eventStatus]?: RecordEvent })[eventStatus];
        return a.longConnection(async (body, live) => {
          const request: ChannelWebhookRequest = {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
            receivedAt: Date.now(),
          };
          const result = await invoke("channel.webhook", { ...args, signal: live }, (authority) =>
            hook.handle(project({ config, connectionId, signal: live, request }, authority)),
          );
          if (result.kind !== "events") return deny();
          for (const event of result.events) {
            live.throwIfAborted();
            await onEvent(event);
          }
          live.throwIfAborted();
          if (result.events.length) await record?.();
        }, record);
      }),
    send: (args) => invoke("channel.send", args, (a) => provider.send(project(args, a))),
    update: (args) => invoke("channel.update", args, (a) => provider.update(project(args, a))),
    ...(file && {
      sendFile: (args) => invoke("channel.sendFile", args, (a) => file(project(args, a))),
    }),
    ...(hook && {
      webhook: {
        handle: (args) =>
          invoke("channel.webhook", args, async (a) => {
            const request = await a.webhook(args.request);
            if ("kind" in request) return request;
            return hook.handle({ ...project(args, a), request });
          }),
      },
    }),
  };
}

export async function brokeredChannelCheck(
  host: Host,
  id: string,
  args: SetupCheckArgs,
  run: (args: SetupCheckArgs) => Promise<unknown>,
) {
  const target = args.target;
  if (target.kind !== "channel-connection" || !args.orgId) return deny();
  const operation = host.declarations.find((d) => d.operation === `channel.setup.${id}`)?.operation;
  if (!operation) return deny();
  const authority = channelAuthority({
    ...host,
    version: host.version([args.orgId, target.connectionId, target.config]),
    deployment: host.deployment(),
    config: target.config,
    signal: args.signal,
    org: args.orgId,
    operation,
  });
  try {
    return await run({
      ...args,
      config: {},
      target: {
        kind: "channel-connection",
        connectionId: target.connectionId,
        config: authority.projection,
        credentialPresent: authority.broker.credentialPresent,
        probe: authority.probe,
      },
    });
  } finally {
    authority.close();
  }
}
