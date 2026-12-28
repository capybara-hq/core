import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { killGroup, ROOT_DIRS, sendJson, tokenOf } from "./shims.js";
import type { FakeE2BSandbox, FakeE2BState, FakeE2BTemplate } from "./types.js";

function templateByRef(state: FakeE2BState, ref: string): FakeE2BTemplate | undefined {
  return (
    state.templates.get(ref) ?? [...state.templates.values()].find((t) => t.templateID === ref)
  );
}

function isTemplateReady(t: FakeE2BTemplate): boolean {
  return t.readyAt !== undefined && Date.now() >= t.readyAt;
}

function templateBuildStatus(t: FakeE2BTemplate): "waiting" | "ready" | "building" {
  if (t.readyAt === undefined) return "waiting";
  return isTemplateReady(t) ? "ready" : "building";
}

function notFound(res: ServerResponse, id: string): void {
  sendJson(res, 404, {
    code: 404,
    message: `sandbox "${id}" doesn't exist or you don't have access to it`,
  });
}

export async function destroySandbox(state: FakeE2BState, id: string): Promise<void> {
  const s = state.sandboxes.get(id);
  state.sandboxes.delete(id);
  for (const p of state.procs.get(id) ?? []) killGroup(p);
  state.procs.delete(id);
  if (s) await rm(s.root, { recursive: true, force: true });
}

async function newSandbox(
  state: FakeE2BState,
  body: Record<string, unknown>,
): Promise<FakeE2BSandbox> {
  const id = `i${randomBytes(9).toString("hex")}`;
  const tpl = templateByRef(state, String(body.templateID));
  const root = join(state.base, id);
  for (const d of ROOT_DIRS) await mkdir(join(root, d), { recursive: true });
  const s: FakeE2BSandbox = {
    id,
    templateID: tpl?.templateID ?? String(body.templateID),
    metadata: (body.metadata as Record<string, string> | undefined) ?? {},
    state: "running",
    timeout: typeof body.timeout === "number" ? body.timeout : 300,
    autoPause: body.autoPause === true,
    envdAccessToken: randomBytes(12).toString("hex"),
    root,
    ...(typeof body.allow_internet_access === "boolean" && {
      allowInternetAccess: body.allow_internet_access,
    }),
    ...(body.network !== undefined && { network: body.network }),
  };
  state.sandboxes.set(id, s);
  return s;
}

async function handleCreateSandbox(
  state: FakeE2BState,
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  if (typeof body.templateID !== "string" || body.templateID === "") {
    sendJson(res, 400, { code: 400, message: "templateID is required" });
    return;
  }
  const tpl = templateByRef(state, body.templateID);
  if (tpl?.buildID !== undefined && !isTemplateReady(tpl)) {
    sendJson(res, 404, { code: 404, message: `template '${body.templateID}' is not ready` });
    return;
  }
  const s = await newSandbox(state, body);
  sendJson(res, 201, {
    sandboxID: s.id,
    templateID: s.templateID,
    clientID: "fake",
    envdVersion: "0.4.2",
    envdAccessToken: tokenOf(state, s),
    ...(state.opts.domain !== undefined && { domain: state.opts.domain }),
  });
}

function handleListSandboxes(
  state: FakeE2BState,
  res: ServerResponse,
  query: Record<string, string>,
): void {
  const want = new URLSearchParams(query.metadata ?? "");
  const states = (query.state ?? "running,paused").split(",");
  const all = [...state.sandboxes.values()].filter((s) => {
    if (!states.includes(s.state)) return false;
    for (const [k, v] of want) {
      if (s.metadata[decodeURIComponent(k)] !== decodeURIComponent(v)) return false;
    }
    return true;
  });
  const limit = Math.min(state.pageSize, Number(query.limit ?? state.pageSize) || state.pageSize);
  const offset = Number(query.nextToken ?? 0) || 0;
  const page = all.slice(offset, offset + limit);
  const next = offset + limit < all.length ? String(offset + limit) : undefined;
  sendJson(
    res,
    200,
    page.map((s) => ({
      sandboxID: s.id,
      templateID: s.templateID,
      metadata: s.metadata,
      state: s.state,
      cpuCount: 1,
      memoryMB: 2048,
      envdVersion: "0.4.2",
      startedAt: new Date().toISOString(),
      endAt: new Date().toISOString(),
    })),
    next ? { "x-next-token": next } : {},
  );
}

function handleConnectSandbox(
  state: FakeE2BState,
  res: ServerResponse,
  id: string,
  body: Record<string, unknown>,
): void {
  const s = state.sandboxes.get(id);
  if (!s) {
    notFound(res, id);
    return;
  }
  const resumed = s.state === "paused";
  s.state = "running";
  if (body.memory === false) {
    // Cold boot (SDK onResume: "reboot"): end all running processes while preserving files.
    for (const p of state.procs.get(s.id) ?? []) killGroup(p);
    state.reboots.set(s.id, (state.reboots.get(s.id) ?? 0) + 1);
  }
  if (typeof body.timeout === "number" && body.timeout > s.timeout) s.timeout = body.timeout;
  sendJson(res, resumed ? 201 : 200, {
    sandboxID: s.id,
    templateID: s.templateID,
    clientID: "fake",
    envdVersion: "0.4.2",
    envdAccessToken: tokenOf(state, s),
    ...(state.opts.domain !== undefined && { domain: state.opts.domain }),
  });
}

function handleSandboxNetwork(
  state: FakeE2BState,
  res: ServerResponse,
  id: string,
  method: string,
  body: Record<string, unknown>,
): void {
  const s = state.sandboxes.get(id);
  if (!s) {
    notFound(res, id);
    return;
  }
  if (method === "GET") {
    sendJson(res, 404, { code: 404, message: "No GET network route" });
    return;
  }
  if (s.state !== "running") {
    sendJson(res, 404, { code: 404, message: "Paused" });
    return;
  }
  // The switch is sticky when omitted. The egress arrays are replaced on each PUT.
  if (typeof body.allow_internet_access === "boolean")
    s.allowInternetAccess = body.allow_internet_access;
  s.network = body;
  sendJson(res, 204);
}

function handleSandboxTimeout(
  state: FakeE2BState,
  res: ServerResponse,
  id: string,
  body: Record<string, unknown>,
): void {
  const s = state.sandboxes.get(id);
  if (!s) {
    notFound(res, id);
    return;
  }
  if (s.state !== "running" || typeof body.timeout !== "number") {
    sendJson(res, 409, { code: 409, message: "Invalid timeout" });
    return;
  }
  s.timeout = body.timeout;
  sendJson(res, 204);
}

function handlePauseSandbox(
  state: FakeE2BState,
  res: ServerResponse,
  id: string,
  body: Record<string, unknown>,
): void {
  const s = state.sandboxes.get(id);
  if (!s) {
    notFound(res, id);
    return;
  }
  if (s.state === "paused") {
    sendJson(res, 409, { code: 409, message: "sandbox is already paused" });
    return;
  }
  s.state = "paused";
  s.pausedWithMemory = body.memory !== false;
  if (!s.pausedWithMemory) {
    // Filesystem-only snapshot: the processes are gone, the files stay.
    for (const p of state.procs.get(s.id) ?? []) killGroup(p);
    state.procs.delete(s.id);
  }
  sendJson(res, 204);
}

function handleInspectSandbox(state: FakeE2BState, res: ServerResponse, id: string): void {
  const s = state.sandboxes.get(id);
  if (!s) {
    notFound(res, id);
    return;
  }
  const network = { ...(s.network as Record<string, unknown> | undefined) };
  delete network.allow_internet_access;
  sendJson(res, 200, {
    allowInternetAccess: s.allowInternetAccess,
    network,
    sandboxID: s.id,
    templateID: s.templateID,
    ...(state.opts.domain !== undefined && { domain: state.opts.domain }),
    metadata: s.metadata,
    state: s.state,
    ...(s.state === "running" && { envdAccessToken: tokenOf(state, s) }),
  });
}

function handleListTemplatesOrBuilds(
  state: FakeE2BState,
  res: ServerResponse,
  query: Record<string, string>,
  templateId?: string,
): void {
  const all =
    templateId !== undefined
      ? (state.histories.get(templateId) ?? []).map((buildID) => ({ buildID }))
      : [...state.templates.values()].map(({ templateID }) => ({ templateID }));
  const limit = Math.min(state.pageSize, Number(query.limit) || state.pageSize);
  const offset = Number(query.nextToken) || 0;
  const end = offset + limit;
  sendJson(
    res,
    200,
    all.slice(offset, end),
    end < all.length ? { "x-next-token": String(end) } : {},
  );
}

function handleRegisterTemplate(
  state: FakeE2BState,
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>,
): void {
  const key = req.headers["idempotency-key"];
  const prior = typeof key === "string" ? state.registrations.get(key) : undefined;
  if (prior) {
    if (prior.request !== JSON.stringify(body)) {
      sendJson(res, 409, {
        code: 409,
        message: "Idempotency key reused with different parameters",
      });
    } else {
      sendJson(res, 202, prior.reply);
    }
    return;
  }
  const name = typeof body.name === "string" ? body.name : "";
  if (name === "") {
    sendJson(res, 400, { code: 400, message: "name is required" });
    return;
  }
  const alias = name.split(":")[0] as string;
  const tags = Array.isArray(body.tags) ? (body.tags as string[]) : [];
  const t = state.templates.get(alias) ?? {
    templateID: `t${randomBytes(6).toString("hex")}`,
    alias,
  };
  t.buildID = randomUUID();
  state.histories.set(t.templateID, [...(state.histories.get(t.templateID) ?? []), t.buildID]);
  t.readyAt = undefined;
  t.image = undefined;
  state.templates.set(alias, t);
  const reply = {
    templateID: t.templateID,
    buildID: t.buildID,
    names: [name],
    aliases: [alias],
    tags,
    public: false,
  };
  if (typeof key === "string")
    state.registrations.set(key, { request: JSON.stringify(body), reply });
  sendJson(res, 202, reply);
}

function handleTemplateRoute(
  state: FakeE2BState,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  query: Record<string, string>,
  body: Record<string, unknown>,
): boolean {
  const builds = /^\/templates\/([^/]+)\/builds$/.exec(path);
  if (method === "GET" && (path === "/v2/templates" || builds)) {
    handleListTemplatesOrBuilds(state, res, query, builds?.[1]);
    return true;
  }
  if (method === "POST" && path === "/v3/templates") {
    handleRegisterTemplate(state, req, res, body);
    return true;
  }
  if (method === "GET" && /^\/templates\/([^/]+)\/files\/([^/]+)$/.test(path)) {
    sendJson(res, 200, { present: true });
    return true;
  }
  let m = /^\/v2\/templates\/([^/]+)\/builds\/([^/]+)$/.exec(path);
  if (m && method === "POST") {
    const t = templateByRef(state, m[1] as string);
    if (!t || t.buildID !== m[2]) {
      sendJson(res, 404, { code: 404, message: "build not found" });
      return true;
    }
    if (typeof body.fromImage !== "string") {
      sendJson(res, 400, { code: 400, message: "fromImage is required" });
      return true;
    }
    t.image = body.fromImage;
    t.readyAt = Date.now() + state.buildMs;
    sendJson(res, 202);
    return true;
  }
  m = /^\/templates\/([^/]+)\/builds\/([^/]+)\/status$/.exec(path);
  if (m && method === "GET") {
    const t = templateByRef(state, m[1] as string);
    if (!t || t.buildID !== m[2]) {
      sendJson(res, 404, { code: 404, message: "build not found" });
      return true;
    }
    sendJson(res, 200, {
      buildID: t.buildID,
      templateID: t.templateID,
      status: templateBuildStatus(t),
      logEntries: [],
      logs: [],
    });
    return true;
  }
  m = /^\/templates\/aliases\/([^/]+)$/.exec(path);
  if (m && method === "GET") {
    const t = state.templates.get(decodeURIComponent(m[1] as string));
    if (!t) {
      sendJson(res, 404, { code: 404, message: `template '${m[1]}' not found` });
      return true;
    }
    sendJson(res, 200, { templateID: t.templateID, public: false });
    return true;
  }
  return false;
}

async function handleSandboxRoute(
  state: FakeE2BState,
  res: ServerResponse,
  method: string,
  path: string,
  query: Record<string, string>,
  body: Record<string, unknown>,
): Promise<boolean> {
  if (method === "POST" && path === "/v2/sandboxes") {
    await handleCreateSandbox(state, res, body);
    return true;
  }
  if (method === "GET" && path === "/v2/sandboxes") {
    handleListSandboxes(state, res, query);
    return true;
  }
  let m = /^\/v2\/sandboxes\/([^/]+)\/connect$/.exec(path);
  if (m && method === "POST") {
    handleConnectSandbox(state, res, m[1] as string, body);
    return true;
  }
  m = /^\/sandboxes\/([^/]+)\/network$/.exec(path);
  if (m && (method === "GET" || method === "PUT")) {
    handleSandboxNetwork(state, res, m[1] as string, method, body);
    return true;
  }
  m = /^\/sandboxes\/([^/]+)\/timeout$/.exec(path);
  if (m && method === "POST") {
    handleSandboxTimeout(state, res, m[1] as string, body);
    return true;
  }
  m = /^\/sandboxes\/([^/]+)\/pause$/.exec(path);
  if (m && method === "POST") {
    handlePauseSandbox(state, res, m[1] as string, body);
    return true;
  }
  m = /^\/sandboxes\/([^/]+)$/.exec(path);
  if (m && method === "GET") {
    handleInspectSandbox(state, res, m[1] as string);
    return true;
  }
  if (m && method === "DELETE") {
    if (!state.sandboxes.has(m[1] as string)) {
      notFound(res, m[1] as string);
      return true;
    }
    await destroySandbox(state, m[1] as string);
    sendJson(res, 204);
    return true;
  }
  return false;
}

export async function handleApi(
  state: FakeE2BState,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  query: Record<string, string>,
  body: Record<string, unknown>,
): Promise<void> {
  if (req.headers["x-api-key"] !== state.apiKey) {
    sendJson(res, 401, {
      code: 401,
      message: "Invalid API key, it must start with 'e2b_' prefix",
    });
    return;
  }
  if (await handleSandboxRoute(state, res, method, path, query, body)) return;
  if (handleTemplateRoute(state, req, res, method, path, query, body)) return;
  sendJson(res, 404, { code: 404, message: `no route ${method} ${path}` });
}
