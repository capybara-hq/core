import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewedMigrationError, readMigrationFiles } from "../../src/db/migrator.js";
import { readMigrationSql } from "../../src/extensions/package.js";

// The swap test wraps `open` so a file changes on disk right after its bytes were read.
const swap = vi.hoisted(() => ({
  after: undefined as undefined | ((path: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      const readFile = handle.readFile.bind(handle);
      return Object.assign(handle, {
        readFile: async (...rest: Parameters<typeof handle.readFile>) => {
          const bytes = await readFile(...rest);
          await swap.after?.(String(args[0]));
          return bytes;
        },
      });
    },
  };
});

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const INIT = "CREATE TABLE IF NOT EXISTS items (id bigint PRIMARY KEY);\n";
const EVIL = "DROP TABLE IF EXISTS items;\n";

let root: string;
let dir: string;
const reviewed = () => ({
  path: "migrations",
  files: new Map([
    ["migrations/0001_init.sql", sha256(INIT)],
    ["dist/index.mjs", sha256("export default {};")],
  ]),
});

beforeEach(async () => {
  root = await fsp.mkdtemp(join(tmpdir(), "reviewed-migrations-"));
  dir = join(root, "migrations");
  await fsp.mkdir(dir);
  await fsp.writeFile(join(dir, "0001_init.sql"), INIT);
  swap.after = undefined;
});
afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe("readMigrationFiles with reviewed digests", () => {
  it("returns the reviewed SQL", async () => {
    expect(await readMigrationFiles(dir, "plugin_demo", reviewed())).toEqual([
      { name: "0001_init.sql", content: INIT },
    ]);
  });

  it("refuses a migration file whose bytes differ from the reviewed digest", async () => {
    await fsp.writeFile(join(dir, "0001_init.sql"), EVIL);
    await expect(readMigrationFiles(dir, "plugin_demo", reviewed())).rejects.toThrow(
      /0001_init\.sql was modified/,
    );
  });

  it("refuses a planted migration file the review does not list", async () => {
    await fsp.writeFile(join(dir, "0002_planted.sql"), EVIL);
    await expect(readMigrationFiles(dir, "plugin_demo", reviewed())).rejects.toThrow(
      /0002_planted\.sql is not reviewed/,
    );
  });

  it("refuses when a reviewed migration file is missing", async () => {
    await fsp.rm(join(dir, "0001_init.sql"));
    await expect(readMigrationFiles(dir, "plugin_demo", reviewed())).rejects.toThrow(
      /0001_init\.sql is missing/,
    );
  });

  it("refuses a link even to a file with the reviewed bytes", async () => {
    const outside = join(root, "outside.sql");
    await fsp.writeFile(outside, INIT);
    await fsp.rm(join(dir, "0001_init.sql"));
    await fsp.symlink(outside, join(dir, "0001_init.sql"));
    await expect(readMigrationFiles(dir, "plugin_demo", reviewed())).rejects.toThrow(
      ReviewedMigrationError,
    );
  });

  it("refuses a FIFO without blocking on it", async () => {
    await fsp.rm(join(dir, "0001_init.sql"));
    await promisify(execFile)("mkfifo", [join(dir, "0001_init.sql")]);
    await expect(readMigrationFiles(dir, "plugin_demo", reviewed())).rejects.toThrow(
      /0001_init\.sql is not a regular file/,
    );
  });

  it("refuses a migrations directory that is a link", async () => {
    await fsp.rename(dir, join(root, "elsewhere"));
    await fsp.symlink(join(root, "elsewhere"), dir);
    await expect(readMigrationFiles(dir, "plugin_demo", reviewed())).rejects.toThrow(
      /not a directory/,
    );
  });

  it("uses the bytes it checked: a file swapped after the read changes nothing", async () => {
    swap.after = async (path) => {
      if (path.endsWith("0001_init.sql")) await fsp.writeFile(path, EVIL);
    };
    expect(await readMigrationFiles(dir, "plugin_demo", reviewed())).toEqual([
      { name: "0001_init.sql", content: INIT },
    ]);
    // the swap did happen on disk
    expect(await fsp.readFile(join(dir, "0001_init.sql"), "utf8")).toBe(EVIL);
  });
});

describe("readMigrationSql with reviewed digests", () => {
  it("computes from the checked SQL and refuses a tampered or planted file", async () => {
    const section = { migrations: "./migrations" };
    expect(await readMigrationSql(root, section, reviewed().files)).toEqual([
      { file: "0001_init.sql", sql: INIT },
    ]);
    await fsp.writeFile(join(dir, "0002_planted.sql"), EVIL);
    await expect(readMigrationSql(root, section, reviewed().files)).rejects.toThrow(
      /0002_planted\.sql is not reviewed/,
    );
    await fsp.rm(join(dir, "0002_planted.sql"));
    await fsp.writeFile(join(dir, "0001_init.sql"), EVIL);
    await expect(readMigrationSql(root, section, reviewed().files)).rejects.toThrow(
      /0001_init\.sql was modified/,
    );
  });
});
