import { ToolError } from "@capybara-hq/plugin-sdk";
import { type ErrorRole, OPERATION_ERROR_NEXT, sentence } from "../../../platform/errors.js";
import type { ResolvedFile } from "../../../platform/file-ref.js";
import type {
  ConfirmClass,
  OperationContext,
  OperationErrorNext,
  PlatformOperation,
} from "../../../platform/operation.js";
import {
  type PersonFieldSpec,
  PersonFieldsRefused,
  planPersonFields,
} from "../../../platform/person-fields.js";
import type { CallPolicyContext } from "../../registry.js";
import { issuesText } from "./format.js";
import { type Action, confirmCtx, type PlatformToolDeps } from "./types.js";

const unknownOperationText = (id: string) =>
  `Unknown operation "${id}". Use browse or search to find an operation id, then describe it.`;
export const missingText = (action: Action, field: string, what: string) =>
  `Action ${action} needs "${field}": pass ${what}.`;
const invalidParamsText = (id: string, problems: string) =>
  `Invalid params for ${id}: ${problems}. Call describe with operation "${id}" for its input schema and an example, then call again.`;
export const unavailableOpText = (id: string, reason: string) =>
  `Operation ${id} is unavailable, so do not call it again as is: ${reason}`;
export const precheckText = (id: string, code: string, message: string, next: string | undefined) =>
  `Operation ${id} cannot run now: ${code}: ${sentence(message)} ${next ?? OPERATION_ERROR_NEXT}`;
const secretRecordText = (id: string, path: string, target: string) =>
  `Operation ${id} cannot run now: platform.secret_record_web_only: \`${path}\` is a secret record, which a secure input request cannot ask for. Tell the person to enter it on the web page of ${target}.`;
/** Model-visible: an operation takes a file, and this kernel has no resolver wired (a bug). */
const filesUnavailableText = (id: string) =>
  `Operation ${id} takes a file, which this deployment cannot read right now; tell the person to use the web page instead.`;
export const outputRefText = (id: string) =>
  `Operation ${id} writes, and its params hold a {"$output": ...} reference, which the person confirming would see instead of the content. Pass the content inline in params and call again.`;

/** The operation of a `call` / `describe`; a `ToolError` when there is none (model-visible). */
export function operationOf(
  deps: PlatformToolDeps,
  action: Action,
  id: string | undefined,
): PlatformOperation {
  if (id === undefined || id === "") {
    throw new ToolError(missingText(action, "operation", "an operation id from browse or search"));
  }
  const op = deps.ops.get(id);
  if (op === null) throw new ToolError(unknownOperationText(id));
  return op;
}

/** `params` checked against the operation's schema; a `ToolError` naming `describe` otherwise. */
export function paramsOf(
  op: PlatformOperation,
  params: Record<string, unknown> | undefined,
): unknown {
  const parsed = op.input.safeParse(params ?? {});
  if (!parsed.success) throw new ToolError(invalidParamsText(op.id, issuesText(parsed.error)));
  return parsed.data;
}

/**
 * The file one call takes (spec §5): `op.fileRef` of the validated input, resolved and checked
 * against its limits; null when the operation takes none for this input. Refusals are
 * model-visible `ToolError`s; other errors propagate.
 */
export async function fileOf(
  op: PlatformOperation,
  params: unknown,
  deps: PlatformToolDeps,
  ctx: OperationContext,
  rootConversationId: string,
  signal: AbortSignal | undefined,
): Promise<ResolvedFile | null> {
  const wanted = op.fileRef?.(params) ?? null;
  if (wanted === null) return null;
  if (deps.files === undefined) throw new ToolError(filesUnavailableText(op.id));
  return deps.files.resolve(wanted.ref, wanted.limits, {
    orgId: ctx.orgId,
    conversationId: ctx.conversationId,
    rootConversationId,
    actorAccountId: ctx.actorAccountId,
    signal: signal ?? ctx.signal,
  });
}

/** The fields to enter differ from what the person confirmed. */
export class PersonFieldsChanged extends Error {}

export const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
};

/** The `askPerson` / `clearSecrets` of a validated input (both default to [] in the schema). */
const pathsOf = (params: unknown, key: "askPerson" | "clearSecrets"): string[] => {
  const v = (params as Record<string, unknown> | null)?.[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};

/**
 * The person fields one call asks for (spec §4.1): `op.personFields` planned against the input's
 * `values`, `askPerson` and `clearSecrets`. Null when the operation has none or the plan asks for
 * nothing. Throws {@link PersonFieldsRefused} with the plan's refusal, or with
 * `platform.secret_record_web_only` when `askPerson` / `clearSecrets` names a secret record the card
 * cannot ask for (ruling R1); an error reading the target propagates.
 */
export async function personFieldsOf(
  op: PlatformOperation,
  params: unknown,
  ctx: OperationContext,
): Promise<{ target: { zh: string; en: string }; fields: PersonFieldSpec[] } | null> {
  if (op.personFields === undefined) return null;
  const target = await op.personFields(params, ctx);
  const askPerson = pathsOf(params, "askPerson");
  const clearSecrets = pathsOf(params, "clearSecrets");
  const records = new Set(target.recordOnly ?? []);
  const record = [...askPerson, ...clearSecrets].find((p) => records.has(p));
  if (record !== undefined) {
    throw new PersonFieldsRefused(secretRecordText(op.id, record, target.target.en));
  }
  const values = (params as { values?: unknown } | null)?.values;
  const plan = planPersonFields(target, {
    ...(typeof values === "object" &&
      values !== null &&
      !Array.isArray(values) && { values: values as Record<string, unknown> }),
    askPerson,
    clearSecrets,
  });
  if (!plan.ok) throw new PersonFieldsRefused(plan.message);
  return plan.ask.length === 0 ? null : { target: target.target, fields: plan.ask };
}

/**
 * The class of one write: `confirmFor` when the operation has one (the target decides), else
 * `confirm`. A `confirmFor` that throws counts as `org`: never remembered.
 */
export async function classOf(
  op: PlatformOperation,
  params: unknown,
  ctx: OperationContext,
): Promise<ConfirmClass> {
  if (op.confirmFor === undefined) return op.confirm;
  try {
    return await op.confirmFor(params, ctx);
  } catch {
    return "org";
  }
}

/**
 * The operation's precheck, bounded by `ms`: the failure it found, or null (none, passed, timed
 * out, or threw: the write's own errors speak then; a throw is logged as a warning, a timeout at
 * debug). Its signal aborts at the timeout or when the run's signal aborts.
 */
export async function precheckOf(
  op: PlatformOperation,
  params: unknown,
  ctx: CallPolicyContext,
  role: ErrorRole,
  ms: number,
  log: PlatformToolDeps["log"],
): Promise<{ code: string; message: string; next?: OperationErrorNext } | null> {
  if (op.precheck === undefined) return null;
  const ac = new AbortController();
  // abort-any(short): roots are a per-call controller and the run's signal
  const signal = ctx.signal === undefined ? ac.signal : AbortSignal.any([ac.signal, ctx.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      log?.debug?.("platform precheck timed out; the card is shown", { operation: op.id, ms });
      resolve(null);
    }, ms);
  });
  try {
    const r = await Promise.race([
      op.precheck(params, { ...confirmCtx(ctx, role), signal }),
      timeout,
    ]);
    if (r === null || r.ok) return null;
    return { code: r.code, message: r.message, ...(r.next !== undefined && { next: r.next }) };
  } catch (err) {
    log?.warn("platform precheck failed; the card is shown", { operation: op.id, err });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The card summary of a write, rendered from the validated params and kernel reads. */
export async function summaryOf(
  op: PlatformOperation,
  params: unknown,
  ctx: OperationContext,
): Promise<{ zh: string; en: string }> {
  try {
    const s = await op.summary?.(params, ctx);
    if (s !== undefined) return s;
  } catch {
    // a summary that cannot render falls back to the operation id (the card shows every param)
  }
  return { zh: `平台操作 ${op.id}`, en: `Platform operation ${op.id}` };
}
