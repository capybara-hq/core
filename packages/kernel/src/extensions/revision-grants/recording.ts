import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { assertWithdrawalComplete } from "../../devices/withdrawal-fence.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { autoGrantRefusal } from "../auto-grant.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import type { ExtensionRevisionGrantsHost } from "./host.js";
import { oweLostHostServices, updateGrantRow } from "./host-services.js";
import {
  carriedGrantState,
  continuityProblem,
  isLive,
  normalizeGrantInput,
  purposesDigest,
} from "./model.js";
import {
  advanceApprovedGeneration,
  hydrateGrant,
  queryLiveRow,
  requireLiveRow,
  revisionIs,
} from "./queries.js";
import {
  type ApprovalScope,
  type ExecutionRealm,
  type GrantAuthority,
  type GrantRow,
  type GrantSource,
  type NewRevisionGrant,
  type PurposeRow,
  REVIVING_SOURCES,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
  SOURCE_AUTHORITY,
  SUPERSEDING_AUTO,
} from "./types.js";

function sameReview(
  db: KernelSchemaDb,
  live: GrantRow,
  reviewHash: string,
): Promise<RevisionGrant> {
  if (live.review_hash === reviewHash && live.state === "approved") return hydrateGrant(db, live);
  const reason =
    live.review_hash === reviewHash ? `is ${live.state}` : "was approved under another review";
  throw new RevisionGrantError(
    "conflict",
    `The live grant of ${live.plugin}@${live.version} ${reason}`,
  );
}

type ExistingLiveResolution =
  | { returned: { grant: RevisionGrant; created: false } }
  | { superseding: boolean; carried: string[]; replacedAuto: RevisionGrant | undefined };

async function resolveExistingLive(
  host: ExtensionRevisionGrantsHost,
  live: GrantRow | undefined,
  input: NewRevisionGrant,
  superseding: boolean,
): Promise<ExistingLiveResolution> {
  if (live && live.authority === "auto" && SUPERSEDING_AUTO.has(input.source)) {
    // A person's or the operator's review supersedes an automatic grant (which never counts in
    // production or an official image, and elsewhere only stands in until someone reviews): the
    // automatic one is retired and the review opens the next generation.
    if (live.review_hash === input.reviewHash) {
      return {
        returned: { grant: await sameReview(host.db, live, input.reviewHash), created: false },
      };
    }
    await updateGrantRow(host, live, input.approvedBy, { state: "retired" }, { superseded: true });
    return {
      superseding: true,
      carried: live.disabled_keys,
      replacedAuto: await hydrateGrant(host.db, live),
    };
  }
  if (live) {
    return {
      returned: { grant: await sameReview(host.db, live, input.reviewHash), created: false },
    };
  }
  return { superseding, carried: [], replacedAuto: undefined };
}

function resolveCarriedAndCheckRevival(
  newest: RevisionGrant | undefined,
  input: NewRevisionGrant,
  superseding: boolean,
  carried: string[],
): string[] {
  // A generation revoked key by key keeps its revocations when a review reopens it: only an
  // explicit restore lifts them. A whole-grant revocation adds none, so a review restores what
  // it revoked but not keys revoked one by one before it; the review display lists those, and
  // a review that would carry every key is blocked (buildRevisionReview)
  const nextCarried =
    newest &&
    newest.state === "revoked" &&
    newest.disabledKeys.length > 0 &&
    REVIVING_SOURCES.has(input.source)
      ? newest.disabledKeys
      : carried;
  if (newest && !superseding && !REVIVING_SOURCES.has(input.source)) {
    // A revoked or retired revision comes back only through a fresh human review, never
    // through a preseed, automatic approval or continuity re-running.
    throw new RevisionGrantError(
      "terminal",
      `The grant of ${input.revision.plugin}@${input.revision.version} is ${newest.state}; only a new review restores it`,
    );
  }
  return nextCarried;
}

async function resolveAuthorityAndContinuity(
  db: KernelSchemaDb,
  input: NewRevisionGrant,
  purposes: readonly PurposeRow[],
  realms: Partial<Record<ExecutionRealm, string[]>>,
): Promise<{ authority: GrantAuthority; continued: GrantRow | undefined }> {
  if (!input.continuedFrom) {
    return {
      authority: SOURCE_AUTHORITY[input.source as Exclude<GrantSource, "continuity">],
      continued: undefined,
    };
  }
  // A shared lock: continuations from one source don't queue behind each other, and a
  // revocation of the source waits for this transaction.
  const continued = await queryLiveRow(db, input.continuedFrom, "share");
  if (!continued) {
    throw new RevisionGrantError("not_live", "Continuity needs a live grant to continue");
  }
  const problem = continuityProblem(await hydrateGrant(db, continued), {
    purposes,
    realms,
    approvalScope: input.approvalScope,
    publisher: input.publisher,
  });
  if (problem) throw new RevisionGrantError("not_continuous", `Not a continuation: ${problem}`);
  return { authority: continued.authority, continued };
}

async function assertScopeWithdrawalsComplete(
  db: KernelSchemaDb,
  plugin: string,
  scope: ApprovalScope,
): Promise<void> {
  if (scope.mode === "named") {
    for (const orgId of scope.orgs) await assertWithdrawalComplete(db, plugin, orgId);
  } else {
    await assertWithdrawalComplete(db, plugin);
  }
}

async function insertGrantGeneration(
  db: KernelSchemaDb,
  input: NewRevisionGrant,
  normalized: {
    purposes: readonly PurposeRow[];
    realms: Partial<Record<ExecutionRealm, string[]>>;
    keys: readonly string[];
  },
  authority: GrantAuthority,
  continued: GrantRow | undefined,
): Promise<number | undefined> {
  const { revision } = input;
  const { next } = await db
    .selectFrom("extension_revision_grants")
    .select(sql<number>`coalesce(max(generation), 0) + 1`.as("next"))
    .where(revisionIs(revision))
    .executeTakeFirstOrThrow();
  const inserted = await db
    .insertInto("extension_revision_grants")
    .values({
      plugin: revision.plugin,
      version: revision.version,
      sha512: revision.sha512,
      generation: next,
      keys: JSON.stringify(normalized.keys),
      purposes: JSON.stringify(normalized.purposes),
      purposes_digest: purposesDigest(normalized.purposes),
      realms: JSON.stringify(normalized.realms),
      review_hash: input.reviewHash,
      personal_storage: input.personalStorage ?? null,
      approval_scope: input.approvalScope.mode,
      source: input.source,
      authority,
      publisher:
        input.publisher.evidence === "verified" ? JSON.stringify(input.publisher.identity) : null,
      publisher_evidence: input.publisher.evidence,
      continued_version: continued?.version ?? null,
      continued_sha512: continued?.sha512 ?? null,
      continued_generation: continued?.generation ?? null,
      approved_by: input.approvedBy,
    })
    .onConflict((conflict) => conflict.doNothing())
    .returning("generation")
    .executeTakeFirst();
  return inserted ? next : undefined;
}

async function recordNamedScopeOrgs(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
  generation: number,
  scope: ApprovalScope,
): Promise<void> {
  if (scope.mode !== "named") return;
  const orgs = [...new Set(scope.orgs)];
  // org-filter: deployment-wide: a platform approval lists the orgs of its named scope.
  await asPlatform("record the named approval scope of a revision grant", () =>
    db
      .insertInto("extension_revision_grant_orgs")
      .values(orgs.map((orgId) => ({ ...revision, generation, org_id: orgId })))
      .execute(),
  );
}

async function finalizeRecordedGrant(
  host: ExtensionRevisionGrantsHost,
  stored: GrantRow,
  carried: readonly string[],
  actor: string | null,
  replacedAuto: RevisionGrant | undefined,
): Promise<{ grant: RevisionGrant; created: true }> {
  const keep = carried.filter((key) => stored.keys.includes(key));
  if (keep.length > 0) {
    // the replaced automatic generation's revocations stand (the new generation never served
    // without them: compared with what it replaced below, not with its own insert)
    await updateGrantRow(
      host,
      stored,
      actor,
      {
        state: keep.length === stored.keys.length ? "revoked" : "partially_revoked",
        revoked_by_keys: keep.length === stored.keys.length,
        disabled_keys: keep,
      },
      { superseded: true },
    );
    const carriedGrant = await host.get({
      plugin: stored.plugin,
      version: stored.version,
      sha512: stored.sha512,
    });
    if (!carriedGrant) throw new RevisionGrantError("not_found", "The recorded grant is missing");
    if (replacedAuto)
      await oweLostHostServices(host, replacedAuto, carriedGrant, "an automatic grant replaced");
    return { grant: carriedGrant, created: true };
  }
  const grant = await hydrateGrant(host.db, stored);
  if (replacedAuto)
    await oweLostHostServices(host, replacedAuto, grant, "an automatic grant replaced");
  return { grant, created: true };
}

export async function recordGrantReporting(
  host: ExtensionRevisionGrantsHost,
  input: NewRevisionGrant,
  internal: { superseding?: boolean } = {},
): Promise<{ grant: RevisionGrant; created: boolean }> {
  if (input.source === "auto") {
    // Defense in depth behind the config refusal: automatic approval never writes a grant in
    // an official image or with NODE_ENV=production, whatever the configuration says.
    const refused = autoGrantRefusal();
    if (refused !== undefined) throw new RevisionGrantError("invalid", refused);
  }
  const normalized = normalizeGrantInput(
    input,
    testIsolatedPointsFor(host.appOptions, input.revision),
  );
  const { revision } = input;
  const live = await queryLiveRow(host.db, revision, "update");
  const resolved = await resolveExistingLive(host, live, input, internal.superseding === true);
  if ("returned" in resolved) return resolved.returned;

  const newest = await host.get(revision);
  const carried = resolveCarriedAndCheckRevival(
    newest,
    input,
    resolved.superseding,
    resolved.carried,
  );
  const { authority, continued } = await resolveAuthorityAndContinuity(
    host.db,
    input,
    normalized.purposes,
    normalized.realms,
  );
  await assertScopeWithdrawalsComplete(host.db, revision.plugin, input.approvalScope);

  const generation = await insertGrantGeneration(host.db, input, normalized, authority, continued);
  if (generation === undefined) {
    // Another transaction recorded this revision first (its commit released our insert).
    const winner = await queryLiveRow(host.db, revision, "update");
    if (!winner) {
      throw new RevisionGrantError("conflict", "The revision changed while recording its grant");
    }
    return { grant: await sameReview(host.db, winner, input.reviewHash), created: false };
  }
  await recordNamedScopeOrgs(host.db, revision, generation, input.approvalScope);

  const stored = await queryLiveRow(host.db, revision, "update");
  if (!stored) throw new RevisionGrantError("not_found", "The recorded grant is missing");
  return finalizeRecordedGrant(host, stored, carried, input.approvedBy, resolved.replacedAuto);
}

function assertReplaceScopeConsent(input: NewRevisionGrant, actorTokenId?: string): void {
  const human = input.source === "review" && input.approvedBy !== null;
  const operator =
    (input.source === "operator_cli" || input.source === "operator_config") &&
    input.approvedBy === null;
  if (actorTokenId !== undefined || (!human && !operator)) {
    throw new RevisionGrantError("invalid", "Replacing a live scope grant needs human consent");
  }
}

function assertExpectedGrantMatches(previous: RevisionGrant, expected: RevisionGrant): void {
  if (
    canonicalJson(previous.revision) !== canonicalJson(expected.revision) ||
    previous.generation !== expected.generation ||
    previous.reviewHash !== expected.reviewHash ||
    previous.state !== expected.state ||
    canonicalJson(previous.disabledKeys) !== canonicalJson(expected.disabledKeys) ||
    canonicalJson(previous.retiredKeys) !== canonicalJson(expected.retiredKeys) ||
    canonicalJson(previous.retiredForcing) !== canonicalJson(expected.retiredForcing)
  ) {
    throw new RevisionGrantError("conflict", "The live grant changed while reviewing its scope");
  }
}

export async function replaceGrantApprovalScope(
  host: ExtensionRevisionGrantsHost,
  input: NewRevisionGrant,
  expected: RevisionGrant,
  actorTokenId?: string,
  opts: { fresh?: boolean } = {},
): Promise<RevisionGrant> {
  assertReplaceScopeConsent(input, actorTokenId);
  const live = await requireLiveRow(host.db, input.revision);
  const previous = await hydrateGrant(host.db, live);
  assertExpectedGrantMatches(previous, expected);

  await updateGrantRow(host, live, input.approvedBy, { state: "retired" }, { superseded: true });
  let next = (await host.recordReporting(input, { superseding: true })).grant;
  const keys = new Set(next.keys);
  // Revocations always carry over: a review never restores a key a person revoked (a key is
  // restored only explicitly: `capybara bootstrap approve --restore`, #1566 for other plugins).
  // A fresh review (a realm this host forces again) consents to the host reasons anew, so
  // retirements do not carry over.
  const disabled = previous.disabledKeys.filter((key) => keys.has(key));
  const retired = opts.fresh ? [] : previous.retiredKeys.filter((key) => keys.has(key));
  const retiredForcing = opts.fresh ? {} : previous.retiredForcing;
  if (disabled.length || retired.length || Object.keys(retiredForcing).length) {
    const remaining = next.keys.filter((key) => !disabled.includes(key) && !retired.includes(key));
    next = await updateGrantRow(
      host,
      await requireLiveRow(host.db, input.revision),
      input.approvedBy,
      {
        state: carriedGrantState(disabled.length, remaining.length),
        revoked_by_keys: disabled.length > 0 && remaining.length === 0,
        disabled_keys: disabled,
        retired_keys: retired,
        retired_forcing: retiredForcing,
      },
      { superseded: true },
    );
  }
  await oweLostHostServices(host, previous, next, "a revision grant's scope replaced");
  // the install never points at a generation that does not serve
  if (isLive(next.state)) await advanceApprovedGeneration(host.db, next, previous.generation);
  return next;
}
