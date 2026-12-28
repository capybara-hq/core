import { ApiError } from "../../errors.js";
import {
  BootstrapExtraMismatchError,
  bootstrapExtraSha256,
  hasExtraManifestTraces,
  type MergedBootstrapEntry,
} from "../bootstrap-extra.js";
import { bootstrapManifestSha256 } from "../bootstrap-manifest.js";
import { integrityOf, resolveBootstrapPackages } from "../bootstrap-packages.js";
import type { BootstrapContext } from "./context.js";
import { processBootstrapEntry } from "./entry.js";
import {
  preflightBootstrapPrivateEndpoints,
  warnBootstrapPlatformUrls,
  warnIfPluginNameHeld,
} from "./preflight.js";
import { lastBootstrapRunNames, recordedBootstrapRun } from "./state.js";
import {
  BOOTSTRAP_LOCK_KEY,
  type BootstrapEntryResult,
  BootstrapFailedError,
  type BootstrapFailure,
  type BootstrapResult,
  type BootstrapRunOptions,
  BootstrapUpgradeHeldError,
  carried,
  LOCK_RETRY_MS,
} from "./types.js";

interface CollectedPackages {
  files: Map<string, Uint8Array>;
  fetchFailed: Map<string, ApiError>;
  gitTrees: Map<string, string>;
}

/**
 * Runs `fn` holding `lock:bootstrap`: waits without bound while another replica holds it
 * (until `signal` aborts), renews it while `fn` runs and releases it afterwards. `fn` gets a
 * signal that also aborts when the lock is lost.
 */
async function withBootstrapLock<T>(
  ctx: BootstrapContext,
  signal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const handle = await ctx.locks.acquire(BOOTSTRAP_LOCK_KEY, {
    ttlMs: ctx.lockTtlMs,
    waitMs: Number.POSITIVE_INFINITY,
    retryMs: LOCK_RETRY_MS,
    ...(signal !== undefined && { signal }),
  });
  // An unbounded wait returns a handle or throws the abort reason
  if (!handle) throw new Error("bootstrap: the lock could not be taken");
  try {
    // abort-any(rare): once at startup, under the bootstrap lock
    return await fn(signal ? AbortSignal.any([signal, handle.lost]) : handle.lost);
  } finally {
    await handle.release();
  }
}

async function collectBootstrapPackages(
  ctx: BootstrapContext,
  o: BootstrapRunOptions,
  deferBuiltin: boolean,
  signal: AbortSignal,
): Promise<CollectedPackages> {
  // Every package is obtained and checked before the first write (a deferred entry's by the
  // later pass). The first pass refuses to write anything when one is missing or tampered;
  // the later pass only fails that entry unless it is required.
  const files = new Map<string, Uint8Array>();
  const fetchFailed = new Map<string, ApiError>();
  const toObtain: MergedBootstrapEntry[] = [];
  const gitTrees = new Map<string, string>();
  for (const e of o.manifest.plugins) {
    if (deferBuiltin && e.builtin === true) continue;
    const kept = o.packages?.get(e.name);
    if (kept !== undefined && integrityOf(kept) === e.integrity) files.set(e.name, kept);
    else toObtain.push(e);
  }
  const obtained = await resolveBootstrapPackages(
    { ...o.manifest, plugins: toObtain },
    {
      ...(o.dir !== undefined && { dir: o.dir }),
      config: ctx.config(),
      signal,
      log: ctx.log,
      ...(!deferBuiltin && {
        soft: (e: MergedBootstrapEntry) => !e.required,
        failed: fetchFailed,
      }),
      gitTrees,
    },
  );
  for (const [name, bytes] of obtained) files.set(name, bytes);
  return { files, fetchFailed, gitTrees };
}

function logRefusalIfNew(
  ctx: BootstrapContext,
  r: BootstrapEntryResult,
  carry: readonly BootstrapEntryResult[] | undefined,
): void {
  if (r.action !== "refused") return;
  const alreadyLogged = carry?.some(
    (prior) => prior.name === r.name && prior.version === r.version && prior.action === "refused",
  );
  if (alreadyLogged) return;
  ctx.log.warn("bootstrap: incompatible extension point", {
    plugin: r.name,
    version: r.version,
    ...r.leftDisabled,
  });
}

function recordEntryError(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  err: unknown,
  failures: BootstrapFailure[],
): void {
  if (err instanceof BootstrapUpgradeHeldError) {
    ctx.log.warn("bootstrap: an upgrade waits for the batch's approval", {
      plugin: e.name,
      from: err.from,
      to: err.to,
      hint: err.message,
    });
    failures.push({
      name: e.name,
      required: e.required,
      code: err.code,
      message: err.message,
      held: true,
    });
    return;
  }
  ctx.log.error("bootstrap: a plugin could not be installed", {
    plugin: e.name,
    version: e.version,
    required: e.required,
    ...(e.builtin === true && { builtin: true }),
    err,
  });
  failures.push({
    name: e.name,
    required: e.required,
    code: err instanceof ApiError ? err.code : "internal",
    message: err instanceof Error ? err.message : String(err),
  });
}

async function runEntrySafely(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  collected: CollectedPackages,
  o: BootstrapRunOptions,
  handled: ReadonlySet<string> | undefined,
  fromExtra: ReadonlySet<string>,
  results: BootstrapEntryResult[],
  failures: BootstrapFailure[],
): Promise<void> {
  await warnIfPluginNameHeld(ctx, e);
  try {
    const fetchErr = collected.fetchFailed.get(e.name);
    if (fetchErr !== undefined) throw fetchErr;
    const r = await processBootstrapEntry(
      ctx,
      e,
      collected.files.get(e.name) as Uint8Array,
      handled,
      o,
      { manifest: o.manifest, tree: collected.gitTrees.get(e.name) },
    );
    logRefusalIfNew(ctx, r, o.carry);
    const c = carried(r, o.carry);
    results.push(fromExtra.has(e.name) ? { ...c, extra: true } : c);
  } catch (err) {
    recordEntryError(ctx, e, err, failures);
  }
}

/** Executes the full bootstrap step (see `bootstrap.ts` header). */
export async function runBootstrapStep(
  ctx: BootstrapContext,
  o: BootstrapRunOptions,
): Promise<BootstrapResult> {
  const manifestSha256 = bootstrapManifestSha256(o.manifest);
  // Every run (init and each kernel start), done or not: warn about platform URLs ctx.net
  // would refuse without an org (never refuses)
  await warnBootstrapPlatformUrls(ctx);
  // Done: no lock, no directory, no network
  const before = await recordedBootstrapRun(ctx, o.manifest);
  if (before) return before;
  return withBootstrapLock(ctx, o.signal, async (signal) => {
    // Another replica may have finished it while this one waited for the lock
    const done = await recordedBootstrapRun(ctx, o.manifest);
    if (done) return done;
    if (o.manifest.extra === undefined) {
      const traces = await ctx.extraManifestTraces();
      if (hasExtraManifestTraces(traces)) throw new BootstrapExtraMismatchError(traces);
    }
    // Before anything is obtained or written: a brokered pin's private endpoint needs its alias
    await preflightBootstrapPrivateEndpoints(ctx, o.manifest);
    const fromExtra = new Set(o.manifest.extra?.plugins);
    const deferBuiltin = o.deferBuiltin === true;
    const collected = await collectBootstrapPackages(ctx, o, deferBuiltin, signal);
    // Before the first write: a process without the extra manifest is refused from here on (R19)
    await ctx.recordStarted(manifestSha256, o.manifest.extra?.plugins ?? []);
    const handled = await lastBootstrapRunNames(ctx);
    const results: BootstrapEntryResult[] = [];
    const failures: BootstrapFailure[] = [];
    const deferred: string[] = [];
    for (const e of o.manifest.plugins) {
      signal.throwIfAborted();
      if (deferBuiltin && e.builtin === true) {
        deferred.push(e.name);
        continue;
      }
      await runEntrySafely(ctx, e, collected, o, handled, fromExtra, results, failures);
    }
    const cleared = await ctx.clearRemoved(o.manifest);
    // an earlier pass of this start cleared them: this pass finds nothing left to clear
    const clearedBefore = (o.carry ?? []).filter(
      (c) => c.action === "required_cleared" && !cleared.some((r) => r.name === c.name),
    );
    results.push(...cleared, ...clearedBefore);
    if (failures.length > 0 || deferred.length > 0) {
      throw new BootstrapFailedError(failures, results, deferred, collected.files);
    }
    signal.throwIfAborted();
    await ctx.recordDone(manifestSha256, bootstrapExtraSha256(o.manifest), results);
    ctx.log.info("bootstrap completed", { manifestSha256, results });
    return { manifestSha256, results };
  });
}
