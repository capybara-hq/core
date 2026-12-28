import type { IncomingMessage, ServerResponse } from "node:http";
import { failJson, hex, obj, readBody, replyJson, str } from "./frame.js";
import { handleOAuthToken, handleUserInfo } from "./oauth.js";
import type { FakeLarkApi, FakeLarkDepartment, FakeLarkMessage, FakeLarkState } from "./types.js";

interface ParsedBody {
  raw: string;
  body: Record<string, unknown>;
  blob?: { data: Buffer; field: string };
}

interface ResolvedRoute {
  name: FakeLarkApi;
  param?: string | undefined;
}

const VALID_FILE_TYPES = new Set(["opus", "mp4", "pdf", "doc", "xls", "ppt", "stream"]);

async function parseRequestBody(req: IncomingMessage): Promise<ParsedBody | undefined> {
  const rawBytes = await readBody(req);
  const raw = rawBytes.toString();
  const contentType = req.headers["content-type"] ?? "";
  const body: Record<string, unknown> = {};
  let blob: { data: Buffer; field: string } | undefined;
  if (contentType.includes("multipart/form-data")) {
    try {
      const form = await new Response(new Uint8Array(rawBytes), {
        headers: { "content-type": contentType },
      }).formData();
      for (const [k, v] of form) {
        if (typeof v === "string") body[k] = v;
        else blob = { data: Buffer.from(await v.arrayBuffer()), field: k };
      }
      return { raw, body, ...(blob !== undefined && { blob }) };
    } catch {
      return undefined;
    }
  }
  try {
    return {
      raw,
      body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>),
    };
  } catch {
    return undefined;
  }
}

const STATIC_ROUTES: Record<string, FakeLarkApi> = {
  "POST /open-apis/auth/v3/tenant_access_token/internal": "token",
  "GET /open-apis/bot/v3/info": "bot",
  "GET /open-apis/tenant/v2/tenant/query": "tenant",
  "POST /open-apis/im/v1/messages": "create",
  "POST /open-apis/im/v1/images": "image_upload",
  "POST /open-apis/im/v1/files": "file_upload",
  "POST /callback/ws/endpoint": "endpoint",
  "POST /open-apis/authen/v2/oauth/token": "oauth_token",
  "GET /open-apis/authen/v1/user_info": "user_info",
  "GET /open-apis/contact/v3/users/find_by_department": "find_by_department",
};

function resolveApiRoute(path: string, method: string): ResolvedRoute | undefined {
  const exact = STATIC_ROUTES[`${method} ${path}`];
  if (exact) return { name: exact };
  const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(path);
  if (replyMatch && method === "POST") return { name: "reply", param: replyMatch[1] };
  const msgMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(path);
  if (msgMatch && method === "PATCH") return { name: "patch", param: msgMatch[1] };
  const userMatch = /^\/open-apis\/contact\/v3\/users\/([^/]+)$/.exec(path);
  if (userMatch && method === "GET") return { name: "user", param: userMatch[1] };
  const deptMatch = /^\/open-apis\/contact\/v3\/departments\/([^/]+)\/children$/.exec(path);
  if (deptMatch && method === "GET") return { name: "departments", param: deptMatch[1] };
  return undefined;
}

async function applyDelayAndFailure(
  state: FakeLarkState,
  name: FakeLarkApi,
  res: ServerResponse,
): Promise<boolean> {
  const wait = state.delays.get(name) ?? 0;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  let f = state.failures.find((x) => x.api === name && x.left > 0);
  if (f && f.skip > 0) {
    f.skip--;
    f = undefined;
  }
  if (!f) return false;
  f.left--;
  const { status = name === "endpoint" ? 200 : 400, code, msg, retryAfter } = f.failure;
  const headers = retryAfter !== undefined ? { "x-ogw-ratelimit-reset": String(retryAfter) } : {};
  if (code === undefined) {
    replyJson(res, {}, status, headers);
    return true;
  }
  replyJson(
    res,
    { code, msg: msg ?? "error", data: name === "endpoint" ? { URL: "" } : {} },
    status,
    headers,
  );
  return true;
}

/** Validates content for create / reply / patch; returns parsed card on success. */
function checkContent(
  state: FakeLarkState,
  res: ServerResponse,
  raw: string,
  body: Record<string, unknown>,
): { msgType: string; card: unknown } | undefined {
  if (Buffer.byteLength(raw) > 30_000) {
    failJson(res, 230025, "The length of the message content reaches its limit.");
    return undefined;
  }
  const msgType = str(body.msg_type) ?? "interactive";
  let card: unknown;
  try {
    card = JSON.parse(str(body.content) ?? "");
  } catch {
    failJson(res, 230001, "invalid content");
    return undefined;
  }
  if (msgType === "image" || msgType === "file") {
    const kind = msgType === "image" ? "image" : "file";
    const key = str(obj(card)?.[`${kind}_key`]);
    if (key === undefined || !state.uploads.some((x) => x.kind === kind && x.key === key)) {
      failJson(res, 230001, `invalid ${kind}_key`);
      return undefined;
    }
  }
  if (msgType === "interactive") {
    const c = obj(card);
    if (c?.schema !== "2.0" || obj(c.config)?.update_multi === false || !obj(c.body)) {
      failJson(res, 230099, "Failed to create card content.");
      return undefined;
    }
  }
  return { msgType, card };
}

/** Directory pagination: `page_size` (default 10, max 50) + opaque base64url offset `page_token`. */
function paginate<T>(
  res: ServerResponse,
  u: URL,
  all: T[],
  map: (x: T) => Record<string, unknown>,
): void {
  const size = Number(u.searchParams.get("page_size") ?? "10");
  if (!Number.isInteger(size) || size < 1 || size > 50) {
    failJson(res, 99992402, "page_size");
    return;
  }
  const tok = u.searchParams.get("page_token");
  const offset = tok ? Number(Buffer.from(tok, "base64url").toString()) : 0;
  if (!Number.isInteger(offset) || offset < 0) {
    failJson(res, 99992402, "page_token");
    return;
  }
  const more = offset + size < all.length;
  replyJson(res, {
    code: 0,
    msg: "success",
    data: {
      has_more: more,
      ...(more && { page_token: Buffer.from(String(offset + size)).toString("base64url") }),
      items: all.slice(offset, offset + size).map(map),
    },
  });
}

function handleTenantToken(
  state: FakeLarkState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const app = [
    { appId: state.appId, appSecret: state.appSecret },
    ...(state.opts.extraApps ?? []),
  ].find((a) => a.appId === str(body.app_id));
  if (!app) {
    replyJson(res, { code: 10014, msg: "app id not exists" });
    return;
  }
  if (str(body.app_secret) !== app.appSecret) {
    replyJson(res, { code: 10015, msg: "wrong app secret" });
    return;
  }
  const t = `t-fake-${++state.issued}-${hex(4)}`;
  state.tokens.add(t);
  replyJson(res, { code: 0, msg: "ok", tenant_access_token: t, expire: 7200 });
}

function handleEndpoint(
  state: FakeLarkState,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  if (str(body.AppID) !== state.appId || str(body.AppSecret) !== state.appSecret) {
    replyJson(res, { code: 1000040343, msg: "internal error", data: { URL: "" } });
    return;
  }
  const wsUrl = `${state.base.replace(/^http/, "ws")}/ws/link?fake=1&device_id=dev_1&service_id=1&ticket=CANARY-${hex(4)}`;
  replyJson(res, {
    code: 0,
    msg: "ok",
    data: {
      URL: wsUrl,
      ClientConfig: {
        PingInterval: 120,
        ReconnectCount: -1,
        ReconnectInterval: 1,
        ReconnectNonce: 1,
      },
    },
  });
}

function handleCreateOrReply(
  state: FakeLarkState,
  res: ServerResponse,
  name: "create" | "reply",
  u: URL,
  raw: string,
  body: Record<string, unknown>,
  replyParam?: string,
): void {
  const uuid = str(body.uuid);
  if (uuid !== undefined && uuid.length > 50) {
    failJson(res, 230001, "uuid too long");
    return;
  }
  const dupId = uuid !== undefined ? state.byUuid.get(uuid) : undefined;
  if (dupId !== undefined) {
    const m = state.messages.find((x) => x.messageId === dupId);
    replyJson(res, {
      code: 0,
      msg: "ok",
      data: { message_id: dupId, chat_id: m?.chatId },
    });
    return;
  }
  const content = checkContent(state, res, raw, body);
  if (!content) return;
  let chatId: string;
  let rootId: string | undefined;
  let parentId: string | undefined;
  if (name === "create") {
    if (u.searchParams.get("receive_id_type") !== "chat_id") {
      failJson(res, 230001, "receive_id_type");
      return;
    }
    const rid = str(body.receive_id);
    if (!rid) {
      failJson(res, 230001, "receive_id");
      return;
    }
    chatId = rid;
  } else {
    parentId = decodeURIComponent(replyParam ?? "");
    const parent = state.known.get(parentId);
    if (!parent) {
      failJson(res, 230001, "message not found");
      return;
    }
    chatId = parent.chatId;
    rootId = parent.rootId ?? parentId;
  }
  const m: FakeLarkMessage = {
    messageId: `om_${hex(12)}`,
    chatId,
    ...(rootId !== undefined && { rootId }),
    ...(parentId !== undefined && { parentId }),
    replyInThread: name === "reply" && body.reply_in_thread === true,
    msgType: content.msgType,
    card: content.card,
    ...(uuid !== undefined && { uuid }),
    at: Date.now(),
  };
  state.messages.push(m);
  state.known.set(m.messageId, { chatId, ...(rootId !== undefined && { rootId }) });
  if (uuid !== undefined) state.byUuid.set(uuid, m.messageId);
  replyJson(res, {
    code: 0,
    msg: "ok",
    data: {
      message_id: m.messageId,
      chat_id: chatId,
      ...(rootId !== undefined && { root_id: rootId }),
    },
  });
}

function handleImageUpload(
  state: FakeLarkState,
  res: ServerResponse,
  body: Record<string, unknown>,
  blob?: { data: Buffer; field: string },
): void {
  if (str(body.image_type) !== "message" || blob?.field !== "image" || blob.data.length === 0) {
    failJson(res, 234001, "Invalid request param.");
    return;
  }
  const key = `img_v3_${hex(10)}`;
  state.uploads.push({ kind: "image", key, data: blob.data, at: Date.now() });
  replyJson(res, { code: 0, msg: "success", data: { image_key: key } });
}

function handleFileUpload(
  state: FakeLarkState,
  res: ServerResponse,
  body: Record<string, unknown>,
  blob?: { data: Buffer; field: string },
): void {
  const fileType = str(body.file_type);
  const fileName = str(body.file_name);
  if (
    !fileType ||
    !VALID_FILE_TYPES.has(fileType) ||
    !fileName ||
    blob?.field !== "file" ||
    blob.data.length === 0
  ) {
    failJson(res, 234001, "Invalid request param.");
    return;
  }
  const key = `file_v3_${hex(10)}`;
  state.uploads.push({
    kind: "file",
    key,
    fileType,
    fileName,
    data: blob.data,
    at: Date.now(),
  });
  replyJson(res, { code: 0, msg: "success", data: { file_key: key } });
}

function handlePatchMessage(
  state: FakeLarkState,
  res: ServerResponse,
  param: string | undefined,
  raw: string,
  body: Record<string, unknown>,
): void {
  const orig = state.messages.find((x) => x.messageId === decodeURIComponent(param ?? ""));
  if (!orig) {
    failJson(res, 230001, "message not found");
    return;
  }
  if (orig.msgType !== "interactive") {
    failJson(res, 230001, "only interactive messages can be patched");
    return;
  }
  const content = checkContent(state, res, raw, { ...body, msg_type: "interactive" });
  if (!content) return;
  state.updates.push({ ...orig, card: content.card, at: Date.now() });
  replyJson(res, { code: 0, msg: "ok", data: {} });
}

function handleDepartments(
  state: FakeLarkState,
  res: ServerResponse,
  u: URL,
  param: string | undefined,
): void {
  const id = decodeURIComponent(param ?? "");
  if (state.rootRejected && id === "0") {
    failJson(res, 40004, "no dept authority");
    return;
  }
  const deep = u.searchParams.get("fetch_child") === "true";
  const under = (p: string): FakeLarkDepartment[] =>
    state.departments
      .filter((d) => d.parent === p)
      .flatMap((d) => (deep ? [d, ...under(d.openDepartmentId)] : [d]));
  paginate(res, u, under(id), (d) => ({
    name: d.name,
    parent_department_id: d.parent,
    open_department_id: d.openDepartmentId,
  }));
}

function handleFindByDepartment(state: FakeLarkState, res: ServerResponse, u: URL): void {
  const id = u.searchParams.get("department_id");
  if (id === null || id === "") {
    failJson(res, 99992402, "department_id is required");
    return;
  }
  if (state.rootRejected && id === "0") {
    failJson(res, 40004, "no dept authority");
    return;
  }
  const all = [...state.users.values()].filter((x) => x.departments?.includes(id));
  paginate(res, u, all, (x) => ({
    open_id: x.openId,
    union_id: `on_${x.openId}`,
    name: x.name,
    ...(x.enName !== undefined && { en_name: x.enName }),
    ...(x.email !== undefined && { email: x.email }),
    ...(x.enterpriseEmail !== undefined && { enterprise_email: x.enterpriseEmail }),
    ...(!state.statusHidden && {
      status: {
        is_frozen: x.status?.isFrozen === true,
        is_resigned: x.status?.isResigned === true,
        is_activated: x.status?.isActivated !== false,
        is_exited: x.status?.isExited === true,
        is_unjoin: x.status?.isUnjoin === true,
      },
    }),
    department_ids: x.departments ?? [],
  }));
}

function handleAuthenticatedRoute(
  state: FakeLarkState,
  res: ServerResponse,
  route: ResolvedRoute,
  u: URL,
  parsed: ParsedBody,
): void {
  const { name, param } = route;
  const { raw, body, blob } = parsed;
  switch (name) {
    case "bot":
      replyJson(res, {
        code: 0,
        msg: "ok",
        bot: {
          activate_status: 2,
          app_name: state.botName,
          avatar_url: "",
          ip_white_list: [],
          open_id: state.botOpenId,
        },
      });
      return;
    case "tenant":
      replyJson(res, {
        code: 0,
        msg: "ok",
        data: {
          tenant: {
            name: "Fake Tenant",
            display_id: "F001",
            tenant_tag: 0,
            tenant_key: state.tenantKey,
            avatar: {},
          },
        },
      });
      return;
    case "user": {
      const usr = state.users.get(decodeURIComponent(param ?? ""));
      if (!usr) {
        failJson(res, 41050, "no user authority");
        return;
      }
      replyJson(res, {
        code: 0,
        msg: "ok",
        data: {
          user: {
            open_id: usr.openId,
            name: usr.name,
            ...(usr.avatar72 !== undefined && { avatar: { avatar_72: usr.avatar72 } }),
          },
        },
      });
      return;
    }
    case "image_upload":
      handleImageUpload(state, res, body, blob);
      return;
    case "file_upload":
      handleFileUpload(state, res, body, blob);
      return;
    case "create":
    case "reply":
      handleCreateOrReply(state, res, name, u, raw, body, param);
      return;
    case "patch":
      handlePatchMessage(state, res, param, raw, body);
      return;
    case "departments":
      handleDepartments(state, res, u, param);
      return;
    case "find_by_department":
      handleFindByDepartment(state, res, u);
      return;
    default:
      failJson(res, 404, "not found", 404);
      return;
  }
}

export async function handleLarkApi(
  state: FakeLarkState,
  req: IncomingMessage,
  res: ServerResponse,
  u: URL,
): Promise<void> {
  const parsed = await parseRequestBody(req);
  if (!parsed) {
    failJson(res, 9499, "bad request");
    return;
  }
  const route = resolveApiRoute(u.pathname, req.method ?? "GET");
  if (!route) {
    failJson(res, 404, "not found", 404);
    return;
  }

  const auth = String(req.headers.authorization ?? "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  state.calls.push({
    api: route.name,
    token,
    query: Object.fromEntries(u.searchParams),
    body: parsed.body,
  });
  if (route.name === "endpoint") state.endpoint++;
  if (await applyDelayAndFailure(state, route.name, res)) return;

  if (route.name === "token") {
    handleTenantToken(state, res, parsed.body);
    return;
  }
  if (route.name === "oauth_token") {
    handleOAuthToken(state, res, parsed.body);
    return;
  }
  if (route.name === "user_info") {
    handleUserInfo(state, res, token);
    return;
  }
  if (route.name === "endpoint") {
    handleEndpoint(state, res, parsed.body);
    return;
  }
  if (!state.tokens.has(token)) {
    failJson(res, 99991663, "tenant token invalid");
    return;
  }

  handleAuthenticatedRoute(state, res, route, u, parsed);
}
