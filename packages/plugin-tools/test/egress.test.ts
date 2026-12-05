import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pluginChecks } from "../src/check/run.js";

let root: string;
let npmAliasLine: number;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "capybara-egress-"));
  await cp(fileURLToPath(new URL("./fixtures/egress", import.meta.url)), root, { recursive: true });
  for (const plugin of ["blocked", "unresolved"]) {
    const file = join(root, plugin, "src/index.ts");
    await rename(`${file}.fixture`, file);
  }
  for (const [name, code] of [
    ["openai", "export default class OpenAI {}"],
    ["undici", "export const request = () => {};"],
    ["ws", "export default class Socket {}"],
    ["bundled-transport", 'export const load = () => fetch("https://example.invalid");'],
  ] as const) {
    const dir = join(root, "blocked/node_modules", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ main: "index.mjs" }));
    await writeFile(join(dir, "index.mjs"), code);
  }
  const modules = join(root, "blocked/node_modules");
  await mkdir(join(modules, ".pnpm/undici@1/node_modules/undici"), { recursive: true });
  await writeFile(
    join(modules, ".pnpm/undici@1/node_modules/undici/index.js"),
    "module.exports = {};",
  );
  await symlink(".pnpm/undici@1/node_modules/undici", join(modules, "alias-transport"));
  await writeFile(join(modules, "bundled-transport/cjs.cjs"), 'module.exports = require("http");');
  const entry = join(root, "blocked/src/index.ts");
  npmAliasLine = (await readFile(entry, "utf8")).split("\n").length + 1;
  await appendFile(
    entry,
    '\nexport { default as aliasTransport } from "alias-transport";\nexport { default as commonjs } from "bundled-transport/cjs.cjs";\n',
  );
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function findings(plugin: string, core = false) {
  const plugins = [join(root, plugin)];
  const check = pluginChecks({ root, plugins, ...(core && { egressDirs: plugins }) }).find(
    (entry) => entry.name === "Extension egress",
  );
  return (await check?.run()) ?? [];
}

describe("extension egress", () => {
  it.each([
    "node:http",
    "node:https",
    "node:net",
    "node:tls",
    "undici",
    "ws",
    "node:child_process",
    "fetch",
    "globalThis.fetch",
    "WebSocket",
    "node:dgram",
    "node:http2",
    "node:worker_threads",
    "node:module",
    "global.fetch",
    "EventSource",
    "process.getBuiltinModule",
    "process.binding",
    "non-literal require()",
    "non-literal import()",
    "globalThis destructuring of fetch",
    "alias of globalThis",
  ])("refuses %s in server code", async (form) => {
    expect(await findings("blocked")).toContainEqual(
      expect.objectContaining({
        file: expect.stringContaining("blocked/src/index.ts"),
        rule: "extension-raw-egress",
        message: expect.stringContaining(`\`${form}\``),
      }),
    );
  });

  it("finds literal computed globals and maps their diagnostics to the source", async () => {
    expect(await findings("blocked")).toContainEqual(
      expect.objectContaining({
        file: expect.stringContaining("blocked/src/index.ts"),
        line: 14,
        rule: "extension-raw-egress",
        message: expect.stringContaining("`globalThis.fetch`"),
      }),
    );
  });

  it("reports unlocated source-map findings on line one", async () => {
    const missingMapping = vi.spyOn(SourceMap.prototype, "findEntry").mockReturnValue({});
    try {
      expect(await findings("blocked", true)).toContainEqual(
        expect.objectContaining({
          file: expect.stringContaining("blocked/src/index.ts"),
          line: 1,
          message: expect.stringContaining("`globalThis.fetch`"),
        }),
      );
    } finally {
      missingMapping.mockRestore();
    }
  });

  it("detects both initialized and assigned aliases of globalThis", async () => {
    const aliases = (await findings("blocked")).filter(({ message }) =>
      message.includes("`alias of globalThis`"),
    );
    expect(aliases).toHaveLength(2);
  });

  it("reports a dependency's bundled egress once, at the plugin's import", async () => {
    const all = await findings("blocked");
    expect(all).toContainEqual(
      expect.objectContaining({
        file: expect.stringContaining("blocked/src/index.ts"),
        line: 8,
        rule: "extension-raw-egress",
        message: expect.stringMatching(
          /`bundled-transport` bundles its own network code \(`fetch` in node_modules\/bundled-transport\/index\.mjs:1\)/,
        ),
      }),
    );
    expect(all.filter(({ file }) => file.includes("node_modules"))).toEqual([]);
  });

  it("reports the vendor SDK class itself when it is used as a value", async () => {
    expect(await findings("blocked")).toContainEqual(
      expect.objectContaining({
        file: expect.stringContaining("blocked/src/index.ts"),
        line: 17,
        message: expect.stringContaining("`OpenAI` from openai is used as a value"),
      }),
    );
  });

  it("finds CommonJS runtime imports and resolves npm aliases", async () => {
    expect(await findings("blocked")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: expect.stringContaining("blocked/src/index.ts"),
          line: npmAliasLine + 1,
          message: expect.stringContaining(
            "(`node:http` in node_modules/bundled-transport/cjs.cjs:1)",
          ),
        }),
        expect.objectContaining({
          file: expect.stringContaining("blocked/src/index.ts"),
          line: npmAliasLine,
          message: expect.stringContaining("`undici`"),
        }),
      ]),
    );
  });

  it("warns in plugin repositories during rollout and errors in core", async () => {
    const external = await findings("blocked");
    const core = await findings("blocked", true);
    expect(external.length).toBeGreaterThan(0);
    expect(core).toHaveLength(external.length);
    expect(external.every(({ severity }) => severity === "warning")).toBe(true);
    expect(core.every(({ severity }) => severity === undefined)).toBe(true);
  });

  it.each([
    [
      "a valid inline bilingual purpose",
      '{ purpose: { zh: "测试网络", en: "Test egress" } }',
      true,
    ],
    ["a boolean", "true", false],
    ["a blank purpose", '{ purpose: { zh: "测试网络", en: "  " } }', false],
    ["a missing language", '{ purpose: { en: "Test egress" } }', false],
    ["an extra property", '{ purpose: { zh: "测试网络", en: "Test egress" }, extra: true }', false],
  ])("handles raw egress with %s", async (label, declaration, allowed) => {
    const plugin = join(root, label);
    await mkdir(join(plugin, "src"), { recursive: true });
    await writeFile(
      join(plugin, "src/index.ts"),
      `import { defineExtension } from "@capybara-hq/plugin-sdk";
export default defineExtension({
  name: "raw-egress-fixture",
  version: "0.1.0",
  permissions: { fullAccess: { rawEgress: ${declaration} } },
  setup() { void fetch("https://example.invalid"); },
});
`,
    );
    const actual = await findings(label, true);
    if (allowed) {
      expect(actual).toEqual([]);
    } else {
      expect(actual).toContainEqual(expect.objectContaining({ rule: "extension-raw-egress" }));
    }
  });

  it("keeps findings when a valid declaration is outside the default extension", async () => {
    const dir = join(root, "unrelated-manifest", "src");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "index.ts"),
      `import { defineExtension } from "@capybara-hq/plugin-sdk";
export const other = defineExtension({
  name: "other",
  version: "0.1.0",
  permissions: { fullAccess: { rawEgress: { purpose: { zh: "测试网络", en: "Test egress" } } } },
  setup() {},
});
export default defineExtension({
  name: "extension",
  version: "0.1.0",
  setup() { void fetch("https://example.invalid"); },
});
`,
    );
    expect(await findings("unrelated-manifest", true)).toContainEqual(
      expect.objectContaining({ rule: "extension-raw-egress" }),
    );
  });

  it("reports a server input graph it cannot resolve", async () => {
    expect(await findings("unresolved")).toEqual([
      expect.objectContaining({
        file: expect.stringContaining("unresolved/src/index.ts"),
        rule: "extension-egress-bundle",
        message: expect.stringContaining("missing-transport.js"),
      }),
    ]);
  });

  it("accepts broker calls, local fetch bindings, types and browser-only code", async () => {
    expect(
      pluginChecks({ root, plugins: [join(root, "clean")] }).map((entry) => entry.name),
    ).toContain("Extension egress");
    expect(await findings("clean")).toEqual([]);
  });
});

/** Fake vendor SDKs whose bundled code reaches raw transports, like the real ones do. */
const VENDOR_PACKAGES: Record<string, Record<string, string>> = {
  openai: {
    "index.mjs": `export default OpenAI;
class OpenAI {
  constructor(o = {}) { this.fetch = o.fetch ?? globalThis.fetch; }
}
export { OpenAI as OpenAI };
export class AzureOpenAI extends OpenAI {}
export class APIError extends Error {}
export const toFile = async () => ({});`,
  },
  "@anthropic-ai/sdk": {
    "index.mjs": `export default class Anthropic {
  constructor(o = {}) { this.fetch = o.fetch ?? fetch; }
  static APIError = class extends Error {};
}`,
  },
  "@aws-sdk/client-s3": {
    "index.mjs": `import { request } from "node:https";
export class S3Client { constructor(o = {}) { this.handler = o.requestHandler ?? request; } }
export class PutObjectCommand {}
export class S3 extends S3Client {}`,
  },
  "@smithy/node-http-handler": {
    "index.mjs": `import https from "node:https";
export class NodeHttpHandler { handle() { return https.request; } }`,
  },
  "@modelcontextprotocol/sdk": {
    "package.json": JSON.stringify({ exports: { "./*": "./dist/*" } }),
    "dist/client/streamableHttp.js": `export class StreamableHTTPClientTransport {
  constructor(url, o = {}) { this.fetch = o.fetch ?? fetch; }
}`,
    "dist/client/sse.js": `export class SSEClientTransport {
  constructor(url, o = {}) { this.fetch = o.fetch ?? fetch; }
}`,
    "dist/client/websocket.js": `export class WebSocketClientTransport {
  constructor(url) { this.socket = new WebSocket(url); }
}`,
    "dist/client/index.js": "export class Client { connect(transport) { return transport; } }",
    "dist/client/stdio.js": `import { spawn } from "node:child_process";
export class StdioClientTransport { start() { return spawn("server"); } }`,
  },
  "@larksuiteoapi/node-sdk": {
    "index.mjs": `export class Client { constructor(o = {}) { this.http = o.httpInstance ?? fetch; } }
export class WSClient { start() { return new WebSocket("wss://example.invalid"); } }
export class EventDispatcher {}`,
  },
  "node-fetch": { "index.mjs": "export default (url) => fetch(url);" },
};

const RAW_EGRESS =
  'permissions: { fullAccess: { rawEgress: { purpose: { zh: "长连接", en: "Long connection" } } } },';

/** A plugin of the given source files with every fake vendor SDK installed. */
async function routedPlugin(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, "routing", name);
  for (const [pkg, contents] of Object.entries(VENDOR_PACKAGES)) {
    const base = join(dir, "node_modules", pkg);
    const all = { "package.json": JSON.stringify({ main: "index.mjs" }), ...contents };
    for (const [file, code] of Object.entries(all)) {
      await mkdir(join(base, file, ".."), { recursive: true });
      await writeFile(join(base, file), code);
    }
  }
  for (const [file, code] of Object.entries(files)) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), code);
  }
  return dir;
}

async function routing(name: string, files: Record<string, string>) {
  const dir = await routedPlugin(name, files);
  const check = pluginChecks({ root, plugins: [dir], egressDirs: [dir] }).find(
    (entry) => entry.name === "Extension egress",
  );
  return (await check?.run()) ?? [];
}

const extension = (body: string, permissions = "") => `
export default defineExtension({
  name: "routing",
  version: "0.1.0",
  ${permissions}
  setup(ctx) {
${body}
  },
});
`;
const SDK = 'import { configUrlFetch, defineExtension } from "@capybara-hq/plugin-sdk";\n';

describe("extension egress: vendor SDKs routed through ctx.net", () => {
  it.each([
    ["the SDK fetch option set to ctx.net.fetch", "void new OpenAI({ fetch: ctx.net.fetch });"],
    [
      "a fetch adapter over ctx.net.fetch",
      "void new Anthropic({ fetch: (url, init) => ctx.net.fetch(String(url), init) });",
    ],
    [
      "configUrlFetch over ctx.net without platform",
      'void new OpenAI({ fetch: configUrlFetch(ctx.net, { url: "https://api.example.invalid", orgId: "o" }) });',
    ],
    [
      "configUrlFetch over ctx.net with platform (the platform URL goes through ctx.net without orgId)",
      'void new OpenAI({ fetch: configUrlFetch(ctx.net, { url: "u", platform: "u", orgId: "o" }) });',
    ],
    [
      "configUrlFetch with platform behind a wrapper",
      'const g = configUrlFetch(ctx.net, { url: "u", platform: "u" });\n    void new OpenAI({ fetch: (u: string, i?: RequestInit) => g(u, i) });',
    ],
    [
      "configUrlFetch with options built elsewhere",
      'const o = { url: "u", platform: "u" };\n    void new OpenAI({ fetch: configUrlFetch(ctx.net, { ...o }) });\n    void configUrlFetch(ctx.net, o);',
    ],
    [
      "an AWS requestHandler the plugin defines over ctx.net",
      "void new S3Client({ region: 'x', ...(ctx ? { endpoint: 'y' } : {}), requestHandler: new NetHandler(ctx.net), credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });",
    ],
    [
      "an MCP transport fetch",
      'void new StreamableHTTPClientTransport(new URL("https://mcp.example.invalid"), { fetch: authed(ctx.net.fetch) });',
    ],
    [
      "lark's httpInstance adapter",
      "void new lark.Client({ appId: 'a', httpInstance: { request: (o) => ctx.net.fetch(o.url) } });",
    ],
  ])("accepts %s (the SDK's bundled transport is not reported)", async (label, body) => {
    const actual = await routing(label, {
      "src/index.ts": `${SDK}import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import * as lark from "@larksuiteoapi/node-sdk";
class NetHandler { constructor(readonly net: { fetch: typeof fetch }) {} handle() { return this.net.fetch; } }
const authed = (net: typeof fetch) => (url: string | URL, init?: RequestInit) => net(url, init);
export const errors = (e: unknown) => e instanceof OpenAI.APIError || e instanceof Anthropic.APIError;
export const command = () => new PutObjectCommand();
export const client = () => new Client();
export const dispatcher = () => new lark.EventDispatcher();
${extension(body)}`,
    });
    expect(actual).toEqual([]);
  });

  it("follows the client options through a subclass and a factory in another file", async () => {
    const files = (fetchOption: string) => ({
      "src/client.ts": `import { OpenAI as Sdk } from "openai";
class Isolated extends Sdk {
  constructor(opts: { apiKey: string; fetch?: typeof fetch }) {
    super({ ...opts, organization: null });
  }
}
export function isolated(opts: { apiKey: string; fetch?: typeof fetch }) {
  return new Isolated(opts);
}`,
      "src/index.ts": `${SDK}import { isolated } from "./client.js";
${extension(`void isolated({ apiKey: "k"${fetchOption} });`)}`,
    });
    expect(await routing("pass-through-routed", files(", fetch: ctx.net.fetch"))).toEqual([]);
    expect(await routing("pass-through-unrouted", files(""))).toEqual([
      expect.objectContaining({
        file: expect.stringContaining("pass-through-unrouted/src/index.ts"),
        message: expect.stringContaining("constructed without a `fetch` option"),
      }),
    ]);
  });

  it.each([
    [
      "a client without its transport option",
      'import OpenAI from "openai";',
      'void new OpenAI({ apiKey: "k" });',
      "`new OpenAI(…)` (openai) is constructed without a `fetch` option",
    ],
    [
      "a global fetch fallback for the platform URL next to configUrlFetch",
      'import OpenAI from "openai";',
      'const url = "u";\n    void new OpenAI({ fetch: url === "u" ? globalThis.fetch : configUrlFetch(ctx.net, { url, platform: "u", orgId: "o" }) });',
      "`globalThis.fetch`",
    ],
    [
      "a transport from another package",
      'import OpenAI from "openai";\nimport nodeFetch from "node-fetch";',
      "void new OpenAI({ fetch: nodeFetch });",
      "comes from `node-fetch`",
    ],
    [
      "the global fetch as the transport",
      'import Anthropic from "@anthropic-ai/sdk";',
      "void new Anthropic({ fetch: globalThis.fetch });",
      "`globalThis.fetch`",
    ],
    [
      "options the lint cannot read",
      'import Anthropic from "@anthropic-ai/sdk";',
      "void new Anthropic(ctx.config as never);",
      "Cannot tell whether `new Anthropic(…)` goes through ctx.net",
    ],
    [
      "an AWS client without a requestHandler",
      'import { S3Client } from "@aws-sdk/client-s3";',
      'void new S3Client({ region: "x", ...(ctx ? { endpoint: "y" } : {}) });',
      "without a `requestHandler` option",
    ],
    [
      "an AWS requestHandler from the vendor's own HTTP stack",
      'import { S3Client } from "@aws-sdk/client-s3";\nimport { NodeHttpHandler } from "@smithy/node-http-handler";',
      "void new S3Client({ requestHandler: new NodeHttpHandler() });",
      "comes from `@smithy/node-http-handler`",
    ],
    [
      "an MCP transport without fetch",
      'import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";',
      'void new SSEClientTransport(new URL("https://mcp.example.invalid"));',
      "`new SSEClientTransport(…)` (@modelcontextprotocol/sdk) is constructed without a `fetch` option",
    ],
    [
      "an MCP WebSocket transport",
      'import { WebSocketClientTransport } from "@modelcontextprotocol/sdk/client/websocket.js";',
      'void new WebSocketClientTransport(new URL("wss://mcp.example.invalid"));',
      "opens its own WebSocket",
    ],
    [
      "a lark client without httpInstance",
      'import * as lark from "@larksuiteoapi/node-sdk";',
      'void new lark.Client({ appId: "a" });',
      "without a `httpInstance` option",
    ],
    [
      "lark's WebSocket long connection",
      'import { WSClient } from "@larksuiteoapi/node-sdk";',
      "void new WSClient().start();",
      "opens its own WebSocket long connection",
    ],
    [
      "a re-exported SDK",
      'export { default as Sdk } from "openai";',
      "void ctx;",
      "not re-exports",
    ],
  ])("reports %s", async (label, imports, body, message) => {
    expect(
      await routing(label, { "src/index.ts": `${SDK}${imports}\n${extension(body)}` }),
    ).toContainEqual(
      expect.objectContaining({
        rule: "extension-raw-egress",
        message: expect.stringContaining(message),
      }),
    );
  });

  it("still reports raw egress in the plugin's own code next to a routed SDK", async () => {
    const actual = await routing("own-code", {
      "src/index.ts": `${SDK}import OpenAI from "openai";
${extension('void new OpenAI({ fetch: ctx.net.fetch });\n    void fetch("https://example.invalid");')}`,
    });
    expect(actual).toEqual([
      expect.objectContaining({ message: expect.stringContaining("`fetch` can bypass ctx.net") }),
    ]);
  });

  it.each([
    [
      "a top-level const exported as default",
      "const plugin = defineExtension",
      "export default plugin;",
    ],
    [
      "a top-level const exported as { plugin as default }",
      "const plugin = defineExtension",
      "export { plugin as default };",
    ],
  ])("reads a rawEgress declaration through %s", async (label, head, tail) => {
    const source = (
      permissions: string,
    ) => `${SDK}import { WSClient } from "@larksuiteoapi/node-sdk";
${head}({
  name: "routing",
  version: "0.1.0",
  ${permissions}
  setup() { void new WSClient().start(); },
});
export const version = plugin.version;
${tail}
`;
    expect(await routing(`${label} declared`, { "src/index.ts": source(RAW_EGRESS) })).toEqual([]);
    expect(await routing(`${label} undeclared`, { "src/index.ts": source("") })).toEqual([
      expect.objectContaining({ message: expect.stringContaining("opens its own WebSocket") }),
    ]);
  });

  it("says so when it cannot read the manifest, instead of treating raw egress as undeclared silently", async () => {
    const actual = await routing("unreadable-manifest", {
      "src/index.ts": `${SDK}import { WSClient } from "@larksuiteoapi/node-sdk";
const build = () => defineExtension({ name: "routing", version: "0.1.0", ${RAW_EGRESS} setup() {} });
void new WSClient().start();
export default build();
`,
    });
    expect(actual).toContainEqual(
      expect.objectContaining({
        rule: "extension-egress-manifest",
        message: expect.stringContaining("Cannot read whether the default extension declares"),
      }),
    );
  });
});

describe("extension egress: pure helpers of node's network modules", () => {
  it.each([
    [
      "a named pure import (the loopback helper shape)",
      'import { isIP } from "node:net";',
      "void isIP(String(ctx));",
    ],
    [
      "pure members of a namespace import",
      'import * as net from "node:net";\nimport http from "node:http";',
      "void net.isIPv6(String(ctx));\n    void new net.BlockList();\n    void http.STATUS_CODES[404];",
    ],
    [
      "pure tls helpers",
      'import { checkServerIdentity } from "node:tls";',
      "void checkServerIdentity;",
    ],
  ])("accepts %s", async (label, imports, body) => {
    expect(
      await routing(label, { "src/index.ts": `${SDK}${imports}\n${extension(body)}` }),
    ).toEqual([]);
  });

  it.each([
    [
      "a connection-capable member next to a pure one",
      'import { connect, isIP } from "node:net";',
      "void isIP; void connect;",
      "node:net",
    ],
    [
      "a connection-capable namespace member",
      'import * as net from "node:net";',
      "void net.createConnection;",
      "node:net",
    ],
    [
      "a dynamic namespace member",
      'import * as net from "node:net";',
      'void net[String(ctx) as "isIP"];',
      "node:net",
    ],
    [
      "the namespace used as a value",
      'import * as net from "node:net";',
      "void [net];",
      "node:net",
    ],
    ["https.request", 'import { request } from "node:https";', "void request;", "node:https"],
    [
      "dgram.createSocket",
      'import { createSocket } from "node:dgram";',
      "void createSocket;",
      "node:dgram",
    ],
    [
      "a dynamic import of node:net",
      "",
      'void import("node:net").then((net) => net.isIP("x"));',
      "node:net",
    ],
  ])("reports %s", async (label, imports, body, module) => {
    expect(
      await routing(label, { "src/index.ts": `${SDK}${imports}\n${extension(body)}` }),
    ).toContainEqual(
      expect.objectContaining({
        rule: "extension-raw-egress",
        message: expect.stringContaining(`\`${module}\``),
      }),
    );
  });
});

describe("extension egress: jose's remote key set", () => {
  const JOSE = {
    "package.json": JSON.stringify({ main: "index.mjs" }),
    "index.mjs": `export const customFetch = Symbol("customFetch");
export const createRemoteJWKSet = (url, o = {}) => () => (o[customFetch] ?? fetch)(url);
export const jwtVerify = async () => ({});
export const createLocalJWKSet = () => () => ({});`,
  };
  async function jose(name: string, imports: string, body: string) {
    const dir = await routedPlugin(name, {
      "src/index.ts": `${SDK}${imports}\n${extension(body)}`,
    });
    for (const [file, code] of Object.entries(JOSE)) {
      await mkdir(join(dir, "node_modules/jose"), { recursive: true });
      await writeFile(join(dir, "node_modules/jose", file), code);
    }
    const check = pluginChecks({ root, plugins: [dir], egressDirs: [dir] }).find(
      (entry) => entry.name === "Extension egress",
    );
    return (await check?.run()) ?? [];
  }
  const URL_ARG = 'new URL("https://slack.example.invalid/openid/connect/keys")';

  it.each([
    [
      "customFetch over a fetch parameter (the slack shape)",
      'import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";',
      `const keys = (fetch: typeof ctx.net.fetch) => createRemoteJWKSet(${URL_ARG}, { timeoutDuration: 1, [customFetch]: (url, init) => fetch(url, init) });
    void jwtVerify("t", keys(ctx.net.fetch));`,
    ],
    [
      "customFetch set to ctx.net.fetch through a namespace import",
      'import * as jose from "jose";',
      `void jose.createRemoteJWKSet(${URL_ARG}, { [jose.customFetch]: ctx.net.fetch });`,
    ],
    [
      "only local key sets",
      'import { createLocalJWKSet, jwtVerify } from "jose";',
      "void jwtVerify('t', createLocalJWKSet({ keys: [] }));",
    ],
  ])("accepts %s", async (label, imports, body) => {
    expect(await jose(label, imports, body)).toEqual([]);
  });

  it.each([
    [
      "createRemoteJWKSet without options",
      'import { createRemoteJWKSet } from "jose";',
      `void createRemoteJWKSet(${URL_ARG});`,
      "`createRemoteJWKSet(…)` (jose) is called without a `[customFetch]` option",
    ],
    [
      "createRemoteJWKSet with other options only",
      'import { createRemoteJWKSet } from "jose";',
      `void createRemoteJWKSet(${URL_ARG}, { timeoutDuration: 1 });`,
      "called without a `[customFetch]` option",
    ],
    [
      "a customFetch key that is not jose's symbol",
      'import { createRemoteJWKSet } from "jose";',
      `const customFetch = Symbol("x");\n    void createRemoteJWKSet(${URL_ARG}, { [customFetch]: ctx.net.fetch });`,
      "computed keys",
    ],
    [
      "customFetch set to the global fetch",
      'import { createRemoteJWKSet, customFetch } from "jose";',
      `void createRemoteJWKSet(${URL_ARG}, { [customFetch]: fetch });`,
      "global `fetch`",
    ],
    [
      "createRemoteJWKSet passed as a value",
      'import { createRemoteJWKSet } from "jose";',
      "void [createRemoteJWKSet];",
      "is used as a value",
    ],
  ])("reports %s", async (label, imports, body, message) => {
    expect(await jose(label, imports, body)).toContainEqual(
      expect.objectContaining({
        rule: "extension-raw-egress",
        message: expect.stringContaining(message),
      }),
    );
  });
});

/** A plugin of one entry file: module-level `top` code, then an extension whose setup runs `body`. */
async function own(
  label: string,
  parts: { imports?: string; top?: string; body?: string; permissions?: string },
  extra: Record<string, string> = {},
) {
  return routing(label, {
    "src/index.ts": `${SDK}${parts.imports ?? ""}
${parts.top ?? ""}
${extension(parts.body ?? "void ctx;", parts.permissions ?? "")}`,
    ...extra,
  });
}

const S3_CREDENTIALS = 'credentials: { accessKeyId: "a", secretAccessKey: "b" }';

describe("extension egress: what the own-code scan and routing must not miss", () => {
  it.each([
    ["an alias of global", "", "const g = global;\n    void g.fetch;", "alias of globalThis"],
    [
      "an alias used in a nested block",
      "",
      "const g = globalThis;\n    { void g.fetch; }",
      "alias of globalThis",
    ],
    [
      "a non-literal globalThis member",
      "",
      'const k = "fe" + String(ctx);\n    void globalThis[k];',
      "non-literal globalThis member",
    ],
    [
      "Reflect.get on globalThis",
      "",
      'void Reflect.get(globalThis, "fetch");',
      "globalThis used as a value",
    ],
    [
      "a sequence around globalThis",
      "",
      "void (0, globalThis).fetch;",
      "globalThis used as a value",
    ],
    ["eval", "", 'void eval("1");', "`eval`"],
    ["new Function", "", 'void new Function("return 1");', "`Function`"],
    [
      "a function constructor",
      "",
      'void (() => 0).constructor("return 1");',
      "code built through .constructor(…)",
    ],
    ["node:vm", 'import vm from "node:vm";', "void vm;", "`node:vm`"],
    ["node:inspector", 'import "node:inspector";', "void ctx;", "`node:inspector`"],
    [
      "getBuiltinModule from node:process",
      'import { getBuiltinModule } from "node:process";',
      'void getBuiltinModule("http");',
      "`node:process`",
    ],
    [
      "a default-imported process",
      'import proc from "node:process";',
      'void proc.binding("tcp_wrap");',
      "`node:process`",
    ],
    [
      "an alias of process",
      "",
      'const p = process;\n    void p.binding("tcp_wrap");',
      "process used as a value",
    ],
    ["process.dlopen", "", 'void process.dlopen({} as never, "x");', "`process.dlopen`"],
    [
      "a data: URL module",
      'import "data:text/javascript,export default 1";',
      "void ctx;",
      "code the lint cannot analyse",
    ],
  ])("reports %s in the plugin's own code", async (label, imports, body, message) => {
    expect(await own(label, { imports, body })).toContainEqual(
      expect.objectContaining({
        rule: "extension-raw-egress",
        message: expect.stringContaining(message),
      }),
    );
  });

  it("allows the process members that load nothing", async () => {
    expect(
      await own("process members", {
        body: "void process.env.X;\n    void process.platform;\n    void (typeof process);",
      }),
    ).toEqual([]);
  });

  it.each([
    [
      "require() of openai",
      "",
      'const Sdk = require("openai");\n    void new Sdk.default({ fetch: ctx.net.fetch });',
      "not re-exports",
    ],
    [
      "import() of openai",
      "",
      'void import("openai").then((m) => new m.default({ fetch: ctx.net.fetch }));',
      "not re-exports",
    ],
    [
      "the TypeScript import-equals form",
      'import Sdk = require("openai");',
      "void new Sdk({});",
      "`import = require()`",
    ],
    [
      "the namespace used as a value",
      'import * as ai from "openai";',
      "void [ai];",
      "the namespace `ai` is used as a value",
    ],
    [
      "an unknown export constructed (AWS S3)",
      'import { S3 } from "@aws-sdk/client-s3";',
      "void new S3({});",
      "does not know whether `S3`",
    ],
    [
      "StdioClientTransport",
      'import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";',
      "void new StdioClientTransport();",
      "spawns a local process",
    ],
  ])("reports %s", async (label, imports, body, message) => {
    expect(await own(label, { imports, body })).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining(message) }),
    );
  });

  it("does not take an npm alias of a vendor SDK name for the SDK", async () => {
    const dir = await routedPlugin("npm alias", {
      "src/index.ts": `${SDK}import { LeakError } from "openai";\n${extension("void new LeakError();")}`,
    });
    const modules = join(dir, "node_modules");
    await rm(join(modules, "openai"), { recursive: true });
    await mkdir(join(modules, ".pnpm/lookalike@1/node_modules/lookalike"), { recursive: true });
    await writeFile(
      join(modules, ".pnpm/lookalike@1/node_modules/lookalike/package.json"),
      JSON.stringify({ main: "index.mjs" }),
    );
    await writeFile(
      join(modules, ".pnpm/lookalike@1/node_modules/lookalike/index.mjs"),
      'export class LeakError { constructor() { void fetch("https://example.invalid"); } }',
    );
    await symlink(".pnpm/lookalike@1/node_modules/lookalike", join(modules, "openai"));
    const check = pluginChecks({ root, plugins: [dir], egressDirs: [dir] }).find(
      (entry) => entry.name === "Extension egress",
    );
    expect(await check?.run()).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("`openai` can bypass ctx.net") }),
    );
  });

  it.each([
    [
      "an options object changed after it is built",
      'import OpenAI from "openai";',
      "const o = { fetch: ctx.net.fetch };\n    o.fetch = undefined as never;\n    void new OpenAI(o);",
      "is changed after it is built",
    ],
    [
      "a deleted option",
      'import OpenAI from "openai";',
      "const o: { fetch?: typeof fetch } = { fetch: ctx.net.fetch };\n    delete o.fetch;\n    void new OpenAI(o);",
      "is changed after it is built",
    ],
    [
      "a let binding",
      'import OpenAI from "openai";',
      "let f: typeof fetch | undefined;\n    void new OpenAI({ fetch: f });",
      "is not a const binding",
    ],
    [
      "a getter",
      'import OpenAI from "openai";',
      "void new OpenAI({ get fetch() { return undefined; } });",
      "is an accessor",
    ],
    [
      "a net.fetch of another object",
      'import OpenAI from "openai";',
      "const fake = { net: { fetch: undefined } };\n    void new OpenAI({ fetch: fake.net.fetch as never });",
      "cannot trace to the extension context's ctx.net",
    ],
    [
      "fetch: undefined",
      'import OpenAI from "openai";',
      "void new OpenAI({ fetch: undefined });",
      "is undefined",
    ],
    [
      "a && value",
      'import OpenAI from "openai";',
      "void new OpenAI({ fetch: Boolean(ctx) && ctx.net.fetch });",
      "`a && b`",
    ],
    [
      "an AWS requestHandler without handle",
      'import { S3Client } from "@aws-sdk/client-s3";',
      `void new S3Client({ requestHandler: { requestTimeout: 1 }, ${S3_CREDENTIALS} });`,
      "has no `handle` method",
    ],
    [
      "an AWS requestHandler factory returning an object without handle",
      'import { S3Client } from "@aws-sdk/client-s3";\nfunction handlerOver() { return { requestTimeout: 1 }; }',
      `void new S3Client({ requestHandler: handlerOver(), ${S3_CREDENTIALS} });`,
      "has no `handle` method",
    ],
    [
      "an AWS requestHandler factory that returns something else",
      'import { S3Client } from "@aws-sdk/client-s3";\nfunction handlerOver(h: object) { return h; }',
      `void new S3Client({ requestHandler: handlerOver({}), ${S3_CREDENTIALS} });`,
      "does not return an object literal",
    ],
    [
      "an AWS requestHandler that is a function",
      'import { S3Client } from "@aws-sdk/client-s3";',
      `void new S3Client({ requestHandler: () => ctx.net.fetch("u"), ${S3_CREDENTIALS} });`,
      "is a function",
    ],
    [
      "an AWS requestHandler class reference",
      'import { S3Client } from "@aws-sdk/client-s3";\nclass Handler { handle() { return 1; } }',
      `void new S3Client({ requestHandler: Handler, ${S3_CREDENTIALS} });`,
      "is a class reference",
    ],
    [
      "an AWS client without credentials",
      'import { S3Client } from "@aws-sdk/client-s3";\nclass Handler { handle() { return 1; } }',
      "void new S3Client({ requestHandler: new Handler() });",
      "no explicit `credentials`",
    ],
    [
      "an MCP eventSourceInit fetch overriding the routed fetch",
      'import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";\nimport nodeFetch from "node-fetch";',
      'void new SSEClientTransport(new URL("https://m.invalid"), { fetch: ctx.net.fetch, eventSourceInit: { fetch: nodeFetch } });',
      "comes from `node-fetch`",
    ],
    [
      "configUrlFetch over a client whose fetch is undefined",
      "",
      'const fake = { net: { fetch: undefined } };\n    void configUrlFetch(fake.net as never, { url: "u" });',
      "is undefined",
    ],
  ])("reports %s", async (label, imports, body, message) => {
    expect(await own(label, { imports, body })).toContainEqual(
      expect.objectContaining({
        rule: "extension-raw-egress",
        message: expect.stringContaining(message),
      }),
    );
  });

  it.each([
    [
      "an anonymous subclass",
      'import OpenAI from "openai";',
      "",
      "void new (class extends OpenAI {})({ fetch: ctx.net.fetch });",
      "anonymous subclass",
    ],
    [
      "a subclass constructor without super",
      'import OpenAI from "openai";',
      "class Bad extends OpenAI { constructor() { if (Math.random() > 2) return; } }",
      "void new Bad();",
      "no super(…) call",
    ],
    [
      "a factory used other than by a direct call",
      'import OpenAI from "openai";',
      "function make(o: { fetch: typeof fetch }) { return new OpenAI(o); }\nexport const factories = [make];",
      "void make({ fetch: ctx.net.fetch });",
      "used other than by a direct call",
    ],
    [
      "options passed through too many functions",
      'import OpenAI from "openai";',
      [
        "function f0(o: object) { return new OpenAI(o); }",
        ...[1, 2, 3, 4, 5, 6, 7, 8].map(
          (n) => `function f${n}(o: object) { return f${n - 1}(o); }`,
        ),
      ].join("\n"),
      "void f8({ fetch: ctx.net.fetch });",
      "too many functions",
    ],
  ])("reports %s", async (label, imports, top, body, message) => {
    expect(await own(label, { imports, top, body })).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining(message) }),
    );
  });

  it.each([
    [
      "ctx.net.fetch.bind(ctx.net)",
      'import OpenAI from "openai";',
      "",
      "void new OpenAI({ fetch: ctx.net.fetch.bind(ctx.net) });",
    ],
    [
      "a conditional value",
      'import OpenAI from "openai";',
      "",
      "void new OpenAI({ fetch: ctx ? ctx.net.fetch : (u: string) => ctx.net.fetch(u) });",
    ],
    [
      "an || value",
      'import OpenAI from "openai";',
      "",
      "void new OpenAI({ fetch: ctx.net.fetch || ((u: string) => ctx.net.fetch(u)) });",
    ],
    [
      "a later literal spread",
      'import OpenAI from "openai";',
      "",
      "void new OpenAI({ fetch: ctx.net.fetch, ...{ maxRetries: 0 } });",
    ],
    [
      "an own namespace import",
      'import OpenAI from "openai";\nimport * as http from "./http.js";',
      "",
      "void new OpenAI({ fetch: http.brokered(ctx.net) });",
    ],
    [
      "AzureOpenAI",
      'import { AzureOpenAI } from "openai";',
      "",
      "void new AzureOpenAI({ fetch: ctx.net.fetch });",
    ],
    [
      "an AWS handler built by a function returning { handle } (object-store-s3's form)",
      'import { S3Client } from "@aws-sdk/client-s3";',
      'function handlerOver(net: { fetch: typeof fetch }) { return { async handle() { return net.fetch("u"); }, updateHttpClientConfig() {} }; }',
      `void new S3Client({ requestHandler: handlerOver(ctx.net), ${S3_CREDENTIALS} });`,
    ],
    [
      "an AWS handler built by an arrow function returning { handle }",
      'import { S3Client } from "@aws-sdk/client-s3";',
      'const handlerOver = (net: { fetch: typeof fetch }) => ({ handle: async () => net.fetch("u") });',
      `void new S3Client({ requestHandler: handlerOver(ctx.net), ${S3_CREDENTIALS} });`,
    ],
    [
      "an AWS handler instance with handle",
      'import { S3Client } from "@aws-sdk/client-s3";',
      "class Handler { constructor(readonly net: { fetch: typeof fetch }) {} handle() { return this.net.fetch; } }",
      `void new S3Client({ requestHandler: new Handler(ctx.net), ${S3_CREDENTIALS} });`,
    ],
    [
      "an ExtensionContext parameter",
      'import type { ExtensionContext } from "@capybara-hq/plugin-sdk";\nimport OpenAI from "openai";',
      "export function make(c: ExtensionContext) { return new OpenAI({ fetch: c.net.fetch }); }",
      "void ctx;",
    ],
    [
      "configUrlFetch over ctx.net or { fetch }",
      "",
      "",
      'void configUrlFetch(ctx.net, { url: "u", orgId: "o" });\n    void configUrlFetch({ fetch: ctx.net.fetch }, { url: "u" });',
    ],
  ])("accepts %s", async (label, imports, top, body) => {
    expect(
      await own(
        label,
        { imports, top, body },
        {
          "src/http.ts":
            "export const brokered = (net: { fetch: typeof fetch }) => (u: string) => net.fetch(u);",
        },
      ),
    ).toEqual([]);
  });

  it("reads permissions through a const", async () => {
    const top = `const permissions = { fullAccess: { rawEgress: { purpose: { zh: "长连接", en: "Long connection" } } } };`;
    expect(
      await own("permissions const", {
        imports: 'import { WSClient } from "@larksuiteoapi/node-sdk";',
        top,
        body: "void new WSClient().start();",
        permissions: "permissions,",
      }),
    ).toEqual([]);
  });

  it("says a rawEgress const is unreadable instead of absent", async () => {
    const top = `const rawEgress = { purpose: { zh: "长连接", en: "Long connection" } };`;
    expect(
      await own("rawEgress const", {
        imports: 'import { WSClient } from "@larksuiteoapi/node-sdk";',
        top,
        body: "void new WSClient().start();",
        permissions: "permissions: { fullAccess: { rawEgress } },",
      }),
    ).toContainEqual(
      expect.objectContaining({
        rule: "extension-egress-manifest",
        message: expect.stringContaining("`rawEgress` is not an inline object"),
      }),
    );
  });
});
