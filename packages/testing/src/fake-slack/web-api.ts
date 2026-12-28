import type { IncomingMessage, ServerResponse } from "node:http";
import { parseBody, reply, str } from "./http.js";
import { handleOidcToken, profileClaims } from "./oidc.js";
import type { FakeSlackSocketMode } from "./socket-mode.js";
import type { FakeSlackApp, FakeSlackMessage, FakeSlackState } from "./types.js";

function handleAuthTest(
  state: FakeSlackState,
  res: ServerResponse,
  app: Required<FakeSlackApp>,
): void {
  reply(res, {
    ok: true,
    url: "https://fake.slack.com/",
    team: "Fake Team",
    user: state.botName,
    team_id: app.teamId,
    user_id: app.botUserId,
    bot_id: app.botId,
  });
}

function handleUsersInfo(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const u = state.users.get(str(body.user) ?? "");
  if (!u) {
    reply(res, { ok: false, error: "user_not_found" });
    return;
  }
  reply(res, {
    ok: true,
    user: {
      id: u.id,
      team_id: u.teamId,
      name: u.name,
      real_name: u.realName ?? u.name,
      is_bot: u.isBot ?? false,
      profile: {
        display_name: u.displayName ?? "",
        real_name: u.realName ?? u.name,
        ...(u.image72 !== undefined && { image_72: u.image72 }),
      },
    },
  });
}

function handleChatPostMessage(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const channel = str(body.channel);
  const text = str(body.text) ?? "";
  if (!channel) {
    reply(res, { ok: false, error: "channel_not_found" });
    return;
  }
  if (text === "" && body.blocks === undefined) {
    reply(res, { ok: false, error: "no_text" });
    return;
  }
  if (text.length > 40_000) {
    reply(res, { ok: false, error: "msg_too_long" });
    return;
  }
  if (body.blocks !== undefined && !Array.isArray(body.blocks)) {
    reply(res, { ok: false, error: "invalid_blocks_format" });
    return;
  }
  const threadTs = str(body.thread_ts);
  const m: FakeSlackMessage = {
    channel,
    ts: state.nextTs(),
    text,
    ...(Array.isArray(body.blocks) && { blocks: body.blocks }),
    ...(threadTs !== undefined && { threadTs }),
    at: Date.now(),
  };
  state.messages.push(m);
  reply(res, { ok: true, channel, ts: m.ts, message: { text, ts: m.ts } });
}

function handleChatUpdate(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const channel = str(body.channel);
  const ts = str(body.ts);
  const text = str(body.text) ?? "";
  const orig = state.messages.find((m) => m.channel === channel && m.ts === ts);
  if (!orig || channel === undefined || ts === undefined) {
    reply(res, { ok: false, error: "message_not_found" });
    return;
  }
  if (text.length > 4000) {
    reply(res, { ok: false, error: "msg_too_long" });
    return;
  }
  state.updates.push({
    channel,
    ts,
    text,
    ...(Array.isArray(body.blocks) && { blocks: body.blocks }),
    ...(orig.threadTs !== undefined && { threadTs: orig.threadTs }),
    at: Date.now(),
  });
  reply(res, { ok: true, channel, ts, text });
}

function handleGetUploadUrlExternal(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const filename = str(body.filename);
  const length = Number(body.length);
  if (!filename || !Number.isInteger(length) || length < 0) {
    reply(res, { ok: false, error: "invalid_arguments" });
    return;
  }
  const id = `F${String(state.nextSeq()).padStart(8, "0")}`;
  state.uploads.set(id, { filename, length });
  reply(res, { ok: true, upload_url: `${state.base}/upload/${id}`, file_id: id });
}

function handleCompleteUploadExternal(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const channel = str(body.channel_id);
  const threadTs = str(body.thread_ts);
  let list: unknown = body.files;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      reply(res, { ok: false, error: "invalid_arguments" });
      return;
    }
  }
  if (!Array.isArray(list) || list.length === 0 || !channel) {
    reply(res, { ok: false, error: "invalid_arguments" });
    return;
  }
  const items = list as { id?: unknown; title?: unknown }[];
  for (const it of items) {
    const u = typeof it.id === "string" ? state.uploads.get(it.id) : undefined;
    if (!u?.data) {
      reply(res, { ok: false, error: "invalid_arguments" });
      return;
    }
  }
  const done = items.map((it) => {
    const id = it.id as string;
    const u = state.uploads.get(id) as { filename: string; data: Buffer };
    const title = str(it.title);
    state.files.push({
      id,
      filename: u.filename,
      ...(title !== undefined && { title }),
      channel,
      ...(threadTs !== undefined && { threadTs }),
      data: u.data,
      at: Date.now(),
    });
    return { id, title: title ?? u.filename };
  });
  reply(res, { ok: true, files: done });
}

function handleUsersList(
  state: FakeSlackState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const limit = Math.max(1, Math.min(1000, Number(body.limit ?? 100) || 100));
  const cursor = str(body.cursor);
  const offset = cursor ? Number(Buffer.from(cursor, "base64url").toString()) : 0;
  if (!Number.isInteger(offset) || offset < 0) {
    reply(res, { ok: false, error: "invalid_cursor" });
    return;
  }
  const all = [
    {
      id: "USLACKBOT",
      team_id: state.teamId,
      name: "slackbot",
      deleted: false,
      is_bot: false,
      is_app_user: false,
      real_name: "Slackbot",
      profile: { real_name: "Slackbot", display_name: "Slackbot" },
    },
    ...[...state.users.values()].map((u) => ({
      id: u.id,
      team_id: u.teamId,
      name: u.name,
      deleted: u.deleted ?? false,
      is_bot: u.isBot ?? false,
      is_app_user: false,
      is_restricted: u.isRestricted ?? false,
      is_ultra_restricted: u.isUltraRestricted ?? false,
      real_name: u.realName ?? u.name,
      profile: {
        real_name: u.realName ?? u.name,
        display_name: u.displayName ?? "",
        ...(u.email !== undefined && { email: u.email }),
        ...(u.image72 !== undefined && { image_72: u.image72 }),
      },
    })),
  ];
  const page = all.slice(offset, offset + limit);
  const end = offset + limit;
  const next = end < all.length ? Buffer.from(String(end)).toString("base64url") : "";
  reply(res, {
    ok: true,
    members: page,
    cache_ts: Math.floor(Date.now() / 1000),
    response_metadata: { next_cursor: next },
  });
}

function maybeInjectFailure(state: FakeSlackState, res: ServerResponse, method: string): boolean {
  const f = state.failures.find((x) => x.method === method && x.left > 0);
  if (!f) return false;
  f.left--;
  const { status, error, retryAfter } = f.failure;
  if (f.failure.body !== undefined) {
    reply(res, f.failure.body);
    return true;
  }
  if (status !== undefined && status !== 200) {
    const headers = retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {};
    reply(res, { ok: false, error: error ?? "ratelimited" }, status, headers);
    return true;
  }
  reply(res, { ok: false, error: error ?? "internal_error" });
  return true;
}

export async function handleWebApi(
  state: FakeSlackState,
  socketMode: FakeSlackSocketMode,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
): Promise<void> {
  const parsed = await parseBody(req, method);
  if ("error" in parsed) {
    reply(res, { ok: false, error: parsed.error });
    return;
  }
  const { body } = parsed;
  const auth = String(req.headers.authorization ?? "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : (str(body.token) ?? "");
  state.calls.push({ method, token, body });

  const wait = state.delays.get(method) ?? 0;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (maybeInjectFailure(state, res, method)) return;

  if (method === "openid.connect.token") {
    handleOidcToken(state, res, body);
    return;
  }
  if (method === "openid.connect.userInfo") {
    const u = state.users.get(state.accessTokens.get(token) ?? "");
    if (!u) {
      reply(res, { ok: false, error: "invalid_auth" });
      return;
    }
    reply(res, { ok: true, ...profileClaims(u) });
    return;
  }

  const app = method === "apps.connections.open" ? state.apps.get(token) : state.appOfBot(token);
  if (!app) {
    reply(res, { ok: false, error: "invalid_auth" });
    return;
  }

  switch (method) {
    case "auth.test":
      handleAuthTest(state, res, app);
      return;
    case "apps.connections.open": {
      const ticket = socketMode.recordConnectionOpened(app.appToken);
      reply(res, {
        ok: true,
        url: `${state.base.replace(/^http/, "ws")}/link?ticket=${ticket}`,
      });
      return;
    }
    case "users.info":
      handleUsersInfo(state, res, body);
      return;
    case "chat.postMessage":
      handleChatPostMessage(state, res, body);
      return;
    case "chat.update":
      handleChatUpdate(state, res, body);
      return;
    case "files.getUploadURLExternal":
      handleGetUploadUrlExternal(state, res, body);
      return;
    case "files.completeUploadExternal":
      handleCompleteUploadExternal(state, res, body);
      return;
    case "users.list":
      handleUsersList(state, res, body);
      return;
    default:
      reply(res, { ok: false, error: "unknown_method" });
  }
}
