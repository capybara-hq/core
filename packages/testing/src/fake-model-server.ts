import { createServer, type RequestListener } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { listenOn } from "./listen.js";

export interface FakeRequest {
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

export type FakeResponse =
  | { status: number; json: unknown; headers?: Record<string, string> }
  | {
      status: 200;
      sse: { event?: string; data: string }[];
      delayMs?: number;
      /**
       * Write one event every `intervalMs` (after `delayMs`) instead of all at once, so a test can
       * set a token rate. The response ends after the last event unless `keepOpen`.
       */
      intervalMs?: number;
      /** 写完全部事件后不结束响应（连接保持打开），用于验证客户端在终止事件后自行停止读取。 */
      keepOpen?: boolean;
    }
  | { stall: true };

export interface FakeModelServer {
  url: string;
  requests: FakeRequest[];
  stop(): Promise<void>;
}

/** 本地假模型服务：供插件用原生协议编写夹具。 */
export async function startFakeModelServer(
  routes: (req: FakeRequest) => FakeResponse,
  opts: {
    /**
     * The address to listen on (default `127.0.0.1`), e.g. a host address an isolated extension's
     * requests may reach (loopback never is for them).
     */
    host?: string;
    /** Certificate for a reviewed hostname routed through the isolation net seam. */
    tls?: { cert: string; key: string };
    /**
     * More addresses to listen on, on the same port (e.g. loopback for an in-process kernel next to
     * a bridge address for isolated sandboxes). The URL names `host`.
     */
    extraHosts?: readonly string[];
  } = {},
): Promise<FakeModelServer> {
  const host = opts.host ?? "127.0.0.1";
  const requests: FakeRequest[] = [];
  const handler: RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try {
        body = raw === "" ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
      }
      const fake: FakeRequest = { path: req.url ?? "/", body, headers };
      requests.push(fake);
      let out: FakeResponse;
      try {
        out = routes(fake);
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e) }));
        return;
      }
      if ("stall" in out) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        return;
      }
      if ("json" in out) {
        res.writeHead(out.status, { ...out.headers, "content-type": "application/json" });
        res.end(JSON.stringify(out.json));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const frames = out.sse.map(
        (e) => `${e.event !== undefined ? `event: ${e.event}\n` : ""}data: ${e.data}\n\n`,
      );
      if (out.intervalMs !== undefined && out.intervalMs > 0) {
        res.flushHeaders();
        const interval = out.intervalMs;
        let next = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = () => {
          const frame = frames[next++];
          if (frame === undefined) {
            if (!out.keepOpen) res.end();
            return;
          }
          res.write(frame);
          timer = setTimeout(tick, interval);
        };
        timer = setTimeout(tick, out.delayMs ?? 0);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      const payload = frames.join("");
      const finish = out.keepOpen ? () => res.write(payload) : () => res.end(payload);
      if (out.delayMs) {
        const t = setTimeout(finish, out.delayMs);
        res.on("close", () => clearTimeout(t));
      } else {
        finish();
      }
    });
  };
  const server = opts.tls ? createSecureServer(opts.tls, handler) : createServer(handler);
  const { port, closeExtras } = await listenOn(server, host, opts.extraHosts);
  return {
    url: `${opts.tls ? "https" : "http"}://${urlHost(host)}:${port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        void closeExtras();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A listening address as a URL host (an IPv6 literal in brackets). */
function urlHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}
