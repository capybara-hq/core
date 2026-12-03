import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { expect, it } from "vitest";
import { closeKernelApp, startKernelApp } from "../../src/app.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import {
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "../../src/extensions/isolated/configured-package.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig } from "../helpers/runs.js";

it("stages a validated snapshot after its source archive is replaced", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-snapshot-"));
  const archive = join(root, "fixture.tgz");
  const code = 'throw new Error("The static archive must not be evaluated");';
  try {
    await writeFile(
      archive,
      await pluginTgz({
        manifest: { name: "archive-fixture" },
        extension: { entry: code },
      }),
    );
    const snapshot = await readConfiguredExtensionPackage(pathToFileURL(archive).href, root);
    expect(snapshot.archiveUrl).toBe(pathToFileURL(archive).href);
    expect(snapshot.review.section.name).toBe("archive-fixture");
    snapshot.bytes().fill(0);
    await writeFile(archive, "replacement");
    const staged = await stageConfiguredExtensionPackage(snapshot, join(root, "cache"));
    expect(staged.root).toMatch(/cache[/\\]archive-fixture/);
    expect(await readFile(fileURLToPath(staged.entryUrl), "utf8")).toBe(code);
    await expect(readConfiguredExtensionPackage("fixture.tgz", root)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("limits archive size and refuses symlinks, live entries, and network URLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-source-"));
  try {
    const archive = join(root, "fixture.tgz");
    await writeFile(archive, "larger than limit");
    await symlink(archive, join(root, "symlink.tgz"));
    await expect(readConfiguredExtensionPackage("fixture.tgz", root, 1)).rejects.toThrow(
      "package size limit",
    );
    await expect(readConfiguredExtensionPackage("symlink.tgz", root)).rejects.toThrow();
    await expect(readConfiguredExtensionPackage("fixture.mjs", root)).rejects.toThrow(
      "packed .tgz",
    );
    await expect(
      readConfiguredExtensionPackage("https://example.test/fixture.tgz", root),
    ).rejects.toThrow("local");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses unavailable isolation without evaluating configured third-party code or stopping startup", async () => {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-isolated-admission-"));
  const archive = join(root, "fixture.tgz");
  const evaluated = join(root, "evaluated");
  const name = "isolated-fixture";
  try {
    await writeFile(
      archive,
      await pluginTgz({
        manifest: { name },
        extension: {
          entry: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(evaluated)}, "loaded");
throw new Error("The fixture must be supervised before execution");`,
        },
      }),
    );
    const seen: string[] = [];
    const app = await startKernelApp(
      runConfig(
        { pg: postgres.url, redis: redis.url },
        {
          extensions: [archive],
          extensionHost: { dir: join(root, "cache") },
          roles: ["api"],
        },
      ),
      { env: {}, logger: createLogger("warn", { write: (line) => seen.push(line) }) },
      { signals: new EventEmitter() },
    );
    try {
      expect(app.get(ExtensionHost).current(name)).toBeUndefined();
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
