import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pluginChecks } from "../src/check/run.js";

let root: string;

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
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function findings(plugin: string) {
  const check = pluginChecks({ root, plugins: [join(root, plugin)] }).find(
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
