import { audit } from "../../identity/audit.js";
import { profileKey, STORAGE_PLUGIN } from "../personal-storage.js";
import {
  type ExecutionRealm,
  fullAccessKey,
  isLive,
  type NewRevisionGrant,
  type RevisionGrant,
  RevisionGrantError,
} from "../revision-grants.js";
import type { ApproveBootstrapOptions, BootstrapReviewContext } from "./context.js";
import { evaluateBootstrapEntry } from "./evaluate.js";
import { bootstrapBatchHash, validProfile } from "./hash.js";
import {
  APPROVAL_SOURCE,
  type ApprovalVia,
  type BootstrapApproval,
  type BootstrapReview,
  type BootstrapReviewEntry,
  BootstrapReviewError,
  type BootstrapRevisionInput,
  reopensRevoked,
  reopensWithoutServing,
  scopeOf,
  skipReason,
  unavailablePinNames,
} from "./types.js";

function validateApprovalPreconditions(
  review: BootstrapReview,
  hash: string,
  via: "cli" | "config",
  opts: ApproveBootstrapOptions,
): { restore: string[]; restorable: Map<string, BootstrapReviewEntry> } {
  if (!validProfile(review.host, review.entries)) {
    throw new BootstrapReviewError(
      "incomplete",
      "Personal storage requires the verified built-in storage pin and an isolated contract",
    );
  }
  if (!review.complete) {
    throw new BootstrapReviewError(
      "incomplete",
      `Some archives could not be read (${unavailablePinNames(review).join(", ")}): put them in the bootstrap directory (bootstrap.dir) and review again`,
    );
  }
  if (review.hash !== hash) {
    throw new BootstrapReviewError(
      "stale",
      `The review hash ${hash} is stale: the bootstrap review is now ${review.hash}. Run \`capybara bootstrap review\` and approve what it shows`,
    );
  }
  const restore = [...new Set(opts.restore ?? [])];
  if (restore.length > 0 && via !== "cli") {
    throw new Error("Only the operator's CLI review restores revoked keys");
  }
  // each named entry must show revoked keys in the review the operator approved
  const restorable = new Map(
    review.entries
      .filter((e) => (e.revocations?.disabledKeys.length ?? 0) > 0)
      .map((e) => [e.name, e] as const),
  );
  const unknown = restore.filter((name) => !restorable.has(name));
  if (unknown.length > 0) {
    throw new BootstrapReviewError(
      "restore",
      `--restore names ${unknown.join(", ")}, which the review shows with no revoked key; restorable: ${[...restorable.keys()].join(", ") || "none"}`,
    );
  }
  if (
    opts.cleanupEpoch !== undefined &&
    (via !== "cli" || !review.cleanup || review.cleanupEpoch !== opts.cleanupEpoch)
  ) {
    throw new BootstrapReviewError(
      "stale",
      "Read the current personal cleanup epoch and review again",
    );
  }
  return { restore, restorable };
}

async function finalizeProfileAndConsent(
  ctx: BootstrapReviewContext,
  review: BootstrapReview,
  inputs: readonly BootstrapRevisionInput[],
  via: "cli" | "config",
  granted: BootstrapApproval["granted"],
  restore: readonly string[],
  cleanupEpoch: string | undefined,
): Promise<BootstrapApproval["cleanup"]> {
  const store = review.entries.find(
    (e) => e.name === STORAGE_PLUGIN && e.origin === "manifest" && e.required,
  );
  if (ctx.profiles && store && (via === "cli" || granted.some((g) => g.name === STORAGE_PLUGIN))) {
    await ctx.profiles.approve(await profileKey(review.host), review.hash);
  }
  if (review.host !== "personal_storage") return undefined;
  // A key restore is never implicit cleanup consent. Its queued changes
  // invalidate the former authority even when the revision stays live.
  if (restore.length && cleanupEpoch === undefined) return undefined;
  if (!ctx.consent || !ctx.profiles || !review.cleanup || !store?.display?.personalStorage) {
    throw new BootstrapReviewError("incomplete", "Missing personal storage approval evidence");
  }
  return ctx.consent.approve(
    inputs,
    store.display.personalStorage,
    review.cleanup,
    review.hash,
    via,
    granted.find((g) => g.name === STORAGE_PLUGIN)?.generation,
    cleanupEpoch,
  );
}

async function restoreRevokedKeys(
  ctx: BootstrapReviewContext,
  review: BootstrapReview,
  inputs: readonly BootstrapRevisionInput[],
  done: BootstrapApproval,
  reopened: ReadonlyMap<string, number>,
  restore: readonly string[],
  restorable: ReadonlyMap<string, BootstrapReviewEntry>,
): Promise<{
  granted: BootstrapApproval["granted"];
  restored: NonNullable<BootstrapApproval["restored"]>;
}> {
  // read again: a generation this approval just opened carries the revocations it restores
  const after = new Map((await ctx.review(inputs)).entries.map((e) => [e.name, e] as const));
  const restored: NonNullable<BootstrapApproval["restored"]> = [];
  const granted = [...done.granted];
  // in name order, the order grantAll locked their install rows in
  for (const name of [...restore].sort()) {
    const e = after.get(name);
    const reviewed = restorable.get(name)?.revocations?.disabledKeys ?? [];
    const keys = (e?.revocations?.disabledKeys ?? []).filter((key) => reviewed.includes(key));
    if (!e || keys.length === 0) continue;
    const revision = { plugin: e.name, version: e.version, sha512: e.sha512 };
    const generation = e.generation ?? e.terminal?.generation;
    // the generation the operator reviewed, or the one this approval opened for it
    const reviewedEntry = restorable.get(name);
    const expected =
      done.granted.find((g) => g.name === name)?.generation ??
      reopened.get(name) ??
      reviewedEntry?.generation ??
      reviewedEntry?.terminal?.generation;
    if (generation !== expected) {
      throw new BootstrapReviewError(
        "stale",
        `The grant of ${name} changed since it was reviewed: run \`capybara bootstrap review\` and approve what it shows`,
      );
    }
    // its install row is locked (grantAll), then the grant: the lock order every grant writer
    // keeps. Bound to the generation and revocations read: one revoked since is never restored
    const grant = await ctx.grants.restoreKeys(revision, keys, null, {
      generation: generation as number,
      disabledKeys: e.revocations?.disabledKeys ?? [],
    });
    // the full-access realms the restore gives back: copied into every org the grant reaches
    const realms = Object.fromEntries(
      (Object.entries(grant.realms) as [ExecutionRealm, string[]][]).filter(([realm]) =>
        keys.includes(fullAccessKey(realm)),
      ),
    );
    await audit(ctx.kdb.db, {
      action: "extension.permission_keys_restored",
      target: e.name,
      detail: {
        plugin: e.name,
        version: e.version,
        sha512: e.sha512,
        generation: grant.generation,
        restored: keys,
        realms,
        actor: "operator (cli)",
        batchHash: review.hash,
      },
    });
    restored.push({ name: e.name, version: e.version, keys });
    if (reopened.has(name) && isLive(grant.state)) {
      // the generation this approval opened born revoked serves now: it is granted like the
      // rest of the batch (its login wanted active, the approval audited)
      await ctx.dbLogins?.desireOnGrant(e.name, { declared: e.origin === "config" });
      await audit(ctx.kdb.db, {
        action: "extension.permissions_approved",
        target: e.name,
        detail: {
          version: e.version,
          sha512: e.sha512,
          generation: grant.generation,
          source: grant.source,
          authority: grant.authority,
          actor: "operator (cli)",
          batchHash: review.hash,
          reviewHash: reviewedEntry?.reviewHash ?? null,
          realms: grant.realms,
          keys: grant.keys,
        },
      });
      granted.push({ name: e.name, version: e.version, generation: grant.generation });
      await ctx.promoteIfRunning(revision);
    }
  }
  return { granted, restored };
}

/**
 * Exchanges the batch hash for the revision grants, in one transaction: the review is computed
 * again inside it (the grants and previous approvals as they are now), a hash that differs is
 * refused as stale, and every approvable revision is granted and audited
 * (`extension.permissions_approved`, actor operator). `cli` may reopen a revoked or retired
 * revision (a fresh human review); `config` (a preseed) never does.
 */
export async function approveBootstrapBatch(
  ctx: BootstrapReviewContext,
  inputs: readonly BootstrapRevisionInput[],
  hash: string,
  via: "cli" | "config",
  opts: ApproveBootstrapOptions = {},
): Promise<BootstrapApproval> {
  // One batch approval at a time: replicas applying the same preseed do not audit twice
  await ctx.xactLock.lock("capybara.bootstrap-approve");
  if ((await ctx.host()) === "personal_storage") {
    if (!ctx.consent) {
      throw new BootstrapReviewError("incomplete", "Missing personal storage consent service");
    }
    await ctx.consent.lockBatch(inputs);
  }
  const review = await ctx.review(inputs);
  const { restore, restorable } = validateApprovalPreconditions(review, hash, via, opts);
  const { reopened, ...done } = await ctx.grantAll(review, inputs, via, restore);
  if (restore.length === 0) {
    const cleanup = await finalizeProfileAndConsent(
      ctx,
      review,
      inputs,
      via,
      done.granted,
      restore,
      opts.cleanupEpoch,
    );
    if (cleanup !== undefined) done.cleanup = cleanup;
    return done;
  }
  const { granted, restored } = await restoreRevokedKeys(
    ctx,
    review,
    inputs,
    done,
    reopened,
    restore,
    restorable,
  );
  const cleanup = await finalizeProfileAndConsent(
    ctx,
    review,
    inputs,
    via,
    done.granted,
    restore,
    opts.cleanupEpoch,
  );
  if (cleanup !== undefined) done.cleanup = cleanup;
  // an entry restored here is not also reported as left revoked
  const back = new Set(restored.map((r) => r.name));
  return {
    ...done,
    granted,
    skipped: done.skipped.filter((s) => !back.has(s.name)),
    restored,
  };
}

/**
 * `extensionPermissions.autoApprove` (outside production only): grants every grantable revision
 * of the batch with source `auto`, each with its own display under the `auto` authority, in one
 * transaction.
 */
export async function autoApproveBootstrapBatch(
  ctx: BootstrapReviewContext,
  inputs: readonly BootstrapRevisionInput[],
): Promise<BootstrapApproval> {
  await ctx.xactLock.lock("capybara.bootstrap-approve");
  const host = await ctx.host();
  const entries: BootstrapReviewEntry[] = [];
  for (const input of inputs) entries.push(await evaluateBootstrapEntry(ctx, input, host, "auto"));
  if (host === "personal_storage") {
    throw new BootstrapReviewError("incomplete", "Personal storage requires operator approval");
  }
  const review = { hash: bootstrapBatchHash(host, entries), host, entries, complete: true };
  const { reopened: _reopened, ...done } = await ctx.grantAll(review, inputs, "auto");
  return done;
}

type SingleEntryOutcome =
  | { kind: "granted"; entry: { name: string; version: string; generation: number } }
  | { kind: "reopened"; name: string; generation: number }
  | { kind: "skipped"; entry: { name: string; version: string; reason: string } }
  | { kind: "noop" };

async function recordOrReplaceGrant(
  ctx: BootstrapReviewContext,
  e: BootstrapReviewEntry & {
    display: NonNullable<BootstrapReviewEntry["display"]>;
    reviewHash: string;
  },
  input: BootstrapRevisionInput,
  via: ApprovalVia,
): Promise<{ grant: RevisionGrant } | { skippedReason: string }> {
  const revision = { plugin: e.name, version: e.version, sha512: e.sha512 };
  const record = {
    revision,
    purposes: e.display.rows.map(({ key, zh, en }) => ({ key, zh, en })),
    realms: e.display.execution.realms,
    reviewHash: e.reviewHash,
    personalStorage: e.display.personalStorage?.treeDigest,
    approvalScope: scopeOf(input),
    source: APPROVAL_SOURCE[via],
    publisher: { evidence: e.origin === "config" ? "none" : "pin_only" },
    approvedBy: null,
  } satisfies NewRevisionGrant;
  if (e.replaces !== undefined) {
    // the live grant never reviewed what this host forces now: replaced only by the
    // operator's own review (the CLI), never a preseed or automatic approval
    if (via !== "cli") {
      return {
        skippedReason:
          e.replacesReason === "scope"
            ? "its grant covers a narrower scope than every org, which this plugin serves; only `capybara bootstrap approve --review-hash` replaces it"
            : "its grant does not cover what this host forces now; only `capybara bootstrap approve --review-hash` or the admin console replaces it",
      };
    }
    const live = await ctx.grants.live(revision);
    if (live?.generation !== e.replaces) {
      throw new RevisionGrantError("conflict", "The live grant changed while reviewing it");
    }
    return {
      grant: await ctx.grants.replaceApprovalScope(record, live, undefined, { fresh: true }),
    };
  }
  return { grant: await ctx.grants.record(record) };
}

async function grantSingleEntry(
  ctx: BootstrapReviewContext,
  reviewHash: string,
  e: BootstrapReviewEntry,
  input: BootstrapRevisionInput | undefined,
  via: ApprovalVia,
  restore: readonly string[],
  isGrantable: boolean,
): Promise<SingleEntryOutcome> {
  if (!isGrantable || !input || !e.display || !e.reviewHash) {
    if (e.status !== "granted" && e.status !== "declarative") {
      return {
        kind: "skipped",
        entry: { name: e.name, version: e.version, reason: skipReason(e, via) },
      };
    }
    return { kind: "noop" };
  }
  if (reopensWithoutServing(e) && !restore.includes(e.name)) {
    // reopening it would open a generation that never serves (born revoked, or without the
    // full access this host forces) and change the batch hash: only a restore brings it back
    return {
      kind: "skipped",
      entry: {
        name: e.name,
        version: e.version,
        reason: reopensRevoked(e)
          ? `every key of its grant stays revoked; restore with --restore ${e.name}`
          : `the full access this host forces stays revoked; restore with --restore ${e.name}`,
      },
    };
  }
  let grant: RevisionGrant;
  try {
    const result = await recordOrReplaceGrant(
      ctx,
      { ...e, display: e.display, reviewHash: e.reviewHash },
      input,
      via,
    );
    if ("skippedReason" in result) {
      return {
        kind: "skipped",
        entry: { name: e.name, version: e.version, reason: result.skippedReason },
      };
    }
    grant = result.grant;
  } catch (err) {
    if (err instanceof RevisionGrantError && err.code !== "invalid") {
      return { kind: "skipped", entry: { name: e.name, version: e.version, reason: err.message } };
    }
    throw err;
  }
  if (!isLive(grant.state)) {
    // reopened with its revocations, which cover every key: the caller restores it next
    return { kind: "reopened", name: e.name, generation: grant.generation };
  }
  await ctx.dbLogins?.desireOnGrant(e.name, { declared: e.origin === "config" });
  await audit(ctx.kdb.db, {
    action: "extension.permissions_approved",
    target: e.name,
    detail: {
      version: e.version,
      sha512: e.sha512,
      generation: grant.generation,
      source: grant.source,
      authority: grant.authority,
      // who approved: the operator through the CLI or the deployment config, or autoApprove
      actor: via === "auto" ? "auto" : `operator (${via})`,
      batchHash: reviewHash,
      reviewHash: e.reviewHash,
      personalStorage: e.display.personalStorage?.treeDigest,
      realms: grant.realms,
      keys: grant.keys,
    },
  });
  await ctx.promoteIfRunning({ plugin: e.name, version: e.version, sha512: e.sha512 });
  return {
    kind: "granted",
    entry: { name: e.name, version: e.version, generation: grant.generation },
  };
}

export async function grantBootstrapBatch(
  ctx: BootstrapReviewContext,
  review: BootstrapReview,
  inputs: readonly BootstrapRevisionInput[],
  via: ApprovalVia,
  restore: readonly string[] = [],
): Promise<BootstrapApproval & { reopened: Map<string, number> }> {
  const granted: BootstrapApproval["granted"] = [];
  /** Entries reopened born revoked (their revocations carried), restored by the caller. */
  const reopened = new Map<string, number>();
  const skipped: BootstrapApproval["skipped"] = [];
  const byName = new Map(inputs.map((i) => [`${i.origin}:${i.name}`, i]));
  const grantable = (entry: BootstrapReviewEntry) =>
    entry.status === "approvable" || (entry.status === "revoked" && via === "cli");
  if (
    review.entries.some(
      (entry) =>
        (grantable(entry) || restore.includes(entry.name)) &&
        entry.display?.rows.some((row) => row.platformCredential),
    )
  ) {
    throw new Error("Platform credential grants require a signed-in super admin");
  }
  // the entries to restore too: their install rows are locked here with the rest
  const names = [
    ...new Set([...review.entries.filter(grantable).map((entry) => entry.name), ...restore]),
  ];
  if (names.length > 0) {
    // A replacement or a restore can move an install's approved generation. Lock installs
    // before any grant rows, like replica promotion, and take the install locks in name order.
    await ctx.kdb.db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "in", names)
      .orderBy("name")
      .forNoKeyUpdate()
      .execute();
  }
  for (const e of review.entries) {
    const outcome = await grantSingleEntry(
      ctx,
      review.hash,
      e,
      byName.get(`${e.origin}:${e.name}`),
      via,
      restore,
      grantable(e),
    );
    if (outcome.kind === "granted") granted.push(outcome.entry);
    else if (outcome.kind === "reopened") reopened.set(outcome.name, outcome.generation);
    else if (outcome.kind === "skipped") skipped.push(outcome.entry);
  }
  return { hash: review.hash, granted, skipped, reopened };
}
