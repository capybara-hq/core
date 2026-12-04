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
    "openai",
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
    "alias of globalThis accessing fetch",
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
      message.includes("`alias of globalThis accessing fetch`"),
    );
    expect(aliases).toHaveLength(2);
  });

  it("follows runtime dependencies into the server bundle", async () => {
    expect(await findings("blocked")).toContainEqual(
      expect.objectContaining({
        file: expect.stringContaining("node_modules/bundled-transport/index.mjs"),
        line: 1,
        rule: "extension-raw-egress",
        message: expect.stringContaining("`fetch`"),
      }),
    );
  });

  it("finds CommonJS runtime imports and resolves npm aliases", async () => {
    expect(await findings("blocked")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: expect.stringContaining("bundled-transport/cjs.cjs"),
          message: expect.stringContaining("`node:http`"),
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
