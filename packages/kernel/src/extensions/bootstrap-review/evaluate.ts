import type { KernelDb } from "../../infra/database/kernel-db.js";
import { autoGrantRefusal } from "../auto-grant.js";
import { uncoveredForcing, unreviewedForcing } from "../isolated/tier.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { STORAGE_PLUGIN } from "../personal-storage.js";
import { readPlatformReview } from "../platform-route-review.js";
import { type ReviewDisplay, revisionReviewHash } from "../review-hash.js";
import type { ExtensionRevisionApprovals } from "../revision-approvals.js";
import {
  type ExtensionRevisionGrants,
  type GrantAuthority,
  isLive,
  type RevisionGrant,
  type RevisionIdentity,
} from "../revision-grants.js";
import type { BootstrapReviewContext } from "./context.js";
import { bootstrapRevisionDisplay, reviewedBatch, validProfile } from "./hash.js";
import {
  type BootstrapProfile,
  type BootstrapReview,
  type BootstrapReviewEntry,
  BootstrapReviewError,
  type BootstrapRevisionInput,
  type BootstrapStartGate,
  reopensWithoutServing,
  unavailablePinNames,
  ungrantedStatus,
} from "./types.js";

function liveRevocations(
  live: RevisionGrant,
): Pick<BootstrapReviewEntry, "revocations"> | undefined {
  if (
    live.disabledKeys.length === 0 &&
    live.retiredKeys.length === 0 &&
    Object.keys(live.retiredForcing).length === 0
  ) {
    return undefined;
  }
  return {
    revocations: {
      disabledKeys: [...live.disabledKeys].sort(),
      retiredKeys: [...live.retiredKeys].sort(),
      retiredForcing: live.retiredForcing,
    },
  };
}

function evaluateLiveGrantEntry(
  base: Omit<BootstrapReviewEntry, "status">,
  input: BootstrapRevisionInput,
  display: ReviewDisplay,
  reviewHash: string,
  live: RevisionGrant,
): BootstrapReviewEntry {
  // An automatic grant that does not count here (production, an official image) is no grant: the
  // operator's approval retires it. A live grant that no longer covers a forced realm is
  // replaced by a new approval.
  const autoRefused = live.authority === "auto" && autoGrantRefusal() !== undefined;
  // the grant never reviewed what this review shows: a realm this host forces, or a key (one a
  // newer kernel derives from the same package)
  const reviewGap =
    live.personalStorage !== display.personalStorage?.treeDigest ||
    Object.keys(unreviewedForcing({ fullAccess: display.execution.realms }, live)).length > 0 ||
    display.rows.some((row) => !live.keys.includes(row.key));
  // a grant narrower than the scope of an entry that serves every org (a named grant of a plugin
  // now required, builtin or config-declared): reviewed again for every org. Such an entry
  // serves every org whatever the grant's scope, so an `optional` grant covers it as `all` does:
  // only a `named` grant is narrower. An optional pin's scope follows its catalog item, which a
  // super admin may narrow: never compared here
  const servesEveryOrg = input.required || input.builtin || input.origin === "config";
  const narrower = servesEveryOrg && live.approvalScope.mode === "named";
  const unreviewed = reviewGap || narrower;
  // what the live grant withdrew: part of what the operator reviews, so a preseed taken before a
  // revocation never matches after it
  const withdrawn = liveRevocations(live);
  if (!autoRefused && !unreviewed) {
    return {
      ...base,
      status: "granted",
      display,
      reviewHash,
      generation: live.generation,
      authority: live.authority,
      ...withdrawn,
      // admission serves it only while it covers every forced realm (none revoked)
      serving:
        (!display.personalStorage ||
          (live.state === "approved" && !Object.keys(live.realms).length)) &&
        Object.keys(uncoveredForcing({ fullAccess: display.execution.realms }, live)).length === 0,
    };
  }
  return {
    ...base,
    status: ungrantedStatus(display),
    display,
    reviewHash,
    ...withdrawn,
    ...(unreviewed &&
      !autoRefused && {
        replaces: live.generation,
        replacesReason: reviewGap ? ("review" as const) : ("scope" as const),
      }),
  };
}

export async function evaluateBootstrapEntry(
  ctx: BootstrapReviewContext,
  input: BootstrapRevisionInput,
  host: BootstrapProfile,
  authority: GrantAuthority,
): Promise<BootstrapReviewEntry> {
  const base = {
    name: input.name,
    version: input.version,
    sha512: input.sha512,
    origin: input.origin,
    required: input.required,
    builtin: input.builtin,
    scope: input.scope,
  };
  const { artifact } = input;
  if (artifact.kind === "declarative") return { ...base, status: "declarative" };
  if (artifact.kind === "unavailable") {
    return { ...base, status: "unavailable", problem: artifact.problem };
  }
  const revision = { plugin: input.name, version: input.version, sha512: input.sha512 };
  const display = bootstrapRevisionDisplay(
    { ...input, artifact },
    {
      host,
      authority,
      previous: await ctx.previous(revision),
      origins: await readPlatformReview(input.name, ctx.config.get(), () => ctx.kdb.db),
      testIsolatedPoints: testIsolatedPointsFor(
        ctx.appOptions,
        input.origin === "config" ? revision : input.name,
      ),
    },
  );
  const reviewHash = revisionReviewHash(display);
  const live = await ctx.grants.live(revision);
  if (live) return evaluateLiveGrantEntry(base, input, display, reviewHash, live);
  const newest = await ctx.grants.get(revision);
  if (newest) {
    return {
      ...base,
      status: "revoked",
      display,
      reviewHash,
      terminal: { generation: newest.generation, state: newest.state },
      // every key revoked one by one: what a reopened review keeps revoked (--restore lifts it)
      ...(newest.state === "revoked" &&
        newest.disabledKeys.length > 0 && {
          revocations: {
            disabledKeys: [...newest.disabledKeys].sort(),
            retiredKeys: [...newest.retiredKeys].sort(),
            retiredForcing: newest.retiredForcing,
          },
        }),
    };
  }
  const status = ungrantedStatus(display);
  return { ...base, status, display, reviewHash };
}

/** The review of the collected batch against the grants as they are now (reads only). */
export async function evaluateBootstrapReview(
  ctx: BootstrapReviewContext,
  inputs: readonly BootstrapRevisionInput[],
): Promise<BootstrapReview> {
  const host = await ctx.host();
  const entries: BootstrapReviewEntry[] = [];
  for (const input of inputs)
    entries.push(await evaluateBootstrapEntry(ctx, input, host, "operator"));
  if (host !== "personal_storage") return reviewedBatch(host, entries);
  if (!ctx.consent)
    throw new BootstrapReviewError("incomplete", "Personal storage requires a cleanup review");
  const epoch = await ctx.consent.epoch();
  return {
    ...reviewedBatch(host, entries, await ctx.consent.scope(inputs)),
    ...(epoch && { cleanupEpoch: epoch }),
  };
}

/**
 * The previous approval a revision's display binds: the live grant of the install's approved
 * revision when that is another revision, else the newest live grant of another revision of the
 * plugin. A bootstrap pin not installed yet is granted without being promoted (and installs from
 * before the grant store have no approved revision), so without the fallback an upgraded pin would review like a
 * fresh one and match the release's fresh-deployment preseed (plan task 1.3f).
 */
export async function findPreviousGrant(
  kdb: KernelDb,
  grants: ExtensionRevisionGrants,
  revision: RevisionIdentity,
): Promise<RevisionGrant | undefined> {
  const isThis = (r: { version: string; sha512: string }) =>
    r.version === revision.version && r.sha512 === revision.sha512;
  const row = await kdb.db
    .selectFrom("extension_installs")
    .select(["approved_version", "approved_sha512"])
    .where("name", "=", revision.plugin)
    .executeTakeFirst();
  if (row?.approved_version && row.approved_sha512) {
    const approved = { version: row.approved_version, sha512: row.approved_sha512 };
    if (!isThis(approved)) {
      const live = await grants.live({ plugin: revision.plugin, ...approved });
      if (live) return live;
    }
  }
  // newest approval first
  return (await grants.forPlugin(revision.plugin)).find(
    (g) => isLive(g.state) && !isThis(g.revision),
  );
}

/**
 * The start gate's facts: the required revisions without a serving grant (a live `auto` grant
 * does not serve in an official image or with NODE_ENV=production).
 */
export async function evaluateStartGate(
  approvals: Pick<ExtensionRevisionApprovals, "startGate">,
  review: BootstrapReview,
): Promise<BootstrapStartGate> {
  const autoRefused = autoGrantRefusal() !== undefined;
  const serving = (e: BootstrapReviewEntry) =>
    e.status === "granted" && e.serving !== false && !(autoRefused && e.authority === "auto");
  const missing = new Set(
    review.entries
      .filter(
        (e) => (e.required || e.origin === "config") && !serving(e) && e.status !== "declarative",
      )
      .map((e) => `${e.name}@${e.version}`),
  );
  if (!validProfile(review.host, review.entries)) missing.add(STORAGE_PLUGIN);
  const installs = await approvals.startGate();
  for (const d of installs.missingRequired) {
    missing.add(`${d.revision.plugin}@${d.revision.version}`);
  }
  // granted but not serving: revoked keys (a realm); or terminal with key-by-key revocations a
  // reopen keeps (every key, or a forced realm). Only an explicit restore brings them back
  const revoked = review.entries
    .filter(
      (e) =>
        (e.required || e.origin === "config") &&
        (e.revocations?.disabledKeys.length ?? 0) > 0 &&
        ((e.status === "granted" && e.serving === false) || reopensWithoutServing(e)),
    )
    .map((e) => ({
      name: e.name,
      version: e.version,
      keys: e.revocations?.disabledKeys ?? [],
    }));
  const unavailable = unavailablePinNames(review);
  // Direct a personal replacement to the review that explains the separate epoch decision.
  // the restore names exactly the entries it lists, never another plugin's revocations
  const command =
    review.complete && (!review.cleanupEpoch || revoked.length > 0)
      ? `capybara bootstrap approve --review-hash ${review.hash}${revoked.length > 0 ? ` --restore ${revoked.map((r) => r.name).join(",")}` : ""}`
      : "capybara bootstrap review";
  return {
    missingRequired: [...missing].sort(),
    ...(revoked.length > 0 && { revoked }),
    ...(!review.complete && unavailable.length > 0 && { unavailable }),
    ...(review.complete && { hash: review.hash }),
    command,
  };
}
