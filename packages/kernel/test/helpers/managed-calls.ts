import { randomUUID } from "node:crypto";
import type { SandboxHandle } from "@capybara-hq/plugin-sdk";
import type { Kysely } from "kysely";
import { resolveConversationOrg } from "../../src/conversations/job-org.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { type ExecutionClaim, RunExecution } from "../../src/runtime/run-execution.js";
import {
  type HeldProvider,
  SandboxService,
  type SandboxUseInfo,
} from "../../src/sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../../src/sandbox/use-context.js";
import type { BuiltinCallContext, BuiltinTool } from "../../src/tools/registry.js";
import type { TestKernel } from "./runs.js";

/**
 * Direct builtin calls on the activated tree (permission activation W4): a tool that enters a
 * device goes through the managed operation route, which admits a call only under the current
 * server execution claim of a running run whose log holds the call's `tool_call_started`. These
 * helpers give a test that calls a builtin without the run loop exactly that, as the pipeline
 * does it.
 */

/** A running run of `conversationId` triggered by `accountId`, claimed for execution. */
export async function startClaimedRun(
  k: TestKernel,
  raw: Kysely<unknown>,
  conversationId: string,
  accountId: string,
  automationRunId: string | null = null,
): Promise<{ runId: string; claim: ExecutionClaim }> {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const db = kernelDb(raw as Kysely<any>);
  const runId = randomUUID();
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationId,
      trigger_account_id: accountId,
      status: "running",
      agent_version: 1,
      trigger_seq: 0,
      automation_run_id: automationRunId,
    })
    .execute();
  const orgId = await resolveConversationOrg(db, conversationId);
  if (!orgId) throw new Error("the fixture conversation has no owner");
  const claim = await withOrgScope(orgId, () =>
    k.app.get(RunExecution).claim(conversationId, runId, randomUUID()),
  );
  if (!claim) throw new Error("the run could not be claimed");
  return { runId, claim };
}

/** Appends the canonical `tool_call_started` of `callId` (the pipeline writes it before a call). */
export async function recordCallStarted(
  raw: Kysely<unknown>,
  conversationId: string,
  runId: string,
  callId: string,
  toolKey: string,
): Promise<void> {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const db = kernelDb(raw as Kysely<any>);
  await db.transaction().execute(async (tx) => {
    const conv = await tx
      .selectFrom("conversations")
      .select(["last_seq", "org_id"])
      .where("id", "=", conversationId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const seq = Number(conv.last_seq) + 1;
    await tx
      .insertInto("conversation_events")
      .values({
        conversation_id: conversationId,
        org_id: conv.org_id,
        run_id: runId,
        seq,
        type: "tool_call_started",
        payload: JSON.stringify({ callId, toolKey }),
      })
      .execute();
    await tx
      .updateTable("conversations")
      .set({ last_seq: seq })
      .where("id", "=", conversationId)
      .execute();
  });
}

/**
 * Runs `tool` with `input` as the pipeline does: the call's `tool_call_started` in the log of
 * `ctx.conversationId`, then the call under the run's claim fence. `ctx` must carry the claim
 * (`executionClaim`) and its `runId`.
 */
export async function runClaimed(
  k: TestKernel,
  raw: Kysely<unknown>,
  tool: BuiltinTool,
  input: Record<string, unknown>,
  ctx: BuiltinCallContext,
): ReturnType<BuiltinTool["run"]> {
  const claim = ctx.executionClaim;
  if (!claim || !ctx.runId) throw new Error("the call context carries no execution claim");
  await recordCallStarted(raw, ctx.conversationId, ctx.runId, ctx.callId, tool.spec.name);
  return k.app.get(RunExecution).withClaim(
    claim,
    () => true,
    () => tool.run(input, ctx),
  );
}

/**
 * Uses the device of `use` once on the managed route of a real kernel, as a tool call of a run
 * does (`SandboxService.withOperations`): a claimed running run of the holder conversation
 * triggered by the actor's account ({@link startClaimedRun}), the call's `tool_call_started`
 * ({@link recordCallStarted}), then the use under the run's claim fence. Every provider call in
 * `fn` is admitted by the real operation intents for that conversation's permission profile.
 * The holder must be a root conversation of the actor's account in the device's org; an unbound
 * holder is bound to the device first (admission enters only the conversation's own device). The
 * run it starts is settled (`completed`) when the use ends, so the holder can be used again.
 * `opts.run` reuses a running run the test already claimed instead (left as it is).
 */
export async function managedUseOn<T>(
  k: TestKernel,
  raw: Kysely<unknown>,
  use: SandboxUseContext,
  fn: (h: SandboxHandle, p: HeldProvider, info: SandboxUseInfo, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  opts: { run?: { runId: string; claim: ExecutionClaim } } = {},
): Promise<T> {
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  const db = kernelDb(raw as Kysely<any>);
  await db
    .updateTable("conversations")
    .set({ device_policy: "auto", device_id: use.deviceId })
    .where("id", "=", use.holderConversationId)
    .where("device_id", "is", null)
    .execute();
  const { runId, claim } =
    opts.run ?? (await startClaimedRun(k, raw, use.holderConversationId, use.actor.accountId));
  try {
    const callId = randomUUID();
    await recordCallStarted(raw, use.holderConversationId, runId, callId, "Bash");
    return await k.app.get(RunExecution).withClaim(
      claim,
      () => true,
      () =>
        k.app
          .get(SandboxService)
          .withOperations(
            { ...use, actor: { ...use.actor, runId } },
            { claim, callId, deadlineMs: Date.now() + 30_000 },
            fn,
            signal,
          ),
    );
  } finally {
    if (!opts.run)
      await db.updateTable("runs").set({ status: "completed" }).where("id", "=", runId).execute();
  }
}

/**
 * A free root conversation of `accountId` (agent `agentId`) already bound to `deviceId`: the
 * holder of a setup use through {@link managedUseOn} that seeds the device's workspace (a free
 * conversation writes the workspace; a bound one only its project root) while the conversation
 * under test keeps no run or call of the setup. Returns its id.
 */
export async function setupConversationOn(
  raw: Kysely<unknown>,
  opts: { orgId: string; agentId: string; accountId: string; deviceId: string },
): Promise<string> {
  const id = randomUUID();
  // biome-ignore lint/suspicious/noExplicitAny: the test pool carries no schema types
  await kernelDb(raw as Kysely<any>)
    .insertInto("conversations")
    .values({
      id,
      org_id: opts.orgId,
      agent_id: opts.agentId,
      account_id: opts.accountId,
      device_id: opts.deviceId,
      source: "web",
    })
    .execute();
  return id;
}
