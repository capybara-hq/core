import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { destroySandbox, handleApi } from "./control-api.js";
import { handleEnvd } from "./envd.js";
import { installShims, mapPath, matchesCall, readBody, sendJson } from "./shims.js";
import type {
  FakeE2BCall,
  FakeE2BOptions,
  FakeE2BServer,
  FakeE2BState,
  FakeE2BTemplate,
} from "./types.js";

function parseRequestBody(req: IncomingMessage, pathname: string, raw: Buffer): unknown {
  if (pathname === "/process.Process/Start" && raw.byteLength >= 5) {
    try {
      return JSON.parse(raw.subarray(5, 5 + raw.readUInt32BE(1)).toString("utf8"));
    } catch {
      return null;
    }
  }
  const ct = String(req.headers["content-type"] ?? "");
  if (ct.startsWith("application/json") && raw.byteLength > 0) {
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      return null;
    }
  }
  return null;
}

function applyInterceptors(state: FakeE2BState, res: ServerResponse, call: FakeE2BCall): boolean {
  const ri = state.replies.findIndex((r) => matchesCall(r.match, call));
  if (ri >= 0) {
    const [r] = state.replies.splice(ri, 1);
    if (r) sendJson(res, r.status, r.body);
    return true;
  }
  const fi = state.fails.findIndex((f) => matchesCall(f.match, call));
  if (fi >= 0) {
    const [f] = state.fails.splice(fi, 1);
    if (f?.raw) res.writeHead(f.status, { "content-type": "text/plain" }).end(f.message);
    else if (f) sendJson(res, f.status, { code: f.status, message: f.message });
    return true;
  }
  const hi = state.hangs.findIndex((h) => matchesCall(h, call));
  if (hi >= 0) {
    state.hangs.splice(hi, 1);
    state.hanging.add(res);
    res.on("close", () => state.hanging.delete(res));
    return true;
  }
  const di = state.drops.findIndex((d) => matchesCall(d, call));
  if (di >= 0) {
    state.drops.splice(di, 1);
    // Handle the request, then lose its reply: the effect stays, the answer never arrives.
    res.writeHead = (() => res) as never;
    res.end = (() => {
      res.socket?.destroy();
      return res;
    }) as never;
  }
  return false;
}

/** Starts a fake E2B server listening on a random 127.0.0.1 port. */
export async function startFakeE2B(opts: FakeE2BOptions = {}): Promise<FakeE2BServer> {
  const apiKey = opts.apiKey ?? `e2b_${randomBytes(16).toString("hex")}`;
  const base = await mkdtemp(join(tmpdir(), "fake-e2b-"));
  const shims = await installShims(base);
  const templates = new Map<string, FakeE2BTemplate>();
  for (const alias of opts.templates ?? []) {
    templates.set(alias, { templateID: `t${randomBytes(6).toString("hex")}`, alias });
  }

  const state: FakeE2BState = {
    opts,
    apiKey,
    pageSize: opts.pageSize ?? 100,
    base,
    shims,
    buildMs: opts.templateBuildMs ?? 0,
    sandboxes: new Map(),
    supervisors: new Map(),
    procs: new Map(),
    templates,
    registrations: new Map(),
    histories: new Map(),
    replies: [],
    calls: [],
    fails: [],
    reboots: new Map(),
    withhold: false,
    hangs: [],
    drops: [],
    hanging: new Set(),
  };

  const server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? "/", "http://fake");
      const method = req.method ?? "GET";
      const query = Object.fromEntries(u.searchParams);
      const raw = await readBody(req);
      const sandboxId = req.headers["e2b-sandbox-id"];
      const isEnvd = typeof sandboxId === "string";
      const body = parseRequestBody(req, u.pathname, raw);
      const call: FakeE2BCall = {
        method,
        path: u.pathname,
        query,
        body,
        ...(isEnvd && { sandboxId }),
      };
      const key = req.headers["idempotency-key"];
      if (typeof key === "string") call.idempotencyKey = key;
      state.calls.push(call);
      if (applyInterceptors(state, res, call)) return;
      if (isEnvd) {
        await handleEnvd(state, req, res, sandboxId, u.pathname, query, raw, call);
      } else {
        await handleApi(
          state,
          req,
          res,
          method,
          u.pathname,
          query,
          (body ?? {}) as Record<string, unknown>,
        );
      }
    })().catch((e: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { code: 500, message: String(e) });
      else res.destroy();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const expire = (id: string) => destroySandbox(state, id);

  return {
    url,
    apiKey,
    sandboxes: state.sandboxes,
    templates: state.templates,
    calls: state.calls,
    replyNext(match, status, body) {
      state.replies.push({ match, status, body });
    },
    failNext(match, status, message = `fake failure ${status}`, failOpts = {}) {
      state.fails.push({ match, status, message, raw: failOpts.raw === true });
    },
    reboots: state.reboots,
    get withholdAccessToken() {
      return state.withhold;
    },
    set withholdAccessToken(v: boolean) {
      state.withhold = v;
    },
    hangNext(match) {
      state.hangs.push(match);
    },
    dropReplyNext(match) {
      state.drops.push(match);
    },
    expire,
    removeSandbox: expire,
    hostPath(id, sandboxPath) {
      const s = state.sandboxes.get(id);
      if (!s) throw new Error(`no fake sandbox ${id}`);
      return mapPath(s.root, sandboxPath);
    },
    running(id) {
      return (state.procs.get(id) ?? []).map((p) => ({ pid: p.pid, args: p.args }));
    },
    alive(pid) {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      for (const id of [...state.sandboxes.keys()]) await destroySandbox(state, id);
      for (const r of state.hanging) r.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await rm(base, { recursive: true, force: true });
    },
  };
}
