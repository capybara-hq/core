import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, SDK_VERSION, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { createLogger } from "../../src/log.js";
import { runConfig } from "../helpers/runs.js";

it("refuses unavailable isolation without evaluating configured third-party code or stopping startup", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-admission-"));
  const entry = join(root, "fixture.mjs");
  const evaluated = join(root, "evaluated");
  try {
    await mkdir(join(root, ".capybara-plugin"));
    const extension = defineExtension({
      name: "isolated-fixture",
      version: "0.0.1",
      sdk: `^${SDK_VERSION}`,
      provides: [],
      setup() {},
    });
    await writeFile(
      join(root, ".capybara-plugin/plugin.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: extension.name,
        version: extension.version,
        publisher: "Fixture",
        description: "Exercise isolated startup admission",
        extension: { entry: "./fixture.mjs", manifest: staticManifestOf(extension) },
      }),
    );
    await writeFile(
      entry,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(evaluated)}, "loaded");
export default ${JSON.stringify(staticManifestOf(extension))};`,
    );
    const seen: string[] = [];
    const app = await startKernelApp(
      runConfig({ pg: postgres.url, redis: redis.url }, { extensions: [entry], roles: ["api"] }),
      { env: {}, logger: createLogger("warn", { write: (line) => seen.push(line) }) },
      { signals: new EventEmitter() },
    );
    try {
      expect(app.get(ExtensionHost).current(extension.name)).toBeUndefined();
      expect(
        seen.some((line) => line.includes("isolated extension supervisor is not configured")),
      ).toBe(true);
      await expect(readFile(evaluated)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await closeKernelApp(app);
    }
  } finally {
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { recursive: true, force: true })]);
  }
});
