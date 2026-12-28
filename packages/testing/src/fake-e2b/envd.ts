import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { childrenOf, envelope, mapPath, sendJson, userOf } from "./shims.js";
import type { FakeE2BCall, FakeE2BSandbox, FakeE2BState, Proc } from "./types.js";

function startProcess(
  state: FakeE2BState,
  s: FakeE2BSandbox,
  msg: {
    process?: { cmd?: string; args?: string[]; envs?: Record<string, string>; cwd?: string };
  },
  res: ServerResponse,
): void {
  const p = msg.process ?? {};
  const args = (p.args ?? []).map((a) => mapPath(s.root, a));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: `${state.shims}:${process.env.PATH ?? "/usr/bin:/bin"}`,
  };
  for (const [k, v] of Object.entries(p.envs ?? {})) env[k] = mapPath(s.root, v);
  const cwd = p.cwd ? mapPath(s.root, p.cwd) : join(s.root, "workspace");
  res.writeHead(200, { "content-type": "application/connect+json" });
  let child: ChildProcess;
  try {
    child = spawn(p.cmd ?? "/bin/sh", args, { cwd, env, detached: true, stdio: "pipe" });
  } catch (e) {
    res.end(envelope(2, { error: { code: "internal", message: String(e) } }));
    return;
  }
  child.on("error", (e) => {
    if (!res.writableEnded)
      res.end(envelope(2, { error: { code: "internal", message: e.message } }));
  });
  const pid = child.pid as number;
  if (pid === undefined) return;
  const proc: Proc = { pid, args: [p.cmd ?? "", ...args], child, groups: new Set() };
  const list = state.procs.get(s.id) ?? [];
  list.push(proc);
  state.procs.set(s.id, list);
  child.stdin?.end();
  const write = (payload: unknown) => {
    if (!res.writableEnded && !res.destroyed) res.write(envelope(0, payload));
  };
  write({ event: { start: { pid } } });
  child.stdout?.on("data", (d: Buffer) =>
    write({ event: { data: { stdout: d.toString("base64") } } }),
  );
  child.stderr?.on("data", (d: Buffer) =>
    write({ event: { data: { stderr: d.toString("base64") } } }),
  );
  child.on("close", (code, signal) => {
    const l = state.procs.get(s.id);
    if (l) {
      state.procs.set(
        s.id,
        l.filter((x) => x !== proc),
      );
    }
    const end: Record<string, unknown> = signal
      ? { exitCode: -1, status: `signal: ${signal === "SIGKILL" ? "killed" : signal}` }
      : { exited: true, status: `exit status ${code}` };
    if (!signal && code !== 0) end.exitCode = code;
    write({ event: { end } });
    if (!res.writableEnded && !res.destroyed) res.end(envelope(2, {}));
  });
}

async function handleFileUpload(
  s: FakeE2BSandbox,
  req: IncomingMessage,
  res: ServerResponse,
  query: Record<string, string>,
  raw: Buffer,
  call: FakeE2BCall,
): Promise<void> {
  call.user = query.username;
  const target = query.path;
  if (!target?.startsWith("/")) {
    sendJson(res, 400, { code: 400, message: "path is required" });
    return;
  }
  const form = await new Response(raw, {
    headers: { "content-type": String(req.headers["content-type"] ?? "") },
  }).formData();
  const file = form.get("file");
  if (!(file instanceof Blob)) {
    sendJson(res, 400, { code: 400, message: "missing file part" });
    return;
  }
  const staging = /^\/var\/lib\/capybara\/root\/staging\/[0-9a-f-]{36}$/.test(target);
  const host = staging && call.user === "root" ? join(s.root, target) : mapPath(s.root, target);
  if (host === target) {
    sendJson(res, 400, { code: 400, message: "path outside the fake sandbox roots" });
    return;
  }
  await mkdir(dirname(host), { recursive: true });
  await writeFile(host, Buffer.from(await file.arrayBuffer()));
  sendJson(res, 200, [{ path: target, name: target.split("/").pop(), type: "file" }]);
}

function handleProcessStart(
  state: FakeE2BState,
  s: FakeE2BSandbox,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  raw: Buffer,
  call: FakeE2BCall,
): void {
  call.user = userOf(req);
  if (!call.user) {
    sendJson(res, 401, { code: "unauthenticated", message: "missing user" });
    return;
  }
  if (raw.byteLength < 5) {
    sendJson(res, 400, { code: "invalid_argument", message: "missing envelope" });
    return;
  }
  const msg = JSON.parse(raw.subarray(5, 5 + raw.readUInt32BE(1)).toString("utf8"));
  call.body = msg;
  if (state.opts.supervisor && msg.process?.cmd === "/opt/cap/supervisor") {
    const key = `${id}/${msg.tag}`;
    if (call.user !== "root" || msg.stdin !== true || !msg.tag || state.supervisors.has(key)) {
      sendJson(res, 400, { code: 400, message: "Invalid supervisor start" });
      return;
    }
    state.supervisors.set(key, { args: msg.process.args, reply: res });
    res.on("close", () => state.supervisors.delete(key));
    res.writeHead(200, { "content-type": "application/connect+json" });
    res.write(envelope(0, { event: { start: { pid: 7 } } }));
    return;
  }
  startProcess(state, s, msg, res);
}

async function handleStreamInput(
  state: FakeE2BState,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  raw: Buffer,
): Promise<void> {
  const supervisor = state.opts.supervisor;
  if (!supervisor) return;
  const input: Buffer[] = [];
  let key = "";
  for (let i = 0; i < raw.length; ) {
    const n = raw.readUInt32BE(i + 1);
    if (raw[i] !== 0 || i + 5 + n > raw.length) throw new Error("Invalid input stream");
    const msg = JSON.parse(raw.subarray(i + 5, i + 5 + n).toString());
    if (i === 0) key = `${id}/${msg.start.process.tag}`;
    else input.push(Buffer.from(msg.data.input.stdin, "base64"));
    i += 5 + n;
  }
  const pending = state.supervisors.get(key);
  if (!pending || userOf(req) !== "root") {
    sendJson(res, 404, { code: 404, message: "No supervisor" });
    return;
  }
  state.supervisors.delete(key);
  res.writeHead(200, { "content-type": "application/connect+json" });
  res.end(Buffer.concat([envelope(0, {}), envelope(2, {})]));
  try {
    const output = await supervisor(pending.args, Buffer.concat(input));
    pending.reply.write(envelope(0, { event: { data: { stdout: output.toString("base64") } } }));
    pending.reply.write(envelope(0, { event: { end: { exited: true } } }));
    pending.reply.end(envelope(2, {}));
  } catch {
    pending.reply.end(envelope(2, { error: { code: "internal" } }));
  }
}

function handleSendSignal(
  state: FakeE2BState,
  s: FakeE2BSandbox,
  res: ServerResponse,
  raw: Buffer,
  call: FakeE2BCall,
): void {
  const msg = JSON.parse(raw.toString("utf8") || "{}") as {
    process?: { pid?: number };
    signal?: string;
  };
  call.body = msg;
  const pid = msg.process?.pid;
  const p = (state.procs.get(s.id) ?? []).find((x) => x.pid === pid);
  if (!p) {
    sendJson(res, 404, { code: "not_found", message: `process with pid ${pid} not found` });
    return;
  }
  // Signal only this process (not its process group), matching envd. Record its child groups first:
  // once it dies, children are reparented and can no longer be found via parent PID when the
  // sandbox is destroyed or rebooted.
  for (const g of childrenOf(p.pid)) p.groups.add(g);
  try {
    process.kill(p.pid, "SIGKILL");
  } catch {
    // already exited
  }
  sendJson(res, 200, {});
}

export async function handleEnvd(
  state: FakeE2BState,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  path: string,
  query: Record<string, string>,
  raw: Buffer,
  call: FakeE2BCall,
): Promise<void> {
  const s = state.sandboxes.get(id);
  if (s?.state !== "running") {
    sendJson(res, 502, {
      sandboxId: id,
      message: s ? "The sandbox is paused" : "The sandbox was not found",
      code: 502,
    });
    return;
  }
  if (req.headers["x-access-token"] !== s.envdAccessToken) {
    sendJson(res, 401, { code: 401, message: "invalid access token" });
    return;
  }
  if (path === "/files" && req.method === "POST") {
    await handleFileUpload(s, req, res, query, raw, call);
    return;
  }
  if (path === "/process.Process/Start" && req.method === "POST") {
    handleProcessStart(state, s, req, res, id, raw, call);
    return;
  }
  if (state.opts.supervisor && path === "/process.Process/StreamInput" && req.method === "POST") {
    await handleStreamInput(state, req, res, id, raw);
    return;
  }
  if (path === "/process.Process/SendSignal" && req.method === "POST") {
    handleSendSignal(state, s, res, raw, call);
    return;
  }
  sendJson(res, 404, { code: "not_found", message: `no route ${req.method} ${path}` });
}
