import { asPlatform } from "../../infra/database/org-scope.js";
import type { KernelLogger } from "../../log.js";
import { CleanupFenceError } from "../storage-cleanup-policy.js";
import type { AtStartBootstrapOptions, BootstrapReviewContext } from "./context.js";
import { preseedReviewReport } from "./hash.js";
import {
  type BootstrapReview,
  type BootstrapRevisionInput,
  type BootstrapStartGate,
  BootstrapStartGateError,
} from "./types.js";

function hasPendingEntry(review: BootstrapReview): boolean {
  return review.entries.some((e) => e.status === "approvable");
}

async function applyPreseedOrReport(
  ctx: BootstrapReviewContext,
  review: BootstrapReview,
  inputs: readonly BootstrapRevisionInput[],
  preseeded: readonly string[],
): Promise<{ review: BootstrapReview; granted: number }> {
  if (review.complete && hasPendingEntry(review) && preseeded.includes(review.hash)) {
    const done = await asPlatform("apply the bootstrap review preseed", () =>
      ctx.approve(inputs, review.hash, "config"),
    );
    ctx.log.info("bootstrap review: preseeded approval applied (operator config)", {
      hash: review.hash,
      granted: done.granted.map((g) => `${g.name}@${g.version}`),
      ...(done.skipped.length > 0 && { skipped: done.skipped }),
    });
    // read again: a granted entry's serving follows its recorded grant
    return { review: await ctx.review(inputs), granted: done.granted.length };
  }
  if (preseeded.length > 0 && (!review.complete || !preseeded.includes(review.hash))) {
    // A preseed that cannot be applied is never silent (plan task 1.3f): distinguish an
    // incomplete offline review from a stale preseed. Warn while something is pending or
    // required is missing, else log a note (nothing left to approve).
    const missingRequired = (await ctx.gate(review)).missingRequired.length > 0;
    const report = preseedReviewReport(review, preseeded, {
      pending: hasPendingEntry(review),
      missingRequired,
    });
    if (report) {
      ctx.log[report.level](report.message, report.fields);
    }
  }
  return { review, granted: 0 };
}

function logReplacingGrants(log: KernelLogger, review: BootstrapReview): void {
  const replacing = review.entries.filter((e) => e.replaces !== undefined);
  if (replacing.length === 0) return;
  // a preseed or automatic approval never replaces a live grant: never silent either
  log.warn(
    "bootstrap review: live grants no longer cover what these revisions need; only the operator's review replaces them",
    {
      revisions: replacing.map(
        (e) => `${e.name}@${e.version} (${e.replacesReason === "scope" ? "scope" : "review"})`,
      ),
      command: review.complete
        ? `capybara bootstrap approve --review-hash ${review.hash}`
        : "capybara bootstrap review",
    },
  );
}

async function applyAutoApproveIfEnabled(
  ctx: BootstrapReviewContext,
  review: BootstrapReview,
  inputs: readonly BootstrapRevisionInput[],
): Promise<{ review: BootstrapReview; granted: number }> {
  if (!ctx.config.get().extensionPermissions.autoApprove || !hasPendingEntry(review)) {
    return { review, granted: 0 };
  }
  const done = await asPlatform("auto-approve the bootstrap batch", () => ctx.autoApprove(inputs));
  if (done.granted.length > 0) {
    ctx.log.warn(
      "extensionPermissions.autoApprove is ON: these revisions were granted without review, full access included; never enable this in production",
      {
        granted: done.granted.map((g) => {
          const realms = review.entries.find((e) => e.name === g.name)?.display?.execution.realms;
          const suffix =
            realms && Object.keys(realms).length > 0
              ? ` (full access: ${Object.keys(realms).join(", ")})`
              : "";
          return `${g.name}@${g.version}${suffix}`;
        }),
      },
    );
  }
  // read again: a granted entry's serving follows its recorded grant
  return { review: await ctx.review(inputs), granted: done.granted.length };
}

/**
 * The kernel start's step. Reads the batch without network, applies a matching
 * `bootstrap.approvedReviews` preseed (operator config), grants the batch when `autoApprove` is
 * on (with the banner), then computes the start gate. With `enforce` (the start's last pass,
 * before it serves) a missing required approval refuses the start
 * (`BootstrapStartGateError`: the revisions, the batch hash and the command), and so does a
 * gate that cannot be computed (fail closed); without it (the pass before the host loads, so a
 * preseed or `autoApprove` grant admits the config-declared extensions in this start) the gate
 * is only returned, and a failure only warns.
 */
export async function runBootstrapReviewAtStart(
  ctx: BootstrapReviewContext,
  o: AtStartBootstrapOptions,
): Promise<(BootstrapStartGate & { granted: number }) | undefined> {
  // The optional first review may warn on missing pins, but never on replica divergence.
  if (ctx.config.get().extensionHost?.personalStorage && !(await ctx.consent?.checkStartup())) {
    throw new CleanupFenceError();
  }
  let granted = 0;
  try {
    const inputs = await ctx.collect({ ...o, network: o.network ?? false });
    let review = await ctx.review(inputs);
    const preseed = await applyPreseedOrReport(
      ctx,
      review,
      inputs,
      ctx.config.get().bootstrap.approvedReviews,
    );
    review = preseed.review;
    granted += preseed.granted;
    logReplacingGrants(ctx.log, review);
    const auto = await applyAutoApproveIfEnabled(ctx, review, inputs);
    review = auto.review;
    granted += auto.granted;
    const gate = await ctx.gate(review);
    if (o.enforce && gate.missingRequired.length > 0) {
      ctx.log.error("missing required approval: the kernel refuses to serve", {
        missingRequired: gate.missingRequired,
        ...(gate.hash !== undefined && { hash: gate.hash }),
        ...(gate.unavailable !== undefined && { unavailable: gate.unavailable }),
        command: gate.command,
      });
      throw new BootstrapStartGateError(gate);
    }
    return { ...gate, granted };
  } catch (err) {
    if (err instanceof BootstrapStartGateError) throw err;
    if (o.enforce) {
      ctx.log.error(
        "bootstrap review: the start gate could not be computed; the kernel refuses to serve",
        { err },
      );
      throw new Error(
        `The start gate could not be computed, so the kernel does not serve: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    ctx.log.warn("bootstrap review: the start gate could not be computed", { err });
    return undefined;
  }
}
