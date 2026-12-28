import { newReviewTag, runClassifier } from "../classifier.js";
import { reviewRead, reviewRules } from "../rules.js";
import { applySessionGrants, type ReviewResult, type RuleHit } from "../types.js";
import { decidePermission } from "./permission-decision.js";
import {
  allow,
  buildClassifierCallArgs,
  commandOf,
  decidingHit,
  REVIEW_REASONS,
  REVIEWED_TOOLS,
  type ReviewCall,
  type ReviewInput,
  type ReviewRuntimeContext,
  type ReviewVerdict,
  reviewKindOf,
  reviewWrites,
  WRITE_TOOLS,
  writePathsOf,
} from "./types.js";

type ResolvedTarget =
  | { earlyVerdict: ReviewVerdict }
  | {
      earlyVerdict?: undefined;
      isWrite: boolean;
      paths: string[];
      workspace: string;
      target: string;
    };

function resolveReviewTarget(input: ReviewInput & ReviewCall): ResolvedTarget {
  // not a reviewed tool, a sandbox-mode write (the tools stay root-confined), or no device: the
  // tool call proceeds and fails on its own if it cannot
  if (!REVIEWED_TOOLS.has(input.toolKey) && !input.permissionProfile) {
    return { earlyVerdict: allow(REVIEW_REASONS.notReviewed, null) };
  }
  // a path call: the file writes, and a `Read` under a permission profile (its path is judged)
  const isWrite =
    WRITE_TOOLS.has(input.toolKey) ||
    (input.toolKey === "Read" && input.permissionProfile !== undefined);
  // every path the call names (a GenerateImage call without file_path writes none)
  const paths = isWrite ? writePathsOf(input.toolKey, input.input) : [];
  if (isWrite && paths.length === 0) {
    return { earlyVerdict: allow(REVIEW_REASONS.notReviewed, null) };
  }
  if (input.mode === "sandbox" && isWrite && !input.permissionProfile) {
    return { earlyVerdict: allow(REVIEW_REASONS.sandboxWrite, null) };
  }
  const workspace = input.workspace;
  if (workspace === undefined) {
    return { earlyVerdict: allow(REVIEW_REASONS.noDevice, null) };
  }
  // the classifier reads every path a write call writes, one per line
  const target = isWrite ? paths.join("\n") : commandOf(input.input);
  if (target === null) {
    // argument validation runs before this stage; a shape the tool itself will refuse
    return { earlyVerdict: allow(REVIEW_REASONS.notReviewed, null) };
  }
  return { isWrite, paths, workspace, target };
}

async function evaluateToolRules(
  ctx: ReviewRuntimeContext,
  input: ReviewInput & ReviewCall,
  isWrite: boolean,
  paths: readonly string[],
  target: string,
  workspace: string,
  rootOf: () => Promise<string>,
): Promise<ReviewResult> {
  const facts = {
    workspace,
    cwd: workspace,
    home: input.home ?? null,
    deviceHome: input.deviceHome ?? null,
    mode: input.mode,
    attended: input.attended,
    ...(input.serviceEntry !== undefined && { serviceEntry: input.serviceEntry }),
    ...(input.serviceLaunch && { serviceLaunch: input.serviceLaunch }),
    ...(input.writeRoots !== undefined && { writeRoots: input.writeRoots }),
  };
  // running a file this conversation wrote is not a development command (hardening spec R1)
  // a `Read` is judged as a read (its hits never carry a write rule's label)
  if (!isWrite) {
    return reviewRules(target, {
      ...facts,
      written: await ctx.writtenInTree(input.orgId, await rootOf(), facts),
    });
  }
  if (input.toolKey === "Read") {
    return reviewRead(paths[0] as string, facts);
  }
  return reviewWrites(paths, facts);
}

async function resolveRuleAskWithGrants(
  ctx: ReviewRuntimeContext,
  input: ReviewInput & ReviewCall,
  result: ReviewResult,
  rootOf: () => Promise<string>,
): Promise<{ verdict?: ReviewVerdict; remainingHit?: RuleHit | undefined }> {
  // a session grant covers its own class only, and only while the person is there to have
  // given it (hardening spec R4, R6): every ask hit granted and nothing unsure left
  const granted = input.attended ? await ctx.grantedRules(await rootOf()) : new Set<string>();
  const after = applySessionGrants(result, (rule) => granted.has(rule));
  if (after.outcome === "allow") {
    return { verdict: allow(REVIEW_REASONS.sessionGrant, after.hit?.id ?? null) };
  }
  if (after.outcome === "ask") {
    return {
      verdict: {
        decision: "ask",
        by: "rule",
        reason: after.hit?.reason ?? "This command needs the person's approval.",
        rule: after.hit?.id ?? null,
      },
    };
  }
  // the granted asks are settled; what is left is unsure, which the classifier decides
  return { remainingHit: after.hit };
}

async function classifyUnsureCommand(
  ctx: ReviewRuntimeContext,
  input: ReviewInput & ReviewCall,
  params: {
    isWrite: boolean;
    target: string;
    workspace: string;
    result: ReviewResult;
    hit: RuleHit | undefined;
    rootOf: () => Promise<string>;
  },
): Promise<ReviewVerdict> {
  // unsure: the classifier decides when the purpose is mapped; without one the deciding hit is a
  // catch-all (`unsure.*`), which no person can reason about as a class: it is an ask with no
  // grantable rule (`once` only), exactly as a classifier ask, and no stored grant is consulted.
  if (!(await ctx.classifierMapped(input.orgId))) {
    return {
      decision: "ask",
      by: "rule",
      reason: params.hit?.reason ?? "This command needs the person's approval.",
      rule: null,
    };
  }
  const answer = await runClassifier(
    ctx.classifierDeps,
    buildClassifierCallArgs(input, {
      mode: input.mode,
      kind: params.isWrite ? "write" : "command",
      text: params.target,
      cwd: params.workspace,
      ruleHits: params.result.hits,
      personMessages: await ctx.personMessages(await params.rootOf()),
      tag: newReviewTag(),
      ...(input.permissionCandidate ? { permissionCandidate: input.permissionCandidate } : {}),
    }),
  );
  return {
    decision: answer.decision,
    by: "classifier",
    reason: answer.reason,
    // a classifier decision has no rule hit: session-wide class approval is offered only for rule asks
    rule: null,
  };
}

export async function decideCommandReview(
  ctx: ReviewRuntimeContext,
  input: ReviewInput & ReviewCall,
  decidePermissionFn: (
    input: ReviewInput & ReviewCall,
    result: ReviewResult,
    opts: Parameters<typeof decidePermission>[3],
  ) => Promise<ReviewVerdict> = (inp, res, opts) => decidePermission(ctx, inp, res, opts),
): Promise<ReviewVerdict> {
  const resolved = resolveReviewTarget(input);
  if (resolved.earlyVerdict) return resolved.earlyVerdict;

  const { isWrite, paths, workspace, target } = resolved;
  // the person's messages and the session grants live on the root, whatever conversation the
  // caller named (a sub-agent's conversation carries agent-authored task text, never shown here)
  let root: string | undefined;
  const rootOf = async (): Promise<string> =>
    (root ??= await ctx.rootConversationOf(input.orgId, input.conversationId));

  const result = await evaluateToolRules(ctx, input, isWrite, paths, target, workspace, rootOf);
  let hit = decidingHit(result.hits, result.outcome);

  if (result.outcome === "deny") {
    return {
      decision: "deny",
      by: "rule",
      reason: hit?.reason ?? "The command review blocks this command.",
      rule: hit?.id ?? null,
    };
  }
  // the activated permission review has its own order after the fixed denies
  if (input.permissionProfile) {
    return decidePermissionFn(input, result, {
      kind: reviewKindOf(input.toolKey, isWrite),
      target,
      workspace,
      rootOf,
    });
  }
  if (result.outcome === "allow" && !input.permissionCandidate) {
    return allow(hit?.reason ?? "The command review allows this command.", hit?.id ?? null);
  }
  if (result.outcome === "ask" && !input.permissionCandidate) {
    const grantResult = await resolveRuleAskWithGrants(ctx, input, result, rootOf);
    if (grantResult.verdict) return grantResult.verdict;
    hit = grantResult.remainingHit;
  }

  return classifyUnsureCommand(ctx, input, {
    isWrite,
    target,
    workspace,
    result,
    hit,
    rootOf,
  });
}
