import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";

/**
 * Keeps a run's first error when cleanup fails after it. `noteFailure` reports the error first (on
 * a reference host it reaches the journal before anything else can go wrong) from the `catch`;
 * `closeAfter` in the `finally` then closes and, after a failure, reports a close error instead
 * of throwing it, so the original error stays the result. After success a close error throws.
 */
export interface Failure {
  failed: boolean;
}
export function noteFailure(failure: Failure, what: string, error: unknown) {
  failure.failed = true;
  console.error(`[isolation-load] ${what} failed, closing:`, error);
}
export async function closeAfter(failure: Failure, what: string, close: () => Promise<void>) {
  try {
    await close();
  } catch (error) {
    if (!failure.failed) throw error;
    console.error(`[isolation-load] ${what}: closing after the failure also failed:`, error);
  }
}

/**
 * A failed scale step's logs and samples, kept after its directory (under the unit's TMPDIR, a
 * runtime directory) is gone: below the guard state directory, in `failed-steps`. Bounded: only
 * logs, samples and reports, at most `maxFileBytes` from the end of each file and `maxBytes` per
 * step, the newest `keep` steps, none older than `maxAgeMs`. Every keep prunes first; remove the
 * directory after the run (docs/deploy/isolation-capacity.md).
 */
export interface FailedStepLimits {
  directory: string;
  keep: number;
  maxAgeMs: number;
  maxBytes: number;
  maxFileBytes: number;
  extensions: readonly string[];
}
export const FAILED_STEPS: FailedStepLimits = {
  directory: "failed-steps",
  keep: 3,
  maxAgeMs: 7 * 24 * 3600_000,
  maxBytes: 256 * 2 ** 20,
  maxFileBytes: 32 * 2 ** 20,
  extensions: [".log", ".jsonl", ".json"],
};

export async function pruneFailedSteps(root: string, now = Date.now(), limits = FAILED_STEPS) {
  const base = join(root, limits.directory);
  let names: string[];
  try {
    names = (await readdir(base)).sort();
  } catch {
    return;
  }
  const entries = await Promise.all(
    names.map(async (name) => ({ name, info: await lstat(join(base, name)) })),
  );
  // Names start with an ISO timestamp, so sorted is oldest first.
  const kept = entries.filter(({ info }) => info.isDirectory());
  for (const [index, { name, info }] of kept.entries()) {
    const expired = now - info.mtimeMs > limits.maxAgeMs;
    if (expired || kept.length - index > limits.keep)
      await rm(join(base, name), { recursive: true, force: true });
  }
}

export interface KeptStep {
  path: string;
  files: { path: string; bytes: number; truncated: boolean }[];
  skipped: number;
}

export async function keepFailedStep(
  source: string,
  root: string,
  label: string,
  now = Date.now(),
  limits: FailedStepLimits = FAILED_STEPS,
): Promise<KeptStep> {
  if (!/^[a-z0-9-]+$/.test(label)) throw new Error("Invalid failed step label");
  await mkdir(join(root, limits.directory), { recursive: true, mode: 0o700 });
  // Make room for this one: keep - 1 older steps survive.
  await pruneFailedSteps(root, now, { ...limits, keep: Math.max(0, limits.keep - 1) });
  const target = join(
    root,
    limits.directory,
    `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${label}`,
  );
  await mkdir(target, { mode: 0o700 });
  const kept: KeptStep = { path: target, files: [], skipped: 0 };
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isDirectory()) {
        await walk(path);
        continue;
      }
      // Regular files only (no sockets or links), and only logs, samples and reports.
      if (!info.isFile() || !limits.extensions.some((ext) => extname(name) === ext)) {
        kept.skipped++;
        continue;
      }
      const bytes = Math.min(info.size, limits.maxFileBytes, limits.maxBytes - total);
      if (bytes <= 0 && info.size > 0) {
        kept.skipped++;
        continue;
      }
      const to = join(target, relative(source, path));
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      await pipeline(
        createReadStream(path, { start: info.size - bytes, end: Math.max(0, info.size - 1) }),
        createWriteStream(to, { mode: 0o600 }),
      );
      total += bytes;
      kept.files.push({ path: relative(source, path), bytes, truncated: bytes < info.size });
    }
  };
  await walk(source);
  await writeFile(
    join(target, "kept.json"),
    `${JSON.stringify({ label, keptAt: new Date(now).toISOString(), ...kept }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return kept;
}
