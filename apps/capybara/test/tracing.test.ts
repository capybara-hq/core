import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { metricsEnabled, tracingEnabled } from "../src/tracing-env.js";
import { cleanEnv, REPO_ROOT } from "./support/cli.js";

type RunResult = { code: number | null; stdout: string; stderr: string };

/**
 * A child that has not exited this long after its start is treated as hung: well under the test's
 * limit, and several times the usual 7-11 s of a `capybara start` child on CI.
 */
const HUNG_AFTER_MS = 45_000;
/** How long collecting a hung child's stack may take before it is killed without one. */
const DIAGNOSE_MS = 10_000;
/** Frames kept per stack in the failure message (module linking recurses deeply). */
const MAX_FRAMES = 60;

/** `items` as indented lines, at most {@link MAX_FRAMES} of them. */
function capped(items: string[]): string[] {
  const kept = items.slice(0, MAX_FRAMES).map((l) => `  ${l}`);
  if (items.length > MAX_FRAMES) kept.push(`  … ${items.length - MAX_FRAMES} more`);
  return kept;
}

/** A paused call frame of a CDP `Debugger.paused` event. */
type CdpFrame = {
  callFrameId: string;
  functionName: string;
  url: string;
  location: { lineNumber: number; columnNumber: number };
};
/** The parts of a CDP message the diagnosis reads. */
type CdpMessage = {
  id?: number;
  method?: string;
  params?: { callFrames?: CdpFrame[] };
  result?: { result?: { value?: unknown } };
};

/**
 * Where a hung child is stuck, through its inspector (`--inspect=127.0.0.1:0`; the URL is read from
 * its stderr): pauses it and returns the paused JS stack, then the native stack and the libuv
 * handles of a `process.report` taken on the paused frame. A pause is served even while the main
 * thread runs synchronous JS (a signal-triggered report would wait for the event loop). Only those
 * parts are returned: the rest of a report holds the environment, the command line and other
 * details that do not belong in a CI log.
 */
async function diagnose(stderr: string): Promise<string> {
  const url = /ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/.exec(stderr)?.[0];
  if (url === undefined) return "no inspector URL in the child's stderr";
  const ws = new WebSocket(url);
  const lines: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`cannot connect to ${url}`));
    });
    let next = 1;
    const replies = new Map<number, (m: CdpMessage) => void>();
    let onPaused: ((m: CdpMessage) => void) | undefined;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as CdpMessage;
      if (m.id !== undefined) replies.get(m.id)?.(m);
      else if (m.method === "Debugger.paused") onPaused?.(m);
    };
    const send = (method: string, params: object = {}) =>
      new Promise<CdpMessage>((resolve) => {
        const id = next++;
        replies.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    const paused = new Promise<CdpMessage>((resolve) => {
      onPaused = resolve;
    });
    await send("Debugger.enable");
    await send("Debugger.pause");
    const frames = (await paused).params?.callFrames ?? [];
    lines.push("javascriptStack (paused):");
    lines.push(
      ...capped(
        frames.map(
          (f) =>
            `${f.functionName || "(anonymous)"} ${f.url}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`,
        ),
      ),
    );
    const top = frames[0];
    if (top) {
      const r = await send("Debugger.evaluateOnCallFrame", {
        callFrameId: top.callFrameId,
        expression:
          "(() => { const r = process.report.getReport(); return JSON.stringify({ nativeStack: r.nativeStack, libuv: r.libuv }); })()",
        returnByValue: true,
      });
      const value = r.result?.result?.value;
      if (typeof value === "string") {
        const report = JSON.parse(value) as {
          nativeStack?: { pc?: string; symbol?: string }[];
          libuv?: Record<string, unknown>[];
        };
        lines.push("nativeStack:");
        lines.push(...capped((report.nativeStack ?? []).map((f) => f.symbol ?? f.pc ?? "?")));
        lines.push("libuv handles:");
        for (const h of report.libuv ?? []) {
          const { type, is_active, is_referenced, localEndpoint, remoteEndpoint, signum, fd } = h;
          lines.push(
            `  ${JSON.stringify({ type, is_active, is_referenced, localEndpoint, remoteEndpoint, signum, fd })}`,
          );
        }
      } else {
        lines.push(`report on the paused frame failed: ${JSON.stringify(r.result ?? r)}`);
      }
    }
    return lines.join("\n");
  } finally {
    ws.close();
  }
}

/**
 * Runs `cmd` to its exit. With `diagnoseHang` (the child must run node with
 * `--inspect=127.0.0.1:0`), a child still running after {@link HUNG_AFTER_MS} is paused for its
 * stacks and handles ({@link diagnose}), killed, and the run fails with them in its message, so
 * the CI log shows where it was stuck. The watchdog is cleared when the child exits.
 */
function run(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  diagnoseHang = false,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let hung = false;
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    const watchdog = !diagnoseHang
      ? undefined
      : setTimeout(() => {
          hung = true;
          let limit: NodeJS.Timeout | undefined;
          void Promise.race([
            diagnose(stderr).catch((e: unknown) => `diagnosis failed: ${String(e)}`),
            new Promise<string>((r) => {
              limit = setTimeout(
                () =>
                  r(
                    `no stack within ${DIAGNOSE_MS} ms (the main thread may be blocked in native code)`,
                  ),
                DIAGNOSE_MS,
              );
            }),
          ]).then((diagnosis) => {
            clearTimeout(limit);
            child.kill("SIGKILL");
            reject(
              new Error(
                [
                  `${cmd} ${args.join(" ")} did not exit within ${HUNG_AFTER_MS} ms; killed.`,
                  diagnosis,
                  `stdout:\n${stdout}`,
                  `stderr:\n${stderr}`,
                ].join("\n"),
              ),
            );
          });
        }, HUNG_AFTER_MS);
    child.on("error", (e) => {
      clearTimeout(watchdog);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(watchdog);
      if (!hung) resolve({ code, stdout, stderr });
    });
  });
}

/** Env without CAPYBARA_* and OTEL_* variables. */
function baseEnv(): NodeJS.ProcessEnv {
  const env = cleanEnv();
  for (const k of Object.keys(env)) if (k.startsWith("OTEL_")) delete env[k];
  return env;
}

it("enables metrics independently from tracing and respects SDK disablement", () => {
  const env = { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://otel:4318/v1/metrics" };
  expect(metricsEnabled(env)).toBe(true);
  expect(tracingEnabled(env)).toBe(false);
  expect(metricsEnabled({ ...env, OTEL_METRICS_EXPORTER: "none" })).toBe(false);
  expect(metricsEnabled({ ...env, OTEL_SDK_DISABLED: "true" })).toBe(false);
  expect(metricsEnabled({})).toBe(false);
  expect(metricsEnabled({ OTEL_METRICS_EXPORTER: "console" })).toBe(true);
  expect(metricsEnabled({ OTEL_METRICS_EXPORTER: "prometheus" })).toBe(true);
  expect(metricsEnabled({ ...env, OTEL_METRICS_EXPORTER: "console,none" })).toBe(false);
});

describe("tracingEnabled", () => {
  it("is on only with an OTLP endpoint and not disabled", () => {
    expect(tracingEnabled({})).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: " " })).toBe(false);
    expect(tracingEnabled({ OTEL_SERVICE_NAME: "x" })).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318" })).toBe(true);
    expect(
      tracingEnabled({
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318",
        OTEL_TRACES_EXPORTER: "none",
      }),
    ).toBe(false);
    expect(
      tracingEnabled({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otel:4318/v1/traces" }),
    ).toBe(true);
    expect(
      tracingEnabled({
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel:4318",
        OTEL_SDK_DISABLED: "true",
      }),
    ).toBe(false);
  });
});

describe("capybara start and OpenTelemetry modules", () => {
  let dir: string;
  let hook: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "cap-otel-"));
    hook = join(dir, "record-otel.mjs");
    // Records every resolved module under @opentelemetry (ESM imports and require alike).
    await writeFile(
      hook,
      `import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    if (r.url.includes("/@opentelemetry/")) appendFileSync(process.env.OTEL_RECORD, r.url + "\\n");
    return r;
  },
});
`,
    );
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function start(env: NodeJS.ProcessEnv, record: string) {
    await writeFile(record, "");
    const r = await run(
      "node",
      [
        // a hung child is paused through it for its stacks (see run)
        "--inspect=127.0.0.1:0",
        "--import",
        hook,
        "apps/capybara/bin/capybara.mjs",
        "start",
        "--no-env-file",
      ],
      { ...env, OTEL_RECORD: record },
      true,
    );
    // no db / redis / master key: start stops at the configuration, after tracing would start
    expect(r.code).toBe(1);
    expect(r.stdout + r.stderr).toContain("cannot load configuration");
    return (await readFile(record, "utf8")).split("\n").filter((l) => l !== "");
  }

  it("without an endpoint the OpenTelemetry SDK is not loaded", async () => {
    const loaded = await start(baseEnv(), join(dir, "off.txt"));
    expect(loaded.some((u) => u.includes("/@opentelemetry/sdk-"))).toBe(false);
  }, 60_000);

  it("with an endpoint the SDK loads (control for the test above)", async () => {
    const loaded = await start(
      { ...baseEnv(), OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9" },
      join(dir, "on.txt"),
    );
    expect(loaded.some((u) => u.includes("/@opentelemetry/sdk-node/"))).toBe(true);
  }, 60_000);
});

describe("spans", () => {
  let pg: TestContainer;
  beforeAll(async () => {
    pg = await startTestPostgres();
  }, 120_000);
  afterAll(async () => {
    await pg?.stop();
  });

  it("an HTTP request, the pg query it makes and its log records share one trace", async () => {
    const r = await run(
      "pnpm",
      [
        "exec",
        "tsx",
        "--tsconfig",
        "tsconfig.base.json",
        "--conditions=@capybara-hq/source",
        "apps/capybara/test/support/tracing-fixture.ts",
      ],
      {
        ...baseEnv(),
        FIXTURE_DB_URL: pg.url,
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9",
        OTEL_SERVICE_NAME: "cap-test",
      },
    );
    expect(r.stderr).toBe("");
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1) as string) as {
      status: number;
      spans: Array<{
        name: string;
        kind: number;
        traceId: string;
        spanId: string;
        parentSpanId?: string;
        scope: string;
        resource: Record<string, unknown>;
      }>;
      logs: Array<Record<string, unknown>>;
    };
    expect(out.status).toBe(200);
    const byScope = (s: string) => out.spans.filter((x) => x.scope.includes(s));
    const client = byScope("undici")[0];
    const server = byScope("instrumentation-http").find((s) => s.kind === 1);
    const query = byScope("instrumentation-pg").find((s) => s.parentSpanId === server?.spanId);
    expect(client, JSON.stringify(out.spans)).toBeDefined();
    expect(server).toBeDefined();
    expect(query).toBeDefined();
    expect(server?.traceId).toBe(client?.traceId);
    expect(server?.parentSpanId).toBe(client?.spanId);
    expect(server?.resource).toMatchObject({
      "service.name": "cap-test",
      "capybara.roles": "api",
    });
    expect(server?.resource["service.version"]).toEqual(expect.any(String));
    const handled = out.logs.find((l) => l.msg === "handled");
    expect(handled?.traceId).toBe(server?.traceId);
    expect(handled?.spanId).toEqual(expect.any(String));
    expect(out.logs.find((l) => l.msg === "outside")).not.toHaveProperty("traceId");
  }, 120_000);
});

it("sends metrics-only OTLP to a receiver and flushes on shutdown", async () => {
  const received: { path: string | undefined; payload: unknown }[] = [];
  const receiver = createServer((request, reply) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      received.push({ path: request.url, payload: JSON.parse(body) });
      reply.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = receiver.address() as { port: number };
    const result = await run(
      "pnpm",
      [
        "exec",
        "tsx",
        "--tsconfig",
        "tsconfig.base.json",
        "--conditions=@capybara-hq/source",
        "apps/capybara/test/support/metrics-fixture.ts",
      ],
      {
        ...baseEnv(),
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${port}/v1/metrics`,
        OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "http/json",
        OTEL_SERVICE_NAME: "cap-metric-test",
      },
    );
    expect(result.code, result.stderr).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe("/v1/metrics");
    expect(JSON.stringify(received[0]?.payload)).toContain("capybara.test.probe");
    expect(JSON.stringify(received[0]?.payload)).toContain("cap-metric-test");
    expect(JSON.stringify(received[0]?.payload)).toContain("service.instance.id");
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
});

it("keeps an explicitly selected console metrics exporter", async () => {
  const result = await run(
    "pnpm",
    [
      "exec",
      "tsx",
      "--tsconfig",
      "tsconfig.base.json",
      "--conditions=@capybara-hq/source",
      "apps/capybara/test/support/metrics-fixture.ts",
    ],
    { ...baseEnv(), OTEL_METRICS_EXPORTER: "console" },
  );
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("capybara.test.probe");
});
