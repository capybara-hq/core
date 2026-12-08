import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startFakeMcpServer } from "../fake-mcp-server.js";
import { now } from "./clock.js";

export async function startMeasuredMcp(output: string) {
  const http: unknown[] = [];
  const handler: { at: number; principal: string; ms: number }[] = [];
  const loop: { at: number; p95Ms: number; maxMs: number }[] = [];
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  const sampler = setInterval(() => {
    loop.push({ at: now(), p95Ms: delay.percentile(95) / 1e6, maxMs: delay.max / 1e6 });
    delay.reset();
    server.calls.length = 0;
    server.requests.length = 0;
  }, 1_000);
  sampler.unref();
  const server = await startFakeMcpServer({
    onHttpComplete: (sample) => http.push(sample),
    tools: [
      {
        name: "lookup",
        description: "Look a key up.",
        inputSchema: { type: "object", properties: { key: { type: "string" } } },
        handler: async (info) => {
          const key = String(info.args.key);
          const heavy = key.startsWith("heavy-");
          const at = now();
          if (heavy) await new Promise((resolve) => setTimeout(resolve, 25));
          handler.push({ at, principal: heavy ? "heavy" : "member", ms: now() - at });
          return { content: [{ type: "text", text: `value-of-${key}` }] };
        },
      },
    ],
  });
  return {
    ...server,
    async stop() {
      clearInterval(sampler);
      delay.disable();
      await server.stop();
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, JSON.stringify({ pid: process.pid, http, handler, loop }));
    },
  };
}
