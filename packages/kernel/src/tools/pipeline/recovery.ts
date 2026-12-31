import { sql } from "kysely";
import { managedStartedText } from "../../background/launch.js";
import { ISOLATION_UNAVAILABLE_MESSAGE } from "../../extensions/sources.js";
import { UNCERTAIN_COMMAND_TEXT } from "../../runtime/context/pairing.js";
import { MAX_STEP_MODEL_CALLS, modelCallIdemKey } from "../../runtime/model-call.js";
import { outsideSandboxConsentText } from "../../sandbox/outside-consent-text.js";
import { BASH_SPILL_CHARS, type BashInput, recoveredBashResult } from "../builtins/sandbox/bash.js";
import { SCOPE_DENIED_TOOL_TEXT } from "../builtins/sandbox/common.js";
import { spillIfLarge } from "../outputs.js";
import { unavailableText } from "./messages.js";
import { viewForContent } from "./presentation.js";
import type { PipelineRuntime, ServiceBlocked, ToolCall, ToolStepContext } from "./types.js";

/**
 * A new run claim can resume between provider settlement and the `tool_result` append.
 * Read the journal for this exact call only. Never re-enter the tool or request a grant.
 */
export async function recoverBash(
  runtime: Pick<PipelineRuntime, "deps" | "config" | "sandboxes">,
  ctx: Pick<ToolStepContext, "orgId" | "accountId" | "conversationId" | "runId">,
  call: Pick<ToolCall, "id" | "input">,
) {
  const recorded = await runtime.sandboxes?.recoverCommand?.({
    orgId: ctx.orgId,
    accountId: ctx.accountId,
    conversationId: ctx.conversationId,
    runId: ctx.runId,
    callId: call.id,
  });
  if (!recorded) return;
  if (recorded.kind === "uncertain") {
    return { isError: true, recovery: "uncertain" as const, content: UNCERTAIN_COMMAND_TEXT };
  }
  if (recorded.kind === "refused") {
    return {
      isError: true,
      content: recorded.consent
        ? outsideSandboxConsentText(recorded.consent)
        : SCOPE_DENIED_TOOL_TEXT,
    };
  }
  if (recorded.kind === "failed") return { isError: true, content: recorded.message };
  if (recorded.kind === "background") {
    const { id, description, output_path } = recorded.task;
    return {
      isError: false,
      content: managedStartedText(id, description, output_path),
      contentTypes: ["text"],
      view: { kind: "command" as const, description, exitCode: null, timedOut: false },
    };
  }
  const cfg = runtime.config.get();
  const result = recoveredBashResult(
    call.input as BashInput,
    recorded,
    cfg.sandbox.limits.maxCommandSeconds,
  );
  const spilled = await spillIfLarge(
    recorded.archive?.content ?? result.text,
    {
      spillChars: recorded.archive ? 0 : Math.min(cfg.tools.outputSpillChars, BASH_SPILL_CHARS),
      previewChars: cfg.tools.outputPreviewChars,
    },
    async (content) =>
      recorded.archive ??
      runtime.deps.outputs.save({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        callId: call.id,
        content,
        bashRunId: ctx.runId,
      }),
  );
  const content = spilled.content + result.deferredHint;
  return {
    ...spilled,
    content,
    isError: result.isError,
    contentTypes: ["text"],
    view: viewForContent(result.view, result.text, content, spilled.outputId),
    display: result.display,
  };
}

/**
 * Whether an execution of this call was admitted outside the sandbox (a per-call escalation's
 * full reach, under any profile): an intent past admission, or one revoked after dispatch, whose
 * device-wide scope came from the call's escalation grant.
 */
// org-filter: runId is the call context's own run (ctx.runId), a runtime uuid, never caller input
export async function admittedOutsideSandbox(
  runtime: Pick<PipelineRuntime, "deps">,
  runId: string,
  callId: string,
): Promise<boolean> {
  const rows = await runtime.deps.db
    .selectFrom("sandbox_operation_intents as i")
    .select(["i.rules", "i.state", "i.outcome_unknown"])
    .where("i.run_id", "=", runId)
    .where("i.call_id", "=", callId)
    .where("i.method", "in", ["exec", "background"])
    .execute();
  return rows.some((r) => {
    const admitted = r.state === "revoked" ? r.outcome_unknown : r.state !== "pending";
    return admitted && r.rules.outsideSandbox === true;
  });
}

/** The highest attempt of any approval of the call, of every kind (0: none yet). */
// org-filter: runId is the call context's own run (ctx.runId), a runtime uuid, never caller input
export async function lastAttempt(
  runtime: Pick<PipelineRuntime, "deps">,
  runId: string,
  callId: string,
): Promise<number> {
  const row = await runtime.deps.db
    .selectFrom("approvals")
    .select(sql<number | null>`max(attempt)`.as("attempt"))
    .where("run_id", "=", runId)
    .where("call_id", "=", callId)
    .executeTakeFirst();
  return Number(row?.attempt ?? 0);
}

/**
 * A device service's report (the call scope, browser use spec §7.1) on the device the call's
 * conversation works in (the root conversation's for a sub-agent, as the sandbox tools resolve
 * it): a report that names no device is about that one; a report naming another device id (the
 * conversation moved to another device during the call) is ignored with a warning, never asked
 * about.
 */
export async function ownDeviceReport(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  toolKey: string,
  blocked: ServiceBlocked | undefined,
): Promise<(ServiceBlocked & { deviceId: string }) | undefined> {
  if (blocked === undefined) return undefined;
  const conv = await runtime.deps.db
    .selectFrom("conversations")
    .select("device_id")
    .where("id", "=", ctx.parent?.rootConversationId ?? ctx.conversationId)
    .where("org_id", "=", ctx.orgId)
    .executeTakeFirst();
  const deviceId = conv?.device_id ?? null;
  if (deviceId !== null && (blocked.deviceId === null || blocked.deviceId === deviceId)) {
    return { ...blocked, deviceId };
  }
  runtime.deps.log.warn("ignored refused hosts reported for another device than the call's", {
    runId: ctx.runId,
    toolKey,
    deviceId: blocked.deviceId,
  });
  return undefined;
}

export async function isolatedToolUnavailable(
  runtime: Pick<PipelineRuntime, "replicas">,
  ctx: ToolStepContext,
  toolKey: string,
  plugin: string,
  name: string,
): Promise<string | undefined> {
  const replicas = runtime.replicas;
  if (
    !replicas ||
    !(await replicas
      .isolationRefusesKey(plugin, `permissions.tools:${name}`, ctx.orgId)
      .catch(() => false))
  ) {
    return undefined;
  }
  return unavailableText(toolKey, ISOLATION_UNAVAILABLE_MESSAGE.toLowerCase());
}

/**
 * Tool keys with full definitions in the final model request for this step. A missing request
 * returns null. ToolSearch callers normally skip the load check for a full request (one without
 * a catalog). Dispatch diagnostics can request the recorded keys in that case as well. The
 * event log is the source of the recorded keys.
 */
export async function sentTools(
  runtime: Pick<PipelineRuntime, "deps">,
  ctx: ToolStepContext,
  includeFullRequest = false,
): Promise<Set<string> | null> {
  // Attempts can reach MAX_STEP_MODEL_CALLS after reactive overflow fix-ups; the assistant_message
  // comes from the last attempt, so scan from the top.
  for (let attempt = MAX_STEP_MODEL_CALLS; attempt >= 1; attempt--) {
    const e = await runtime.deps.eventLog.findByIdem(
      ctx.conversationId,
      modelCallIdemKey(ctx.runId, ctx.step, attempt),
    );
    if (e?.type !== "model_call") continue;
    const { tools, catalog } = e.payload.request;
    return catalog === undefined && !includeFullRequest
      ? null
      : new Set((tools ?? []).map((t) => t.key));
  }
  return null;
}
