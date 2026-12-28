import { parseOperationRules } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelReadInvocation, KernelReadMethod } from "../kernel-read.js";
import type { SandboxAuthorityOperation } from "../operation-authority.js";
import type { SandboxUseContext } from "../use-context.js";
import { denied, readEnrollment } from "./helpers.js";
import type {
  OperationIntentsHost,
  OperationInvocation,
  ResolvedAdmission,
  VerifyPublication,
} from "./types.js";

function expectedKernelReadStatus(purpose: KernelReadInvocation["purpose"]): "queued" | "running" {
  if (purpose === "project_root") return "queued";
  if (purpose === "write_base" || purpose === "git_root") return "running";
  return denied("Unknown kernel read purpose");
}

/** Current run claim plus its actual tool_call_started row authorize an internal invocation identity. */
async function assertClaim(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  invocation: OperationInvocation,
): Promise<void> {
  const c = invocation.claim;
  if (
    !Number.isSafeInteger(invocation.ordinal) ||
    invocation.ordinal < 0 ||
    c.orgId !== ctx.orgId ||
    c.conversationId !== ctx.holderConversationId ||
    c.runId !== ctx.actor.runId
  )
    denied("Operation invocation does not match its executing run");
  const run = await host.db
    .selectFrom("runs")
    .select(["execution_id", "trigger_account_id", "status"])
    .where("id", "=", c.runId)
    .where("conversation_id", "=", c.conversationId)
    .forShare()
    .executeTakeFirst();
  if (
    !run ||
    run.execution_id !== c.executionId ||
    run.trigger_account_id !== ctx.actor.accountId ||
    run.status !== "running"
  )
    denied("The tool execution claim is no longer current");
  // org-filter: c.conversationId is the fenced run's conversation in ctx.orgId
  const call = await host.db
    .selectFrom("conversation_events")
    .select("seq")
    .where("conversation_id", "=", c.conversationId)
    .where("run_id", "=", c.runId)
    .where("type", "=", "tool_call_started")
    .where(sql<string>`payload->>'callId'`, "=", invocation.callId)
    .executeTakeFirst();
  if (!call) denied("The operation has no recorded tool invocation");
}

async function assertKernelReadRun(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  read: KernelReadInvocation,
): Promise<void> {
  const c = read.claim;
  const status = expectedKernelReadStatus(read.purpose);
  const run = await host.db
    .selectFrom("runs")
    .select(["execution_id", "trigger_account_id", "status"])
    .where("id", "=", c.runId)
    .where("conversation_id", "=", c.conversationId)
    .forShare()
    .executeTakeFirst();
  if (
    !run ||
    run.execution_id !== c.executionId ||
    run.trigger_account_id !== ctx.actor.accountId ||
    run.status !== status
  )
    denied("The kernel read's execution claim is no longer current");
}

export async function resolveInvocation(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  i: OperationInvocation,
  method: SandboxAuthorityOperation,
  signal: AbortSignal,
): Promise<ResolvedAdmission> {
  signal.throwIfAborted();
  const current = await host.authority.resolveInvocation(
    ctx,
    method,
    { runId: i.claim.runId, callId: i.callId },
    signal,
  );
  host.locks.assertHeld("device", ctx.deviceId);
  host.locks.assertHeld("root", i.claim.rootId);
  await assertClaim(host, ctx, i);
  if (current.rootConversationId !== i.claim.rootId)
    denied("The operation root no longer matches the execution claim");
  const deadline = Math.min(current.admitBeforeMs, i.deadlineMs);
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now())
    denied("Operation admission deadline elapsed");
  const machine = await readEnrollment(host, ctx.orgId, ctx.deviceId);
  if (current.owner && !machine) denied("The device enrollment is unavailable");
  return { ...current, deadline, machine };
}

export async function browseAdmission(
  host: OperationIntentsHost,
  ctx: { orgId: string; deviceId: string; accountId: string },
  signal: AbortSignal,
  verifyPublication: VerifyPublication,
  narrow?: { readRoots: readonly string[] },
) {
  const admission = await host.authority.resolveBrowseAdmission(ctx, signal, narrow);
  await readEnrollment(host, ctx.orgId, ctx.deviceId);
  return { ...admission, rules: await verifyPublication(admission.rules) };
}

export async function preparationAdmission(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  signal: AbortSignal,
  verifyPublication: VerifyPublication,
) {
  const current = await host.authority.resolve(ctx, "stat", signal);
  host.locks.assertHeld("device", ctx.deviceId);
  await readEnrollment(host, ctx.orgId, ctx.deviceId);
  return {
    rootConversationId: current.rootConversationId,
    rules: await verifyPublication(current.rules),
  };
}

export async function kernelReadAdmission(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  read: KernelReadInvocation,
  method: KernelReadMethod,
  path: string,
  signal: AbortSignal,
  verifyPublication: VerifyPublication,
) {
  const c = read.claim;
  if (
    c.orgId !== ctx.orgId ||
    c.conversationId !== ctx.holderConversationId ||
    c.runId !== ctx.actor.runId
  )
    denied("The kernel read does not match its run start");
  const { rules } = await host.authority.resolveKernelRead(ctx, read, method, path, signal);
  host.locks.assertHeld("root", c.rootId);
  await assertKernelReadRun(host, ctx, read);
  await readEnrollment(host, ctx.orgId, ctx.deviceId);
  return verifyPublication(parseOperationRules(rules));
}

export async function readRulesAdmission(
  host: OperationIntentsHost,
  ctx: SandboxUseContext,
  i: OperationInvocation,
  method: SandboxAuthorityOperation,
  signal: AbortSignal,
  verifyPublication: VerifyPublication,
) {
  const current = await resolveInvocation(host, ctx, i, method, signal);
  if (current.rules.outsideSandbox) denied("File operations cannot run outside the sandbox");
  return verifyPublication(parseOperationRules(current.rules));
}
