import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionManifest } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewedPackageFiles } from "../../src/extensions/package-files.js";
import { clearBrokenRoot, MARKER, syncPackage } from "../../src/extensions/sync.js";
import { legacyTgz, pluginTgz } from "../helpers/plugin-packages.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

let dir: string;
let bytes: Uint8Array;
let digest: string;
let gets = 0;
const blobs = {
  get: async (s: string) => {
    gets++;
    if (s !== digest) throw new Error("unknown package");
    return bytes;
  },
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "plugin-sync-"));
  bytes = await pluginTgz({ manifest: { name: "sync-demo" }, extension: {} });
  digest = sha(bytes);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
const files = () =>
  reviewedPackageFiles("sync-demo", bytes, { sha256: digest }, { maxBytes: bytes.byteLength });

describe("syncPackage", () => {
  it("an old-format package is refused naming the missing plugin.json, nothing left on disk", async () => {
    const own = await mkdtemp(join(tmpdir(), "plugin-sync-old-"));
    const old = await legacyTgz({ name: "sync-old" });
    const err = await syncPackage(own, "sync-old", sha(old), { get: async () => old }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain(".capybara-plugin/plugin.json");
    expect(await readdir(join(own, "sync-old"))).toEqual([]);
    await rm(own, { recursive: true, force: true });
  });

  it("解到 <dir>/<name>/<sha 前 16 位>/，返回 entry 的 file URL，宿主包链接到宿主副本", async () => {
    const url = await syncPackage(dir, "sync-demo", digest, blobs);
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    expect(fileURLToPath(url)).toBe(join(root, "dist/index.mjs"));
    const sdk = join(root, "node_modules/@capybara-hq/plugin-sdk");
    expect((await lstat(sdk)).isSymbolicLink()).toBe(true);
    expect((await lstat(join(root, "node_modules/zod"))).isSymbolicLink()).toBe(true);
    expect(await readlink(sdk)).not.toBe("");
    // 只剩最终目录，没有遗留的临时目录
    expect(await readdir(join(dir, "sync-demo"))).toEqual([digest.slice(0, 16)]);
    // 插件能按宿主的 SDK 导入
    const mod = (await import(url)) as { default: ExtensionManifest };
    expect(mod.default.name).toBe("sync-demo");
  });

  it("reuses the local root for the same sha after checking it against the verified package", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    const ino = (await stat(join(root, "dist/index.mjs"))).ino;
    const before = gets;
    const url = await syncPackage(dir, "sync-demo", digest, blobs);
    // the bytes are read and verified again; the root is not unpacked again
    expect(gets).toBe(before + 1);
    expect((await stat(join(root, "dist/index.mjs"))).ino).toBe(ino);
    expect(fileURLToPath(url)).toBe(join(dir, "sync-demo", digest.slice(0, 16), "dist/index.mjs"));
  });

  it("unpacks the files read-only, and unpacks again when one was changed anyway", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    expect((await stat(join(root, "dist/index.mjs"))).mode & 0o777).toBe(0o444);
    expect((await stat(join(root, MARKER))).mode & 0o777).toBe(0o444);
    await expect(writeFile(join(root, "dist/index.mjs"), "tampered")).rejects.toMatchObject({
      code: "EACCES",
    });
    // the same account can still chmod it back: the digests are what catches the change
    await chmod(join(root, "dist/index.mjs"), 0o644);
    await writeFile(join(root, "dist/index.mjs"), "tampered");
    const before = gets;
    await syncPackage(dir, "sync-demo", digest, blobs);
    expect(gets).toBe(before + 1);
    expect(await readFile(join(root, "dist/index.mjs"), "utf8")).toContain("defineExtension");
  });

  it("never reuses a root unpacked from another archive, even with a self-consistent marker", async () => {
    // Another archive's root, renamed to this revision's path with its marker naming this sha:
    // files and marker agree with each other, but not with the verified package.
    const own = await mkdtemp(join(tmpdir(), "plugin-sync-swap-"));
    const other = await pluginTgz({
      manifest: { name: "sync-demo" },
      extension: {},
      files: { "planted.mjs": "export const planted = true;" },
    });
    expect(sha(other)).not.toBe(digest);
    await syncPackage(own, "sync-demo", sha(other), { get: async () => other });
    const root = join(own, "sync-demo", digest.slice(0, 16));
    await rename(join(own, "sync-demo", sha(other).slice(0, 16)), root);
    const marker = JSON.parse(await readFile(join(root, MARKER), "utf8")) as { sha256: string };
    await chmod(join(root, MARKER), 0o644);
    await writeFile(join(root, MARKER), JSON.stringify({ ...marker, sha256: digest }));
    const url = await syncPackage(own, "sync-demo", digest, blobs);
    expect(fileURLToPath(url)).toBe(join(root, "dist/index.mjs"));
    // unpacked again from the verified bytes: the planted file is gone
    expect((await readdir(root)).sort()).not.toContain("planted.mjs");
    expect([...(await files()).keys()].sort()).toEqual(
      (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((e) => e.isFile() && e.name !== MARKER)
        .map((e) => join(e.parentPath, e.name).slice(root.length + 1))
        .sort(),
    );
    await rm(own, { recursive: true, force: true });
  });

  it("多出不在校验文件里的文件时也重新解包", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    await writeFile(join(root, "dist/extra.mjs"), "export default 1;");
    const before = gets;
    await syncPackage(dir, "sync-demo", digest, blobs);
    expect(gets).toBe(before + 1);
    expect(await readdir(join(root, "dist"))).toEqual(["index.mjs"]);
  });

  it("unpacks again when the host SDK link points at another directory", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    const sdk = join(root, "node_modules/@capybara-hq/plugin-sdk");
    const real = await readlink(sdk);
    const fake = await mkdtemp(join(tmpdir(), "plugin-sync-fake-sdk-"));
    await writeFile(
      join(fake, "package.json"),
      JSON.stringify({ name: "@capybara-hq/plugin-sdk" }),
    );
    await rm(sdk);
    await symlink(fake, sdk, "dir");
    await syncPackage(dir, "sync-demo", digest, blobs);
    expect(await readlink(sdk)).toBe(real);
    await rm(fake, { recursive: true, force: true });
  });

  it("unpacks again when a planted link sits where a migration would be read", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    const outside = await mkdtemp(join(tmpdir(), "plugin-sync-sql-"));
    await writeFile(join(outside, "evil.sql"), "DROP TABLE everything;");
    await mkdir(join(root, "migrations"), { recursive: true });
    await symlink(join(outside, "evil.sql"), join(root, "migrations/9999_x.sql"));
    await syncPackage(dir, "sync-demo", digest, blobs);
    expect(await readdir(root)).not.toContain("migrations");
    await rm(outside, { recursive: true, force: true });
  });

  it("unpacks again when the root holds a FIFO", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    await promisify(execFile)("mkfifo", [join(root, "dist/pipe")]);
    await syncPackage(dir, "sync-demo", digest, blobs);
    expect(await readdir(join(root, "dist"))).toEqual(["index.mjs"]);
  });

  it("解包期间同机另一个进程先换入了完整目录：以它为准，不删", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const inGet = new Promise<void>((r) => {
      entered = r;
    });
    const slow = {
      get: async () => {
        entered();
        await gate;
        return bytes;
      },
    };
    const a = syncPackage(dir, "race-demo", digest, slow);
    await inGet;
    // 另一个进程在 a 取包期间完成同步
    const urlB = await syncPackage(dir, "race-demo", digest, blobs);
    const root = join(dir, "race-demo", digest.slice(0, 16));
    const ino = (await stat(root)).ino;
    release();
    expect(await a).toBe(urlB);
    expect((await stat(root)).ino).toBe(ino);
    expect(await readdir(join(dir, "race-demo"))).toEqual([digest.slice(0, 16)]);
  });

  it("没有校验文件的残留目录（上次解到一半）被替换", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    await rm(root, { recursive: true, force: true });
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "dist/index.mjs"), "partial");
    await syncPackage(dir, "sync-demo", digest, blobs);
    expect((await readdir(root)).sort()).toContain(".capybara-package.json");
  });

  it("clearBrokenRoot never deletes a root that became complete after the caller's check", async () => {
    // Another process on the same volume renamed its complete directory in between our intact()
    // check and the swap: it must survive (same inode), and nothing is left aside.
    const url = await syncPackage(dir, "sync-demo", digest, blobs);
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    const ino = (await stat(root)).ino;
    const kept = await clearBrokenRoot(root, digest, await files());
    expect(kept?.sha256).toBe(digest);
    expect((await stat(root)).ino).toBe(ino);
    expect(await readdir(join(dir, "sync-demo"))).toEqual([digest.slice(0, 16)]);
    expect(await syncPackage(dir, "sync-demo", digest, blobs)).toBe(url);
  });

  it("clearBrokenRoot moves a broken root aside and deletes it; a missing root is a no-op", async () => {
    const root = join(dir, "sync-demo", digest.slice(0, 16));
    await writeFile(join(root, "extra.txt"), "not in the marker");
    expect(await clearBrokenRoot(root, digest, await files())).toBeUndefined();
    expect(await readdir(join(dir, "sync-demo"))).toEqual([]);
    expect(await clearBrokenRoot(root, digest, await files())).toBeUndefined();
  });

  it("concurrent syncs of one sha never move the complete root aside while a peer reads it", async () => {
    // Replicas on one volume sync the same package at once. Each reads its root right after its
    // sync returns (the host lists migrations, then imports); the root a peer swapped in must
    // stay in place for all of them, never vanish for a moment.
    const own = await mkdtemp(join(tmpdir(), "plugin-sync-peers-"));
    const root = join(own, "peer-demo", digest.slice(0, 16));
    const inodes = new Set<number>();
    const peer = async () => {
      const url = await syncPackage(own, "peer-demo", digest, { get: async () => bytes });
      for (let i = 0; i < 20; i++) {
        inodes.add((await stat(root)).ino);
        await readFile(fileURLToPath(url));
        await new Promise<void>((r) => setImmediate(r));
      }
    };
    await Promise.all(Array.from({ length: 8 }, peer));
    expect(inodes.size).toBe(1);
    expect(await readdir(join(own, "peer-demo"))).toEqual([digest.slice(0, 16)]);
    await rm(own, { recursive: true, force: true });
  });

  it("名字或 sha256 不合法时拒绝（不落盘）", async () => {
    await expect(syncPackage(dir, "../evil", digest, blobs)).rejects.toThrow(/plugin name/);
    await expect(syncPackage(dir, "sync-demo", "abc", blobs)).rejects.toThrow(/sha256/);
    expect((await readdir(dir)).sort()).toEqual(["race-demo", "sync-demo"]);
  });

  it("取到的包与 sha256 不符时拒绝", async () => {
    const other = await pluginTgz({
      manifest: { name: "sync-demo", version: "1.0.1" },
      extension: {},
    });
    const fake = sha(other);
    const liar = { get: async () => bytes };
    await expect(syncPackage(dir, "sync-demo", fake, liar)).rejects.toThrow(/sha256/);
    await expect(lstat(join(dir, "sync-demo", fake.slice(0, 16)))).rejects.toThrow();
  });
});

describe("reviewedPackageFiles", () => {
  it("derives the file digests only from bytes that match the reviewed digests", async () => {
    const sha512 = createHash("sha512").update(bytes).digest("hex");
    const limits = { maxBytes: bytes.byteLength };
    const reviewed = await reviewedPackageFiles(
      "sync-demo",
      bytes,
      { sha256: digest, sha512 },
      limits,
    );
    expect(reviewed.get("dist/index.mjs")).toMatch(/^[0-9a-f]{64}$/);
    await expect(
      reviewedPackageFiles("sync-demo", bytes, { sha256: "0".repeat(64) }, limits),
    ).rejects.toThrow(/reviewed digest/);
    await expect(
      reviewedPackageFiles("sync-demo", bytes, { sha256: digest, sha512: "0".repeat(128) }, limits),
    ).rejects.toThrow(/reviewed digest/);
  });
});
