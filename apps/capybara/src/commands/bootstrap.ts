import { resolve } from "node:path";
import {
  type BootstrapEntryResult,
  BootstrapExtraMismatchError,
  BootstrapFailedError,
  type BootstrapReview,
  type BootstrapReviewEntry,
  BootstrapReviewError,
  type BootstrapRevisionInput,
  type BootstrapStartGate,
  bootstrapManifestSha256,
  type ExtensionCli,
  type ExtraManifestTraces,
  hasExtraManifestTraces,
  type KernelLogger,
  loadBootstrapManifest,
  missingExtraManifestMessage,
  openCatalogCli,
  openExtensionCli,
} from "@capybara-hq/kernel";
import { withOpened } from "./extensions.js";

/**
 * The offline bootstrap directory: `given` (`capybara bootstrap --dir`), else the config key
 * `bootstrap.dir` (default `bootstrap`), resolved against the working directory (`./bootstrap` in a
 * source checkout, `/app/bootstrap` in the image).
 */
export function bootstrapDirOf(
  config: { bootstrap: { dir: string } },
  given?: string,
  cwd: string = process.cwd(),
): string {
  return resolve(cwd, given ?? config.bootstrap.dir);
}

/**
 * The extra bootstrap manifest: `given` (`--extra-manifest`), else the config key
 * `bootstrap.extraManifest`, resolved against the working directory; absent when neither is set.
 */
export function bootstrapExtraManifestOf(
  config: { bootstrap: { extraManifest?: string | undefined } },
  given?: string,
  cwd: string = process.cwd(),
): string | undefined {
  const path = given ?? config.bootstrap.extraManifest;
  return path === undefined ? undefined : resolve(cwd, path);
}

export interface BootstrapIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const ACTION_TEXT: Record<BootstrapEntryResult["action"], string> = {
  installed: "installed",
  upgraded: "upgraded",
  kept: "kept",
  imported: "imported into the catalog",
  refused: "activation refused",
  required_cleared: "no longer required",
};

/** One entry's line; an optional entry left disabled says why. */
const entryLine = (r: BootstrapEntryResult): string =>
  `${r.name} ${r.version}: ${ACTION_TEXT[r.action]}${r.leftDisabled !== undefined ? `, left disabled: ${r.leftDisabled.message}` : ""}\n`;

/**
 * `capybara bootstrap [--dir <path>] [--manifest <path>] [--extra-manifest <path>]` (package ecosystem spec §7, startup
 * bootstrap spec): installs the plugins the bootstrap manifest pins (default: the `bootstrap.json`
 * shipped with the kernel), each from a `*.tgz` of the offline directory whose sha512 matches
 * (`--dir`, else config `bootstrap.dir`, see {@link bootstrapDirOf}; it may be missing), else
 * downloaded from `packages.npmRegistry`. Checks the kernel schema first. The step itself is
 * `BootstrapService` (every package obtained and checked before anything is written, under the
 * Redis lock `lock:bootstrap` shared with starting kernels, so this command needs Redis; done once
 * per manifest). Prints what it did per plugin; a
 * re-run for the same manifest does nothing. When only optional entries failed, it opens the CLI
 * context again and runs once more (grants the batch's review applies there may admit entries);
 * the `builtin` entries are left to that second pass, and one that still fails there is a warning
 * like an optional entry. The CLI has no object store (it runs only isolated), so an entry whose
 * catalog files need one always ends as such a warning: the next kernel start imports it. The extra manifest (`--extra-manifest`, else config `bootstrap.extraManifest`) is
 * merged into the built-in one first. Running
 * replicas pick the new install records up through `kernel.plugins.changed` (published by the
 * install and enable operations).
 *
 * Exit code 0 when the step is done, and also when after the second pass only optional entries
 * still fail: those are printed as warnings, nothing is recorded as done (the next `bootstrap` or
 * `start` retries them), and the deployment can serve, as `capybara start` would (it refuses only
 * for required entries). Exit code 1 when a required entry fails, a package cannot be obtained
 * (missing, download failed, or not matching its pin: nothing is written then), or anything else
 * goes wrong, and when no extra manifest is given while the deployment has marketplaces an extra
 * manifest manages or the last run took entries from one (another service or an earlier
 * bootstrap ran with one; nothing is written).
 */
type BootstrapPassResult = BootstrapEntryResult[] | "done" | { mismatch: ExtraManifestTraces };

async function runBootstrapPass(
  opts: { dir?: string; manifest?: string; extraManifest?: string },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  onSha: (sha: string) => void,
  carry?: BootstrapEntryResult[],
  packages?: ReadonlyMap<string, Uint8Array>,
): Promise<BootstrapPassResult> {
  return withOpened(
    log,
    env,
    (config) => openCatalogCli(config, log),
    async (cli) => {
      const extraManifest = bootstrapExtraManifestOf(cli.config, opts.extraManifest);
      // Without an extra manifest while one left traces (config-managed marketplaces, or entries
      // the last run took from one), the run would strip the extra entries' required / builtin
      // under the built-in manifest's sha: refused
      if (extraManifest === undefined) {
        const traces = await cli.bootstrap.extraManifestTraces();
        if (hasExtraManifestTraces(traces)) return { mismatch: traces };
      }
      // `--manifest` validates CLI bootstrap installs against that file, while serving replicas
      // always validate bootstrap pins against their built-in manifest (+ bootstrap.extraManifest).
      if (opts.manifest !== undefined && carry === undefined) {
        log.warn(
          "bootstrap: --manifest overrides the CLI run only; serving replicas validate bootstrap pins against their built-in manifest",
          { manifest: opts.manifest },
        );
      }
      const manifest = await loadBootstrapManifest({
        ...(opts.manifest !== undefined && { manifestFile: opts.manifest }),
        ...(extraManifest !== undefined && { extraManifest }),
      });
      onSha(bootstrapManifestSha256(manifest));
      if (carry === undefined && (await cli.bootstrap.isDone(manifest))) return "done" as const;
      const dir = bootstrapDirOf(cli.config, opts.dir);
      try {
        return (
          await cli.bootstrap.run({
            // git entries are read from their marketplace (no marketplace row needed)
            manifest,
            dir,
            imports: cli.imports,
            updater: cli.updater,
            ...(carry !== undefined && { carry }),
            // What the first pass obtained is not downloaded again
            ...(packages !== undefined && { packages }),
            // The first pass opens no object store a builtin entry's skills need: the second does
            deferBuiltin: carry === undefined,
          })
        ).results;
      } catch (e) {
        // The step's own check under the lock: a kernel with the extra manifest synced after ours
        if (e instanceof BootstrapExtraMismatchError) return { mismatch: e.traces };
        throw e;
      }
    },
  );
}

async function applyBootstrapReviewAtStart(
  opts: { dir?: string; manifest?: string; extraManifest?: string },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await withOpened(
    log,
    env,
    (config) => openCatalogCli(config, log),
    async (cli) => {
      const extraManifest = bootstrapExtraManifestOf(cli.config, opts.extraManifest);
      const manifest = await loadBootstrapManifest({
        ...(opts.manifest !== undefined && { manifestFile: opts.manifest }),
        ...(extraManifest !== undefined && { extraManifest }),
      });
      // as at a kernel start: the preseed, or autoApprove outside production
      await cli.bootstrapReview.atStart({
        manifest,
        dir: bootstrapDirOf(cli.config, opts.dir),
        declared: true,
        // the batch's optional pins the first pass could not install are fetched, so the
        // review is complete and matches the preseed (as `bootstrap approve` reads it)
        network: true,
      });
    },
  );
}

function reportSecondPassFailure(e2: BootstrapFailedError, io: BootstrapIo): number {
  for (const r of e2.results) io.stdout.write(entryLine(r));
  if (e2.held.length > 0) {
    // A held upgrade keeps its serving revision, but the operator must act: approve the
    // batch, then run the step again (an exit 0 here would let init pass as if done)
    for (const f of e2.failures) {
      io.stderr.write(`capybara: bootstrap: ${f.name}: ${f.message}\n`);
    }
    io.stderr.write(
      "capybara: bootstrap: upgrades wait for the batch's approval; the installs stay on the revisions that serve now. Nothing is recorded as done\n",
    );
    return 1;
  }
  for (const f of e2.failures) {
    io.stderr.write(`capybara: bootstrap: warning: ${f.name}: ${f.message}\n`);
  }
  io.stderr.write(
    "capybara: bootstrap: warning: optional or builtin plugins could not be installed; the required ones are, so the deployment can serve. Nothing is recorded as done: the next bootstrap or start retries them\n",
  );
  return 0;
}

function reportBootstrapOutcome(
  results: BootstrapPassResult,
  sha: string,
  io: BootstrapIo,
): number {
  if (typeof results === "object" && "mismatch" in results) {
    io.stderr.write(
      `capybara: bootstrap: ${missingExtraManifestMessage(results.mismatch)}; refusing to run the bootstrap step\n`,
    );
    return 1;
  }
  if (results === "done") {
    io.stdout.write(
      `Bootstrap already done for this manifest (sha256 ${sha.slice(0, 12)}); nothing to do.\n`,
    );
    return 0;
  }
  for (const r of results) io.stdout.write(entryLine(r));
  io.stdout.write(`Bootstrap done (manifest sha256 ${sha.slice(0, 12)}).\n`);
  return 0;
}

function reportBootstrapError(e: unknown, io: BootstrapIo): number {
  if (e instanceof BootstrapFailedError) {
    for (const f of e.failures) {
      io.stderr.write(
        `capybara: bootstrap: ${f.name}${f.required ? " (required)" : ""}: ${f.message}\n`,
      );
    }
    io.stderr.write("capybara: bootstrap failed; nothing is recorded as done\n");
    return 1;
  }
  io.stderr.write(`capybara: bootstrap failed: ${errMsg(e)}\n`);
  return 1;
}

export async function runBootstrap(
  opts: { dir?: string; manifest?: string; extraManifest?: string },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: BootstrapIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  // Read inside the opened context: the extra manifest's default is a config key
  let sha = "";
  const setSha = (next: string) => {
    sha = next;
  };
  try {
    let results: BootstrapPassResult;
    try {
      results = await runBootstrapPass(opts, log, env, setSha);
    } catch (e) {
      if (!(e instanceof BootstrapFailedError) || e.requiredFailed) throw e;
      if (e.failures.length > 0) {
        log.warn(
          "bootstrap: optional or builtin plugins could not be installed yet; trying once more",
          { failures: e.failures },
        );
      }
      // The second pass uses the object store the first installed, opened with the CLI context:
      // the batch's grants (preseed, autoApprove) are applied in a context of their own first, so
      // the store's revision may serve it. Without either the store waits for `capybara bootstrap
      // approve`, and the entries needing it stay optional failures the next bootstrap or start
      // retries.
      await applyBootstrapReviewAtStart(opts, log, env);
      try {
        results = await runBootstrapPass(opts, log, env, setSha, e.results, e.packages);
      } catch (e2) {
        if (!(e2 instanceof BootstrapFailedError) || e2.requiredFailed) throw e2;
        return reportSecondPassFailure(e2, io);
      }
    }
    return reportBootstrapOutcome(results, sha, io);
  } catch (e) {
    return reportBootstrapError(e, io);
  }
}

/** The paths of the bootstrap review commands (as for `capybara bootstrap`). */
export interface BootstrapReviewOpts {
  dir?: string;
  manifest?: string;
  extraManifest?: string;
}

/**
 * Opens the CLI context and reads the batch (pins from the package store, the offline directory,
 * then npm or git; the config-declared archives), then runs `fn` with the review.
 */
async function withBatch<T>(
  opts: BootstrapReviewOpts,
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  fn: (cli: ExtensionCli, inputs: BootstrapRevisionInput[], review: BootstrapReview) => Promise<T>,
): Promise<T> {
  return withOpened(
    log,
    env,
    (config) => openExtensionCli(config, log),
    async (cli) => {
      const extraManifest = bootstrapExtraManifestOf(cli.config, opts.extraManifest);
      const manifest = await loadBootstrapManifest({
        ...(opts.manifest !== undefined && { manifestFile: opts.manifest }),
        ...(extraManifest !== undefined && { extraManifest }),
      });
      const inputs = await cli.bootstrapReview.collect({
        manifest,
        dir: bootstrapDirOf(cli.config, opts.dir),
        network: true,
        declared: true,
      });
      return fn(cli, inputs, await cli.bootstrapReview.review(inputs));
    },
  );
}

const STATUS_TEXT: Record<BootstrapReviewEntry["status"], string> = {
  granted: "approved (a live grant of its own)",
  approvable: "awaiting approval",
  revoked: "its grant was revoked or retired; approving with --review-hash reviews it again",
  missing_purposes: "pending: Republish with purposes",
  unconfirmable: "cannot be approved: permission keys the catalog does not know",
  declarative: "declarative plugin: no extension, nothing to approve",
  unavailable: "the archive could not be read",
};

const REALM_TEXT = {
  server: "server (runs in the kernel process with the kernel's privileges)",
  browser: "browser (runs in the app page with the viewer's session)",
  device: "device (runs outside the device sandbox as the device user)",
} as const;

function hostProfileText(host: BootstrapReview["host"]): string {
  if (host === "personal_storage") {
    return "personal storage isolated, no general isolation supervisor";
  }
  if (host === "available") return "isolation supervisor configured";
  return "no isolation supervisor: every server extension needs full access (host.no-isolation)";
}

function entryRoleText(e: BootstrapReviewEntry): string {
  if (e.origin === "config") return "config-declared";
  if (e.required) return "required";
  if (e.builtin) return "builtin";
  return `optional, scope ${e.scope}`;
}

function appendCleanupLines(out: string[], review: BootstrapReview): void {
  if (!review.cleanup) return;
  out.push(
    "Personal storage allows the kernel to finish the original Create response and abort that upload once on the same guarded connection within five seconds of cancellation.",
  );
  if (review.cleanup.scope === "private") {
    out.push(
      "The independent private route grant can be withdrawn even after the extension is revoked.",
    );
  }
  out.push(JSON.stringify(review.cleanup), "");
  if (review.cleanupEpoch) {
    out.push(
      `Cleanup epoch: ${review.cleanupEpoch}`,
      "A new grant may only unblock bootstrap. If cleanup is deferred, review and approve again after migration.",
      `To replace or restore cleanup consent: capybara bootstrap approve --review-hash ${review.hash} --cleanup-epoch ${review.cleanupEpoch}`,
      "",
    );
  }
}

function appendReviewEntryLines(out: string[], e: BootstrapReviewEntry): void {
  const from = e.origin === "extra" ? ", extra manifest" : "";
  out.push(
    `${e.name} ${e.version} (${entryRoleText(e)}${from}; sha512 ${e.sha512.slice(0, 16)}): ${STATUS_TEXT[e.status]}${e.problem !== undefined ? `: ${e.problem}` : ""}`,
  );
  const revoked = e.revocations?.disabledKeys ?? [];
  if (revoked.length > 0) {
    out.push(
      `  revoked: ${revoked.join(", ")}${e.serving === false ? " (it does not serve)" : ""}; --restore ${e.name} restores them`,
    );
  }
  if (e.replaces !== undefined) {
    out.push(
      `  replaces generation ${e.replaces} (${e.replacesReason === "scope" ? "narrower scope" : "a key or realm it never reviewed"}); its revocations carry over`,
    );
  }
  const d = e.display;
  if (!d) return;
  for (const [realm, forcing] of Object.entries(d.execution.realms)) {
    out.push(
      `  ! FULL ACCESS ${REALM_TEXT[realm as keyof typeof REALM_TEXT]}; org scope cannot confine it. Forced by: ${forcing.join(", ")}`,
    );
  }
  for (const row of d.rows) {
    const change = d.previous ? ` [${row.change}]` : "";
    out.push(`  ${row.risk ?? "?"}  ${row.key}${change}: ${row.en}`);
  }
  for (const key of d.missingPurposes) {
    out.push(`  ?  ${key}: no purpose (Republish with purposes)`);
  }
  for (const key of d.removed) out.push(`  -  ${key}`);
}

/** The review's lines: per revision its identity, status, full access first, then the rows. */
export function reviewLines(review: BootstrapReview, gate: BootstrapStartGate): string[] {
  const out = [`Bootstrap review (host profile: ${hostProfileText(review.host)})`, ""];
  appendCleanupLines(out, review);
  for (const e of review.entries) appendReviewEntryLines(out, e);
  out.push("");
  if (gate.missingRequired.length > 0) {
    out.push(
      `Start gate: missing required approval for ${gate.missingRequired.join(", ")}; the kernel does not serve until it is approved`,
    );
    for (const r of gate.revoked ?? []) {
      out.push(
        `  ${r.name} ${r.version} is granted but does not serve: revoked ${r.keys.join(", ")}`,
      );
    }
    if (!review.cleanupEpoch || gate.command !== "capybara bootstrap review") {
      out.push(`  Run: ${gate.command}`);
    }
  } else {
    out.push("Start gate: every required revision has a grant.");
  }
  if (!review.complete) {
    out.push(
      "Some archives could not be read: put them in the bootstrap directory (--dir, config bootstrap.dir) and review again. An incomplete review cannot be approved.",
    );
    return out;
  }
  out.push(`Batch hash: ${review.hash}`);
  if (
    !review.cleanupEpoch &&
    review.entries.some((e) => e.status === "approvable" || e.status === "revoked")
  ) {
    out.push(`Approve with: capybara bootstrap approve --review-hash ${review.hash}`);
  }
  return out;
}

/** The preseed entry `--print-review` prints: YAML and the environment variable. */
export function preseedLines(hash: string): string[] {
  return [
    hash,
    "",
    "# config file",
    "bootstrap:",
    "  approvedReviews:",
    `    - ${hash}`,
    "",
    "# environment",
    `CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS='${JSON.stringify([hash])}'`,
  ];
}

/**
 * `capybara bootstrap review [--print-review]`: the permission review of the bootstrap batch (every
 * pin of the merged manifest and every config-declared extension), with the start gate and
 * the batch hash. `--print-review` prints only the hash and the `bootstrap.approvedReviews` entry.
 * Reads archives from the package store, the offline directory, then npm or git; writes nothing.
 * Exit code 0, or 1 when the review cannot be computed (or, with `--print-review`, is incomplete).
 */
export async function runBootstrapReview(
  opts: BootstrapReviewOpts & { printReview: boolean },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: BootstrapIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  try {
    return await withBatch(opts, log, env, async (cli, _inputs, review) => {
      if (opts.printReview) {
        if (!review.complete) {
          io.stderr.write(
            "capybara: bootstrap review: some archives could not be read; no hash to preseed\n",
          );
          return 1;
        }
        io.stdout.write(`${preseedLines(review.hash).join("\n")}\n`);
        return 0;
      }
      const gate = await cli.bootstrapReview.gate(review);
      io.stdout.write(`${reviewLines(review, gate).join("\n")}\n`);
      return 0;
    });
  } catch (e) {
    io.stderr.write(`capybara: bootstrap review failed: ${errMsg(e)}\n`);
    return 1;
  }
}

/**
 * `capybara bootstrap approve [--review-hash <hash>]`: grants the reviewed batch in one transaction
 * (source operator_cli, audited as operator), refusing a stale hash. Without `--review-hash` it
 * applies the `bootstrap.approvedReviews` preseed that matches the review (source operator_config,
 * audited as operator (config)). Runs in the migrate init stage, before serving replicas start.
 * Exit code 0 (also when nothing was left to grant), 1 when refused or failed.
 */
export async function runBootstrapApprove(
  opts: BootstrapReviewOpts & { reviewHash?: string; restore?: string[]; cleanupEpoch?: string },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: BootstrapIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  try {
    return await withBatch(opts, log, env, async (cli, inputs, review) => {
      let hash = opts.reviewHash;
      const via = hash !== undefined ? "cli" : "config";
      if (hash === undefined) {
        const preseeded = cli.config.bootstrap.approvedReviews;
        if (!preseeded.includes(review.hash)) {
          io.stderr.write(
            `capybara: bootstrap approve: ${preseeded.length === 0 ? "no --review-hash and no bootstrap.approvedReviews preseed" : `no preseeded hash in bootstrap.approvedReviews matches the review (${review.hash}); the preseed is stale`}. Run capybara bootstrap review and approve with --review-hash\n`,
          );
          return 1;
        }
        hash = review.hash;
      }
      const done = await cli.bootstrapReview.approve(inputs, hash, via, {
        ...(opts.restore !== undefined && { restore: opts.restore }),
        ...(opts.cleanupEpoch !== undefined && { cleanupEpoch: opts.cleanupEpoch }),
      });
      if (done.cleanup === "deferred")
        io.stdout.write(
          "Approved the storage grant and deployment profile only. Multipart cleanup remains disabled. Finish bootstrap and the exact storage migration, run capybara bootstrap review again, then run capybara bootstrap approve --review-hash <new hash> --cleanup-epoch <current epoch>.\n",
        );
      else if (done.cleanup === "approved" && opts.cleanupEpoch)
        io.stdout.write(`Reviewed personal storage cleanup at epoch ${opts.cleanupEpoch}.\n`);
      for (const g of done.granted) {
        io.stdout.write(`${g.name} ${g.version}: approved (grant generation ${g.generation})\n`);
      }
      for (const r of done.restored ?? []) {
        io.stdout.write(`${r.name} ${r.version}: restored ${r.keys.join(", ")}\n`);
      }
      for (const s of done.skipped) {
        io.stderr.write(
          `capybara: bootstrap approve: ${s.name} ${s.version}: not approved: ${s.reason}\n`,
        );
      }
      if (done.cleanup === "deferred") return 0;
      let summaryVerb = "Nothing left to approve in";
      if (done.granted.length > 0) summaryVerb = "Approved";
      else if ((done.restored?.length ?? 0) > 0) summaryVerb = "Restored revoked keys in";
      io.stdout.write(
        `${summaryVerb} the bootstrap batch ${done.hash}${via === "config" ? " (operator config)" : ""}.\n`,
      );
      return 0;
    });
  } catch (e) {
    if (e instanceof BootstrapReviewError) {
      io.stderr.write(`capybara: bootstrap approve: ${e.message}\n`);
      return 1;
    }
    io.stderr.write(`capybara: bootstrap approve failed: ${errMsg(e)}\n`);
    return 1;
  }
}
