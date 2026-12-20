import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  cliGuardEnv,
  fakeExtensionDir,
  packFixture,
  readUnscopedReports,
} from "@capybara-hq/testing";

export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** The parent's environment without any CAPYBARA_* variable. */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("CAPYBARA_")) env[k] = v;
  }
  return env;
}

/** Runs `pnpm capybara <args>` from the repository root with `env`, writing `stdin` and closing it. */
export async function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // The node project has no kernel integration setup. Own the report until the child exits.
  const dir = await mkdtemp(join(tmpdir(), "capybara-cli-scope-"));
  try {
    return await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn("pnpm", ["--silent", "capybara", ...args], {
          cwd: REPO_ROOT,
          env: { ...env, ...cliGuardEnv({ CAPYBARA_TEST_UNSCOPED_REPORT_DIR: dir }) },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => {
          stdout += String(d);
        });
        child.stderr.on("data", (d) => {
          stderr += String(d);
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(stdin);
      },
    );
  } finally {
    try {
      readUnscopedReports(dir, (table, sql, origin) => {
        throw new Error(`CLI queried ${table} without an org or platform scope\n${sql}`, {
          cause: origin,
        });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Runs `capybara <args>` in process: the same `main` the process entry runs (env file, argument
 * parsing and exit code 2 on a usage error, the dispatch, the CLI logger), with a copy of `env`,
 * `stdin` as a piped (non-TTY) input, the repository root as the working directory and captured
 * stdout / stderr; logger records go to stdout, as in a spawned CLI. A spawned CLI (`runCli`)
 * loads the kernel sources through tsx first, seconds of CPU per call, so tests use this and keep
 * `runCli` for the cases about the real process. Not for `capybara start` (it keeps running, and
 * installs signal handlers on this process).
 */
export async function runCliInProcess(
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin = "",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // Imported here: tests that only spawn the CLI (tracing.test.ts) don't load the kernel
  const { main } = await import("../../src/cli.js");
  let stdout = "";
  let stderr = "";
  const sink = (append: (s: string) => void) =>
    new Writable({
      write(chunk, _enc, cb) {
        append(String(chunk));
        cb();
      },
    });
  const code = await main(args, {
    stdin: Readable.from(stdin === "" ? [] : [stdin]),
    stdout: sink((s) => {
      stdout += s;
    }),
    stderr: sink((s) => {
      stderr += s;
    }),
    env: { ...env },
    cwd: REPO_ROOT,
  });
  if (code === undefined) throw new Error(`runCliInProcess: no exit code for ${args.join(" ")}`);
  return { code, stdout, stderr };
}

/** An npm entry of a bootstrap manifest (the CLI depends on the kernel only, not on the SDK). */
export interface BootstrapEntry {
  name: string;
  source: "npm";
  npm: string;
  version: string;
  integrity: string;
  required: boolean;
  builtin?: boolean;
}

/** The file name of an entry's tgz in the bootstrap directory (SDK `bootstrapFileName`). */
export const bootstrapFileName = (e: { name: string; version: string }) =>
  `${e.name}-${e.version}.tgz`;

/**
 * The fakes the CLI tests bootstrap instead of the real pins: a model provider that needs a secret
 * (like openai-compatible) and an S3 object store without migrations (like object-store-s3; the
 * CLI uses only an object store whose setup needs nothing a replica must run first).
 */
export const BOOTSTRAP_FAKES = ["fake-bootstrap-a", "fake-object-store"] as const;

/** An offline bootstrap directory of packed fakes and the manifest that pins them. */
export interface FakeBootstrapDir {
  /** The directory `capybara bootstrap --dir` reads (`<name>-<version>.tgz` per entry). */
  dir: string;
  /** `<dir>/bootstrap.json`, for `--manifest`. */
  manifest: string;
  /** The manifest's entries (npm pins, as the real manifest has). */
  entries: BootstrapEntry[];
}

/**
 * An offline bootstrap directory (`bootstrap.dir`), made from the fakes of
 * `@capybara-hq/testing` instead of the real pins (core tests never download published plugins):
 * each fake packed with the plugin packer (`packFixture`) and pinned by its sha512 in an npm entry
 * of `<dir>/bootstrap.json`. The real manifest is exercised by the web e2e setup and the docker
 * smoke tests, which download its pins. The caller removes the directory.
 */
export async function packFakeBootstrapDir(): Promise<FakeBootstrapDir> {
  const dir = await mkdtemp(join(tmpdir(), "capybara-bootstrap-"));
  const entries: BootstrapEntry[] = [];
  const staging = await mkdtemp(join(tmpdir(), "capybara-bootstrap-pack-"));
  try {
    for (const name of BOOTSTRAP_FAKES) {
      const packed = await packFixture(name, staging);
      const pkg = JSON.parse(
        await readFile(join(fakeExtensionDir(name), "package.json"), "utf8"),
      ) as { name: string; version: string };
      const entry: BootstrapEntry = {
        name,
        source: "npm",
        npm: pkg.name,
        version: pkg.version,
        integrity: `sha512-${createHash("sha512").update(packed.bytes).digest("base64")}`,
        required: true,
      };
      await writeFile(join(dir, bootstrapFileName(entry)), packed.bytes);
      entries.push(entry);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  const manifest = join(dir, "bootstrap.json");
  await writeFile(manifest, JSON.stringify(fakeManifest(entries), null, 2));
  return { dir, manifest, entries };
}

/** A bootstrap manifest of `entries` (npm entries need the marketplace commit; never read here). */
export function fakeManifest(entries: BootstrapEntry[]) {
  return {
    schemaVersion: 1,
    marketplace: { url: "https://github.com/capybara-hq/plugins.git", commit: "0".repeat(40) },
    plugins: entries,
  };
}
