import { ToolError } from "@capybara-hq/plugin-sdk";
import { availability } from "../../../platform/availability.js";
import {
  type ErrorRole,
  errorRoleOf,
  nextStepFor,
  resolveNext,
  toToolError,
} from "../../../platform/errors.js";
import {
  type FileCardDetail,
  fileCardDetail,
  type ResolvedFile,
} from "../../../platform/file-ref.js";
import {
  OPERATION_ID,
  type OperationContext,
  type PlatformOperation,
  PRECHECK_TIMEOUT_MS,
} from "../../../platform/operation.js";
import { type PersonFieldSpec, PersonFieldsRefused } from "../../../platform/person-fields.js";
import { BUILTIN } from "../../builtin-names.js";
import type { CallPolicy, CallPolicyContext } from "../../registry.js";
import { hasOutputRef } from "./format.js";
import {
  classOf,
  fileOf,
  operationOf,
  outputRefText,
  paramsOf,
  personFieldsOf,
  precheckOf,
  precheckText,
  summaryOf,
  unavailableOpText,
} from "./operation-helpers.js";
import {
  confirmCtx,
  inOperationScope,
  type PlatformInput,
  type PlatformToolDeps,
} from "./types.js";

type PolicyResult<T> = { ok: true; value: T } | { ok: false; denyReason: string };

async function resolvePolicyPersonFields(
  op: PlatformOperation,
  params: unknown,
  orgId: string,
  octx: OperationContext,
  role: ErrorRole,
): Promise<PolicyResult<{ target: { zh: string; en: string }; fields: PersonFieldSpec[] } | null>> {
  try {
    const fields = await inOperationScope(op, orgId, () => personFieldsOf(op, params, octx));
    return { ok: true, value: fields };
  } catch (e) {
    if (e instanceof PersonFieldsRefused) return { ok: false, denyReason: e.message };
    // a target that cannot be read (gone, not allowed) is the write's own error
    return {
      ok: false,
      denyReason: toToolError(e, (code) => nextStepFor(op.errors, code, role)).message,
    };
  }
}

async function resolvePolicyFile(
  op: PlatformOperation,
  params: unknown,
  deps: PlatformToolDeps,
  octx: OperationContext,
  ctx: CallPolicyContext,
  role: ErrorRole,
): Promise<PolicyResult<{ file: ResolvedFile | null; card: FileCardDetail | null }>> {
  try {
    const file = await fileOf(
      op,
      params,
      deps,
      octx,
      ctx.rootConversationId ?? ctx.conversationId,
      ctx.signal,
    );
    const card = file !== null ? await fileCardDetail(file) : null;
    return { ok: true, value: { file, card } };
  } catch (e) {
    if (e instanceof ToolError) return { ok: false, denyReason: e.message };
    return {
      ok: false,
      denyReason: toToolError(e, (code) => nextStepFor(op.errors, code, role)).message,
    };
  }
}

function parseCallInput(
  deps: PlatformToolDeps,
  input: PlatformInput,
): PolicyResult<{ op: PlatformOperation; params: unknown }> {
  try {
    const op = operationOf(deps, "call", input.operation);
    // params that cannot run are refused here, so the person is never asked to confirm them
    const params = paramsOf(op, input.params);
    return { ok: true, value: { op, params } };
  } catch (e) {
    if (e instanceof ToolError) return { ok: false, denyReason: e.message };
    throw e;
  }
}

export async function buildCallPolicy(
  deps: PlatformToolDeps,
  raw: unknown,
  ctx: CallPolicyContext,
): Promise<CallPolicy | null> {
  const input = raw as PlatformInput;
  if (input.action !== "call") return null;
  const id = input.operation;
  const key = `${BUILTIN.Platform}:${id !== undefined && OPERATION_ID.test(id) ? id : "unknown"}`;
  const deny = (denyReason: string): CallPolicy => ({
    key,
    policy: "deny",
    remember: false,
    denyReason,
  });

  const parsed = parseCallInput(deps, input);
  if (!parsed.ok) return deny(parsed.denyReason);
  const { op, params } = parsed.value;

  const f = await deps.actor.facts(ctx);
  const verdict = availability(op, f);
  if (!verdict.ok) return deny(unavailableOpText(op.id, verdict.reason));
  if (op.confirm === "read") return { key, policy: "allow", remember: false };
  // the card shows the raw input: a write must carry what it writes, not a reference to it
  if (hasOutputRef((ctx.rawInput as PlatformInput | undefined)?.params)) {
    return deny(outputRefText(op.id));
  }

  const role = errorRoleOf(f);
  const octx = confirmCtx(ctx, role);
  const pfResult = await resolvePolicyPersonFields(op, params, ctx.orgId, octx, role);
  if (!pfResult.ok) return deny(pfResult.denyReason);
  const personFields = pfResult.value;

  const failed = await inOperationScope(op, ctx.orgId, () =>
    precheckOf(op, params, ctx, role, deps.precheckTimeoutMs ?? PRECHECK_TIMEOUT_MS, deps.log),
  );
  if (failed !== null) {
    const next = resolveNext(failed.next, role) ?? nextStepFor(op.errors, failed.code, role);
    return deny(precheckText(op.id, failed.code, failed.message, next));
  }

  // the file the write takes: read, checked and hashed before the card (spec §5)
  const fileResult = await resolvePolicyFile(op, params, deps, octx, ctx, role);
  if (!fileResult.ok) return deny(fileResult.denyReason);
  const { file, card } = fileResult.value;

  const sctx: OperationContext = {
    ...octx,
    ...(op.personFields !== undefined && {
      personAsk: personFields?.fields.map((field) => field.path) ?? [],
    }),
    ...(file !== null && { file }),
  };
  const [cls, summary] = await inOperationScope(op, ctx.orgId, () =>
    Promise.all([classOf(op, params, octx), summaryOf(op, params, sctx)]),
  );
  return {
    key,
    policy: "ask",
    // org / platform writes are confirmed every time (spec §6.2); so is one whose card shows a
    // file (§5: the person confirms these bytes). Person fields do not decide the consent (R5)
    remember: card === null && cls === "personal" && op.rememberable !== false,
    summary,
    ...(personFields !== null && { personFields }),
    ...(card !== null && { file: card }),
    // its result is shown once to the run's person: only they may consent to it
    ...(op.revealsOnce !== undefined && { personOnly: true as const }),
    // it changes what the person consents to: only they decide, never their profile
    ...(op.personOnly === true && { personOnly: true as const, personDecides: true as const }),
  };
}
