import { randomUUID } from "node:crypto";
import {
  type ChannelApiRequest,
  type ChannelBroker,
  type ChannelWebhookRequest,
  channelCredentialKey,
  SLACK_SOCKET_PROFILE as slack,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { linkSignals } from "../../linked-signal.js";
import { TELEGRAM_PUBLIC } from "../../net/telegram-endpoint.js";
import { SlackCommands } from "../slack-command.js";
import { type BrokerFetch, runLarkLongConnection } from "./long-connection.js";
import {
  allowed,
  deny,
  type Environment,
  type Fields,
  field,
  larkRoute,
  object,
  type Probe,
  type RecordEvent,
  read,
  type Scheme,
  sanitized,
  slackDestination,
  sources,
  telegramParts,
} from "./shared.js";
import { authenticate } from "./webhook-auth.js";

const SLACK_PROBE_ERROR = z.enum([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "missing_scope",
  "not_allowed_token_type",
  "ratelimited",
]);

function fixtureNetworkName(fixture: NonNullable<Environment["fixture"]>, url: URL): string {
  if (fixture.plugin === "slack") {
    return url.pathname.startsWith("/upload/") ? "files.slack.com" : "slack.com";
  }
  if (fixture.plugin === "lark") return "open.larksuite.com";
  return "api.telegram.org";
}

function resolveRequestScheme(platform: ChannelApiRequest["platform"], login: boolean): Scheme {
  if (platform === "lark") return login ? "lark-login-tenant" : "lark-tenant";
  if (platform === "slack") return "slack-bot";
  return "telegram-bot";
}

function buildPlatformFetchInit(
  live: AbortSignal,
  body: Fields | FormData | undefined,
): RequestInit {
  const init: RequestInit = { method: "POST", redirect: "error", signal: live };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return init;
}

function extractProjectionAndSecrets(env: Environment, c: Fields) {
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
  return { secrets, present, projection, telegram };
}

function copyRateLimitHeaders(response: Response): Headers {
  const headers = new Headers();
  for (const name of ["retry-after", "x-ogw-ratelimit-reset"]) {
    const value = response.headers.get(name);
    if (value && /^\d{1,10}$/.test(value)) headers.set(name, value);
  }
  return headers;
}

interface PlatformDispatchDeps {
  env: Environment;
  c: Fields;
  deployment: Fields;
  telegram: RegExpExecArray | null;
  authorize: (scheme: Scheme) => Promise<void>;
  bindGrant: (key: string) => Promise<void>;
  fetch: BrokerFetch;
}

async function dispatchLarkApi(
  deps: PlatformDispatchDeps,
  api: Extract<ChannelApiRequest, { platform: "lark" }>,
  scheme: Scheme,
  root: string,
  live: AbortSignal,
  body: Fields | FormData | undefined,
  privateValues: string[],
): Promise<Response | { earlyResponse: Response }> {
  const [verb, path] = larkRoute(api);
  const login = api.method === "login-tenant.query";
  const source = login ? deps.deployment : deps.c;
  const appSecret = field(source, "appSecret");
  const tokenResponse = await deps.fetch(
    new URL(`${root}/open-apis/auth/v3/tenant_access_token/internal`),
    live,
    "POST",
    { app_id: field(source, "appId"), app_secret: appSecret },
  );
  const result = await read(tokenResponse);
  if (!tokenResponse.ok || result.code !== 0) {
    // Preserve the two public invalid-app codes used by the same-tenant check.
    if (result.code === 10014 || result.code === 10015)
      return { earlyResponse: Response.json({ code: result.code }) };
    return deny();
  }
  const tenant = field(result, "tenant_access_token");
  privateValues.push(tenant, appSecret);
  await deps.authorize(scheme);
  return deps.fetch(
    new URL(`${root}/open-apis/${path}`),
    live,
    verb,
    verb === "GET" ? undefined : body,
    tenant,
  );
}

async function dispatchTelegramApi(
  deps: PlatformDispatchDeps,
  api: Extract<ChannelApiRequest, { platform: "telegram" }>,
  root: string,
  live: AbortSignal,
  body: Fields | FormData | undefined,
  privateValues: string[],
): Promise<Response> {
  if (!deps.telegram) return deny();
  const token = deps.telegram[0];
  if (root === TELEGRAM_PUBLIC || deps.env.fixture?.plugin === "telegram") {
    return deps.fetch(new URL(`${root}/bot${token}/${api.method}`), live, "POST", body);
  }
  if (!deps.env.platformFetch) return deny();
  const init = buildPlatformFetchInit(live, body);
  return deps.env.platformFetch(
    {
      origin: root,
      org: deps.env.org,
      credential: token,
      method: api.method,
      operation: deps.env.operation,
      init,
    },
    deps.bindGrant,
    privateValues,
  );
}

async function dispatchSlackApi(
  deps: PlatformDispatchDeps,
  api: Extract<ChannelApiRequest, { platform: "slack" }>,
  root: string,
  live: AbortSignal,
  body: Fields | FormData | undefined,
): Promise<Response> {
  if (body instanceof FormData) return deny();
  if (body && Object.keys(body).some((key) => /token|authorization|response_url/i.test(key)))
    return deny();
  const data = new FormData();
  for (const [key, value] of Object.entries(body ?? {}))
    data.set(key, typeof value === "string" ? value : JSON.stringify(value));
  return deps.fetch(
    new URL(`${root}/${api.method}`),
    live,
    "POST",
    body ? data : undefined,
    field(deps.c, "botToken"),
  );
}

function formatSlackProbeResult(response: Response, value: Fields, app: boolean) {
  if (!response.ok || value.ok !== true) {
    const error = SLACK_PROBE_ERROR.safeParse(value.error);
    return { ok: false as const, error: error.success ? error.data : ("unavailable" as const) };
  }
  if (app) return { ok: true as const };
  const scopes = (response.headers.get("x-oauth-scopes") ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => /^[a-z._:]{1,64}$/.test(v))
    .slice(0, 128);
  return {
    ok: true as const,
    scopes,
    enterpriseInstall: value.is_enterprise_install === true,
    ...(typeof value.bot_id === "string" &&
      /^B[A-Z0-9]+$/.test(value.bot_id) && { botId: value.bot_id }),
    ...(typeof value.team_id === "string" &&
      /^T[A-Z0-9]+$/.test(value.team_id) && { teamId: value.team_id }),
  };
}

/** Created only by a registered provider method. No child-supplied connection or grant key. */
export function channelAuthority(env: Environment) {
  const c = object(env.config),
    deployment = object(env.deployment);
  const lifetime = linkSignals([env.signal]);
  const uploads = new Map<string, URL>();
  const keys = new Map<string, AbortSignal>();
  const { secrets, present, projection, telegram } = extractProjectionAndSecrets(env, c);
  const fixture = env.fixture;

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
      const name = fixtureNetworkName(fixture, url);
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
    let rawUrl: string;
    if (typeof deployment.apiUrl === "string") rawUrl = deployment.apiUrl;
    else if (vendor === "lark") rawUrl = "https://open.larksuite.com";
    else return deny();
    const root = new URL(rawUrl);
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

  const fetch: BrokerFetch = async (url, signal, method, body, bearer, publicOnly = false) => {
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
  const dispatchDeps: PlatformDispatchDeps = {
    env,
    c,
    deployment,
    telegram,
    authorize,
    bindGrant,
    fetch,
  };

  const registerUploadUrl = async (result: Fields, privateValues: string[]) => {
    const target = new URL(field(result, "upload_url"));
    if (
      target.origin !== (fixture?.origin ?? "https://files.slack.com") ||
      (fixture && !/^\/upload\/[A-Za-z0-9_-]+$/.test(target.pathname)) ||
      uploads.size >= 4
    )
      return deny();
    await destination(target);
    const reference = randomUUID();
    uploads.set(reference, target);
    privateValues.push(target.href);
    return reference;
  };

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
    const scheme = resolveRequestScheme(api.platform, api.method === "login-tenant.query");
    return run(scheme, signal, async (live) => {
      const root = apiRoot(api.platform);
      const privateValues = [...secrets];
      let response: Response;
      if (api.platform === "lark") {
        const res = await dispatchLarkApi(
          dispatchDeps,
          api,
          scheme,
          root,
          live,
          body,
          privateValues,
        );
        if ("earlyResponse" in res) return res.earlyResponse;
        response = res;
      } else if (api.platform === "telegram") {
        response = await dispatchTelegramApi(dispatchDeps, api, root, live, body, privateValues);
      } else {
        response = await dispatchSlackApi(dispatchDeps, api, root, live, body);
      }
      const result = await read(response);
      const reference =
        api.method === "files.getUploadURLExternal" && result.ok === true
          ? await registerUploadUrl(result, privateValues)
          : undefined;
      const clean = JSON.parse(sanitized(result, privateValues));
      if (reference) clean.upload_url = reference;
      return Response.json(clean, {
        status: response.status,
        headers: copyRateLimitHeaders(response),
      });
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
      let response: Response;
      let value: Fields;
      if (app) {
        ({ response, value } = await discovery(live));
      } else {
        response = await fetch(
          new URL(`${apiRoot("slack")}/auth.test`),
          live,
          "POST",
          undefined,
          field(c, "botToken"),
        );
        value = await read(response);
      }
      return formatSlackProbeResult(response, value, app);
    });
  };

  const longConnection = (
    deliver: (data: Uint8Array, live: AbortSignal) => Promise<void>,
    record?: RecordEvent,
  ) =>
    runLarkLongConnection(
      { env, c, deployment, lifetime, authorize, bindGrant, fetch },
      deliver,
      record,
    );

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
