import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MachineFiles, type MachineFilesOptions } from "../src/files/ops.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";

let base: string;
let home: string;
let proj: string;
let f: FixedRules;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "cap-files-")));
  home = join(base, "home");
  proj = join(home, "proj");
  const stateDir = join(home, ".config", "capybara-device");
  mkdirSync(join(proj, ".git"), { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(join(home, "work-b"), { recursive: true });
  mkdirSync(join(stateDir, "connections", "dev1"), { recursive: true });
  mkdirSync(join(base, "outside"), { recursive: true });
  writeFileSync(join(home, ".ssh", "id_ed25519"), "secret");
  writeFileSync(join(home, "work-b", "notes.txt"), "other connection");
  f = fixedRules({
    home,
    stateDir,
    connectionDir: join(stateDir, "connections", "dev1"),
    otherConnectionDirs: [join(stateDir, "connections", "dev2"), join(home, "work-b")],
  });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const files = (roots: string[], options?: MachineFilesOptions) =>
  new MachineFiles(f, roots, options);
const bytes = (s: string) => new TextEncoder().encode(s);

describe("MachineFiles", () => {
  it("refuses protected paths even when inside a write root", async () => {
    const m = files([proj]);
    await expect(m.writeFile(join(proj, ".zshrc"), bytes("x"))).rejects.toThrow(/protected/);
    await expect(
      m.writeFile(join(proj, ".git", "hooks", "pre-commit"), bytes("x")),
    ).rejects.toThrow(/protected/);
    expect(existsSync(join(proj, ".zshrc"))).toBe(false);
  });

  it("never creates a new .git node or a HEAD outside an existing gitdir, as the sandbox", async () => {
    const m = files([proj]);
    for (const target of [
      // a new .git file (a gitdir pointer) and a new .git directory with what lies beneath
      join(proj, "lib", ".git"),
      join(proj, "lib", ".git", "config"),
      join(proj, "lib", ".GIT", "HEAD"),
      // a bare-repository lookalike
      join(proj, "x.git", "HEAD"),
      join(proj, "HEAD"),
      join(proj, "lib", "refs", "HEAD"),
    ]) {
      await expect(m.writeFile(target, bytes("x")), target).rejects.toThrow(/protected/);
      expect(existsSync(target), target).toBe(false);
    }
    expect(existsSync(join(proj, "lib", ".git"))).toBe(false);
    expect(existsSync(join(proj, "x.git"))).toBe(false);
    // git's own HEAD in the existing gitdir stays writable, as do ordinary files beside it
    await m.writeFile(join(proj, ".git", "HEAD"), bytes("ref: refs/heads/main\n"));
    await m.writeFile(join(proj, "lib", "a.ts"), bytes("x"));
    expect(readFileSync(join(proj, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });

  it("never takes the home itself as a write root, so its startup files stay closed", async () => {
    const m = files([home]);
    for (const target of [join(home, ".zshrc"), join(home, "bin", "ls"), join(home, "x")])
      await expect(m.writeFile(target, bytes("x"))).rejects.toThrow(/Cannot write/);
    expect(existsSync(join(home, ".zshrc"))).toBe(false);
  });

  it("refuses writes outside the write roots", async () => {
    const m = files([proj]);
    await expect(m.writeFile(join(base, "outside", "x"), bytes("x"))).rejects.toThrow(
      /outside the operation's write roots/,
    );
    await expect(m.writeFile(join(home, "x"), bytes("x"))).rejects.toThrow(/outside/);
  });

  it("refuses a symlink that escapes a root", async () => {
    symlinkSync("/etc", join(proj, "link"));
    symlinkSync(join(base, "outside"), join(proj, "out"));
    const m = files([proj]);
    await expect(m.writeFile(join(proj, "link", "x"), bytes("x"))).rejects.toThrow(/outside/);
    await expect(m.writeFile(join(proj, "out", "x"), bytes("x"))).rejects.toThrow(/outside/);
    expect(readdirSync(join(base, "outside"))).toEqual([]);
  });

  it("refuses a symlinked final component", async () => {
    writeFileSync(join(proj, "target.txt"), "original");
    symlinkSync(join(proj, "target.txt"), join(proj, "alias"));
    symlinkSync(join(proj, "new.txt"), join(proj, "dangling"));
    const m = files([proj]);
    await expect(m.writeFile(join(proj, "alias"), bytes("x"))).rejects.toThrow(/symbolic link/);
    await expect(m.writeFile(join(proj, "dangling"), bytes("x"))).rejects.toThrow(/symbolic link/);
    expect(readFileSync(join(proj, "target.txt"), "utf8")).toBe("original");
    expect(existsSync(join(proj, "new.txt"))).toBe(false);
  });

  it("replaces atomically", async () => {
    const path = join(proj, "big.bin");
    const size = 1024 * 1024;
    writeFileSync(path, Buffer.alloc(size, 0x61));
    const m = files([proj]);
    let reading = true;
    let reads = 0;
    const torn: string[] = [];
    const reader = new Promise<void>((resolve) => {
      const tick = () => {
        if (!reading) return resolve();
        const data = readFileSync(path);
        reads++;
        const first = data[0];
        if (data.length !== size || data.some((b) => b !== first))
          torn.push(`read ${reads}: ${data.length} bytes`);
        setImmediate(tick);
      };
      tick();
    });
    for (let i = 0; i < 20; i++)
      await m.writeFile(path, new Uint8Array(Buffer.alloc(size, 0x62 + (i % 20))));
    reading = false;
    await reader;
    expect(torn).toEqual([]);
    expect(reads).toBeGreaterThan(0);
    expect(readdirSync(proj).filter((n) => n.startsWith(".capybara-tmp-"))).toEqual([]);
  });

  it("parent swapped between check and rename is refused", async () => {
    const sub = join(proj, "sub");
    const evil = join(base, "outside");
    mkdirSync(sub);
    const m = files([proj], {
      beforeRename: ({ parent }) => {
        expect(parent).toBe(sub);
        renameSync(sub, join(proj, "sub-moved"));
        symlinkSync(evil, sub);
      },
    });
    await expect(m.writeFile(join(sub, "file.txt"), bytes("payload"))).rejects.toThrow(
      /parent directory changed/,
    );
    expect(readdirSync(evil)).toEqual([]);
    expect(existsSync(join(proj, "sub-moved", "file.txt"))).toBe(false);
    expect(readdirSync(join(proj, "sub-moved"))).toEqual([]);
  });

  it("a directory swapped for a link right before the pin is refused (read)", async () => {
    const a = join(proj, "a");
    mkdirSync(a);
    writeFileSync(join(a, "id_ed25519"), "benign");
    const m = files([proj], { beforePin: swapOnce(a, join(home, ".ssh")) });
    await expect(m.readFile(join(a, "id_ed25519"), { maxBytes: 100 })).rejects.toThrow(/changed/);
  });

  it.each([
    ["a protected directory", () => join(home, ".ssh"), "authorized_keys"],
    ["a directory outside the root", () => join(base, "outside"), join("new", "deeper", "file")],
  ])("a parent swapped right before the pin is refused (write to %s)", async (_, target, rel) => {
    const sub = join(proj, "sub");
    mkdirSync(sub);
    const outside = target();
    const before = readdirSync(outside);
    const m = files([proj], { beforePin: swapOnce(sub, outside) });
    await expect(m.writeFile(join(sub, rel), bytes("attacker"))).rejects.toThrow(/changed/);
    expect(readdirSync(outside)).toEqual(before);
  });

  it("reads race-free against a swapper flipping a directory and a link to a secret", async () => {
    const a = join(proj, "a");
    mkdirSync(join(proj, "a.dir"));
    writeFileSync(join(proj, "a.dir", "id_ed25519"), "benign");
    writeFileSync(join(home, ".ssh", "known_hosts"), "listed only through the link");
    symlinkSync(join(home, ".ssh"), join(proj, "a.link"));
    const swapper = await startSwapper(a, join(proj, "a.dir"), join(proj, "a.link"));
    const m = files([proj]);
    let leaks = 0;
    let benign = 0;
    try {
      for (let i = 0; i < 3000; i++) {
        try {
          const r = await m.readFile(join(a, "id_ed25519"), { maxBytes: 100 });
          const text = r?.data.toString();
          if (text === "secret") leaks++;
          if (text === "benign") benign++;
        } catch {
          // refused or swapped away: never a leak
        }
        try {
          const l = await m.list(a, { limit: 10 });
          if (l?.entries.some((e) => e.name === "known_hosts")) leaks++;
        } catch {
          // refused
        }
        try {
          if (await m.stat(join(a, "known_hosts"))) leaks++;
        } catch {
          // refused
        }
      }
    } finally {
      await stopSwapper(swapper);
    }
    expect(leaks).toBe(0);
    expect(benign).toBeGreaterThan(0);
  });

  it.each([
    ["a protected directory", () => join(home, ".ssh"), "authorized_keys"],
    ["a directory outside the root", () => join(base, "outside"), join("new", "deeper", "file")],
  ])("writes race-free against a swapper flipping a parent to %s", async (_, target, rel) => {
    const sub = join(proj, "sub");
    const outside = target();
    const before = readdirSync(outside);
    mkdirSync(join(proj, "sub.dir"));
    symlinkSync(outside, join(proj, "sub.link"));
    const swapper = await startSwapper(sub, join(proj, "sub.dir"), join(proj, "sub.link"));
    const m = files([proj]);
    let written = 0;
    try {
      for (let i = 0; i < 1000; i++)
        try {
          await m.writeFile(join(sub, rel), bytes("attacker"));
          written++;
        } catch {
          // refused: fine
        }
    } finally {
      await stopSwapper(swapper);
    }
    expect(readdirSync(outside)).toEqual(before);
    expect(written).toBeGreaterThan(0);
  });

  it("drops write roots the fixed rules refuse", async () => {
    const m = files(["/", home, proj]);
    await expect(m.writeFile(join(base, "outside", "x"), bytes("x"))).rejects.toThrow(/outside/);
    await expect(m.writeFile(join(home, "x"), bytes("x"))).rejects.toThrow(/outside/);
    await m.writeFile(join(proj, "ok.txt"), bytes("x"));
    await expect(files(["/"]).writeFile(join(home, "x"), bytes("x"))).rejects.toThrow(/outside/);
  });

  it("reads anywhere except the deny list", async () => {
    symlinkSync(join(home, ".ssh", "id_ed25519"), join(proj, "innocent"));
    const m = files([proj]);
    await expect(m.readFile(join(home, ".ssh", "id_ed25519"), { maxBytes: 100 })).rejects.toThrow(
      /deny list/,
    );
    await expect(m.readFile(join(proj, "innocent"), { maxBytes: 100 })).rejects.toThrow(
      /deny list/,
    );
    await expect(m.list(join(home, ".ssh"), { limit: 10 })).rejects.toThrow(/deny list/);
    await expect(m.stat(join(home, ".ssh", "id_ed25519"))).rejects.toThrow(/deny list/);
    const hosts = await m.readFile("/etc/hosts", { maxBytes: 1 << 20 });
    expect(hosts?.data.length).toBeGreaterThan(0);
  });

  it("other connections' directories are denied", async () => {
    const m = files([home]);
    await expect(m.readFile(join(home, "work-b", "notes.txt"), { maxBytes: 100 })).rejects.toThrow(
      /deny list/,
    );
    await expect(m.writeFile(join(home, "work-b", "x"), bytes("x"))).rejects.toThrow(/deny list/);
    await expect(
      m.writeFile(join(f.stateDir, "connections", "dev2", "credential.json"), bytes("x")),
    ).rejects.toThrow(/deny list/);
    await expect(m.writeFile(join(f.stateDir, "x"), bytes("x"))).rejects.toThrow(/deny list/);
  });

  it("answers with the native helper's result shapes", async () => {
    const m = files([proj]);
    await m.writeFile(join(proj, "a", "b", "c.txt"), bytes("hello"));
    expect(readFileSync(join(proj, "a", "b", "c.txt"), "utf8")).toBe("hello");
    const read = await m.readFile(join(proj, "a", "b", "c.txt"), { maxBytes: 2 });
    expect(read).toEqual({ data: Buffer.from("he"), truncated: true });
    expect(await m.readFile(join(proj, "missing"), { maxBytes: 2 })).toBeNull();
    expect(await m.readFile(join(proj, "a"), { maxBytes: 2 })).toBeNull();
    expect(await m.stat(join(proj, "a", "b", "c.txt"))).toEqual({ size: 5, isDir: false });
    expect(await m.stat(join(proj, "a"))).toEqual({ size: expect.any(Number), isDir: true });
    expect(await m.stat(join(proj, "missing"))).toBeNull();
    writeFileSync(join(proj, "B.txt"), "");
    symlinkSync(join(proj, "a"), join(proj, "link-a"));
    expect(await m.list(proj, { limit: 3 })).toEqual({
      entries: [
        { name: ".git", isDir: true },
        { name: "B.txt", isDir: false },
        { name: "a", isDir: true },
      ],
      truncated: true,
    });
    expect((await m.list(proj, { limit: 10 }))?.entries).toContainEqual({
      name: "link-a",
      isDir: true,
    });
    expect(await m.list(join(proj, "missing"), { limit: 3 })).toBeNull();
    expect(await m.scan(home)).toEqual([{ path: proj, suggestedName: "proj" }]);
    expect(await m.scan(join(home, "missing"))).toEqual([]);
    await expect(m.scan(join(home, ".ssh"))).rejects.toThrow(/deny list/);
  });

  it("keeps the mode of a replaced file, without setuid or setgid", async () => {
    const path = join(proj, "run.sh");
    writeFileSync(path, "old");
    chmodSync(path, 0o4755);
    await files([proj]).writeFile(path, bytes("new"));
    expect(statSync(path).mode & 0o7777).toBe(0o755);
    expect(readFileSync(path, "utf8")).toBe("new");
  });
});

/** A child process flipping `path` between the directory `dir` and the link `link` in a loop. */
async function startSwapper(path: string, dir: string, link: string): Promise<ChildProcess> {
  const script = `const fs = require("node:fs");
const [a, d, l] = process.argv.slice(1);
process.stdout.write("ready\\n");
for (;;) for (const s of [d, l]) {
  try { fs.renameSync(s, a); } catch {}
  try { fs.renameSync(a, s); } catch {}
}`;
  const child = spawn(process.execPath, ["-e", script, path, dir, link], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout?.once("data", () => resolve());
  });
  return child;
}

async function stopSwapper(child: ChildProcess): Promise<void> {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
}

/** A `beforePin` seam that once swaps the directory `dir` for a link to `to`. */
function swapOnce(dir: string, to: string): (step: { dir: string }) => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    renameSync(dir, `${dir}.moved`);
    symlinkSync(to, dir);
  };
}
