import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirExact, writeFileExact } from "../../src/extensions/exact-mode.js";
import { stageBinds } from "../../src/extensions/isolated/engine-binds.js";
import { rpcStageName } from "../../src/extensions/isolated/engine-policy.js";
import { stagePackage } from "../../src/extensions/isolated/sandbox.js";
import { MARKER } from "../../src/extensions/sync.js";
import { unpackPackageTgz } from "../../src/packages/tgz.js";

const digestsOf = (files: Record<string, string>) =>
  new Map(
    Object.entries(files).map(([path, text]) => [
      path,
      createHash("sha256").update(text).digest("hex"),
    ]),
  );

import { packPackageTgz } from "../../src/packages/tgz.js";

// A hardened host runs with umask 077. Files and directories staged for a container that runs as
// another uid must still get exactly their intended modes (#1519).

const modeOf = async (path: string) => (await lstat(path)).mode & 0o7777;

let base: string;
let previousUmask: number;
const servers: Server[] = [];

beforeEach(async () => {
  // Short and real: socket paths stay below the platform limit and pass the realpath checks.
  base = await realpath(await mkdtemp(join(tmpdir(), "m-")));
  previousUmask = process.umask(0o077);
});

afterEach(async () => {
  process.umask(previousUmask);
  for (const server of servers.splice(0)) server.close();
  await rm(base, { recursive: true, force: true });
});

/** Listens on a short path, then moves the socket into place (the staged names are long). */
async function listen(path: string) {
  const server = createServer();
  servers.push(server);
  const short = join(base, "l");
  server.listen(short);
  await once(server, "listening");
  await chmod(short, 0o666);
  await rename(short, path);
}

describe("staging modes under umask 077", () => {
  it("mkdirExact sets the mode on created directories only", async () => {
    await mkdir(join(base, "kept"), { mode: 0o700 });
    await mkdirExact(join(base, "kept", "a", "b"), 0o755, { recursive: true });
    await mkdirExact(join(base, "single"), 0o755);
    await mkdirExact(join(base, "kept", "a"), 0o711, { recursive: true });
    expect(await modeOf(join(base, "kept"))).toBe(0o700);
    expect(await modeOf(join(base, "kept", "a"))).toBe(0o755);
    expect(await modeOf(join(base, "kept", "a", "b"))).toBe(0o755);
    expect(await modeOf(join(base, "single"))).toBe(0o755);
  });

  it("writeFileExact sets the mode and refuses an existing file", async () => {
    await writeFileExact(join(base, "f"), "x", 0o640);
    expect(await modeOf(join(base, "f"))).toBe(0o640);
    await expect(writeFileExact(join(base, "f"), "y", 0o640)).rejects.toMatchObject({
      code: "EEXIST",
    });
  });

  it("the kernel stages the package archive as 0640", async () => {
    const root = join(base, "root");
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "package.json"), "{}");
    await writeFile(join(root, "dist", "index.js"), "export {};");
    const destination = join(base, "staged.tgz");
    await stagePackage(
      root,
      destination,
      digestsOf({ "package.json": "{}", "dist/index.js": "export {};" }),
    );
    expect(await modeOf(destination)).toBe(0o640);
  });

  describe("the staged tree is the reviewed package", () => {
    const reviewed = { "package.json": "{}", "dist/index.js": "export {};" };
    async function tree(files: Record<string, string>) {
      const root = await mkdtemp(join(base, "tree-"));
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      return root;
    }
    const stage = async (files: Record<string, string>) => {
      const destination = join(await mkdtemp(join(base, "out-")), "staged.tgz");
      await stagePackage(await tree(files), destination, digestsOf(reviewed));
      return unpackPackageTgz(await readFile(destination), { maxBytes: 1 << 20 });
    };
    it("stages exactly the reviewed files, without the cache's marker", async () => {
      const staged = await stage({ ...reviewed, [MARKER]: "{}" });
      expect(staged.map((f) => f.path).sort()).toEqual(Object.keys(reviewed).sort());
    });
    it.each([
      ["a tampered file", { ...reviewed, "dist/index.js": "process.exit(1);" }],
      ["a planted file", { ...reviewed, "dist/planted.js": "export {};" }],
      ["a missing file", { "package.json": "{}" }],
    ])("refuses %s before anything reaches the guard", async (_case, files) => {
      const destination = join(await mkdtemp(join(base, "out-")), "staged.tgz");
      await expect(
        stagePackage(await tree(files), destination, digestsOf(reviewed)),
      ).rejects.toThrow(/does not match the reviewed package/);
      await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("the guard stages the binds as 0755 directories and 0644 files", async () => {
    await chmod(base, 0o755);
    const staging = join(base, "s");
    const binds = join(base, "b");
    await mkdir(staging, { mode: 0o700 });
    await mkdir(binds, { mode: 0o700 });
    await chmod(binds, 0o755);
    const name = "ext";
    const owner = "o";
    const port = "5432";
    const archive = await packPackageTgz(
      new Map([
        ["package.json", new TextEncoder().encode("{}")],
        ["dist/lib/index.js", new TextEncoder().encode("export {};")],
      ]),
    );
    await writeFile(join(staging, `${name}.tgz`), archive);
    await listen(join(staging, rpcStageName(owner, name)));
    await listen(join(staging, `.pg-${name}.${port}`));
    const digest = createHash("sha256").update(archive).digest("hex");

    const staged = await stageBinds(staging, binds, name, owner, digest, port, () => {});
    await staged.verify();

    const vault = join(binds, owner, name);
    for (const directory of [join(binds, owner), vault, join(vault, `.pg-${name}`)])
      expect(await modeOf(directory)).toBe(0o755);
    const walk = async (path: string): Promise<void> => {
      const entry = await lstat(path);
      expect(entry.mode & 0o7777).toBe(entry.isDirectory() ? 0o755 : 0o644);
      if (entry.isDirectory())
        for (const child of await readdir(path)) await walk(join(path, child));
    };
    await walk(staged.pkg);
    expect(await modeOf(join(staged.pkg, "dist", "lib", "index.js"))).toBe(0o644);
  });
});
