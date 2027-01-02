import { ToolError } from "@capybara-hq/plugin-sdk";
import type { ToolView } from "../../../conversations/events.js";
import { withOrgScope } from "../../../infra/database/org-scope.js";
import { availability } from "../../../platform/availability.js";
import { type ErrorRole, errorRoleOf, nextStepFor, toToolError } from "../../../platform/errors.js";
import { FILE_CHANGED_TEXT } from "../../../platform/file-ref.js";
import type { OperationContext, PlatformOperation } from "../../../platform/operation.js";
import { PersonFieldsRefused } from "../../../platform/person-fields.js";
import { SealedInputsExpiredError } from "../../../platform/sealed-inputs.js";
import type { BuiltinCallContext, BuiltinResult } from "../../registry.js";
import { asResult, handoffOf, withoutPersonAvatars, withReviewUrl } from "./format.js";
import {
  fileOf,
  operationOf,
  PersonFieldsChanged,
  paramsOf,
  personFieldsOf,
  sameSet,
  unavailableOpText,
} from "./operation-helpers.js";
import { factsCtx, inOperationScope, type PlatformInput, type PlatformToolDeps } from "./types.js";

/** Model-visible: the person's values expired before the approved call ran (spec §4.3). */
export const PERSON_INPUTS_EXPIRED_TEXT =
  "The values the person entered expired before they were applied; call the operation again.";
/** Model-visible: an approved call with person fields that has no approval to read them by. */
const personInputsMissingText = (id: string) =>
  `Operation ${id} needs values the person enters in a secure input request, and this call ran without one; call the operation again.`;
/**
 * Model-visible: the person-field plan refused an approved call when it resumed (the target's
 * secret fields changed while the card waited); `message` is the plan's English refusal.
 */
const personRefusedText = (id: string, message: string) =>
  `Operation ${id} cannot run as approved: ${message} Correct the params, then call the operation again.`;
/**
 * Model-visible: the fields to enter differ between the card the person confirmed, the values they
 * sealed and the call as it runs now.
 */
const PERSON_FIELDS_CHANGED_TEXT =
  "The target changed after the person confirmed (the fields to enter differ); call the operation again.";
/** Model-visible result line: the approved call's operation never applied the person's values. */
const unusedValuesText = (id: string) => `The values the person entered were not used by ${id}.`;
/** The result line naming the submitted secure input request (never a value). */
const submittedLine = (id: string) => `Secure input ${id}: submitted.`;
/** The result line of one field the person entered (never its value). */
const enteredLine = (path: string) => `\`${path}\`: entered by the person`;

interface PersonInputState {
  entered: readonly string[];
  applied: boolean;
}

async function resolveBoundFileSha256(
  deps: PlatformToolDeps,
  ctx: BuiltinCallContext,
): Promise<string | null> {
  if (ctx.approvalId === undefined) return ctx.decision?.fileSha256 ?? null;
  if (ctx.runId === undefined || deps.approvalFileSha256 === undefined) return null;
  return deps.approvalFileSha256(ctx.approvalId, {
    orgId: ctx.orgId,
    runId: ctx.runId,
    callId: ctx.callId,
  });
}

async function attachVerifiedFile(
  op: PlatformOperation,
  params: unknown,
  deps: PlatformToolDeps,
  octx: OperationContext,
  ctx: BuiltinCallContext,
): Promise<void> {
  // the file is read again, and must be the bytes the person confirmed (Review Focus 5)
  const file = await fileOf(op, params, deps, octx, ctx.rootConversationId, ctx.signal);
  if (file === null) return;
  // fails closed: bytes run only under this call's approval whose card showed them or,
  // with no approval, the automatic decision that was bound to them (R7); a grant, an
  // approval whose card showed no file or another one does not cover these bytes
  const bound = await resolveBoundFileSha256(deps, ctx);
  if (bound === null || bound !== file.sha256) throw new ToolError(FILE_CHANGED_TEXT);
  octx.file = file;
}

async function resolveShownSecureInputPaths(
  deps: PlatformToolDeps,
  ctx: BuiltinCallContext,
): Promise<string[] | null> {
  const secureInputId = ctx.secureInputId;
  if (
    secureInputId === undefined ||
    deps.secureInputPaths === undefined ||
    ctx.runId === undefined
  ) {
    return null;
  }
  return deps.secureInputPaths(secureInputId, {
    orgId: ctx.orgId,
    runId: ctx.runId,
    callId: ctx.callId,
  });
}

async function attachPersonInputs(
  op: PlatformOperation,
  params: unknown,
  deps: PlatformToolDeps,
  octx: OperationContext,
  ctx: BuiltinCallContext,
  state: PersonInputState,
): Promise<void> {
  const person = await inOperationScope(op, ctx.orgId, () => personFieldsOf(op, params, octx));
  // what the secure input asked (its stored specs) binds what runs: the run-time plan must
  // ask exactly those fields, and the sealed values must carry exactly them
  const shown = await resolveShownSecureInputPaths(deps, ctx);
  if (person === null && shown !== null) throw new PersonFieldsChanged();
  if (person === null) return;

  const secureInputId = ctx.secureInputId;
  const sealed = deps.sealed;
  if (secureInputId === undefined || sealed === undefined) {
    throw new ToolError(personInputsMissingText(op.id));
  }
  // a request that is not this call's submitted one, or asked before the target changed
  if (shown === null) throw new PersonFieldsChanged();
  const asked = person.fields.map((p) => p.path);
  if (!sameSet(asked, shown)) throw new PersonFieldsChanged();
  octx.personInputs = {
    paths: shown,
    apply: (fn) => {
      if (state.applied) throw new Error("personInputs.apply called twice");
      state.applied = true;
      // the person who typed the values is the run's trigger account, the secure input's
      // `requested_for` (a role escalation is refused before any card, R5)
      return withOrgScope(ctx.orgId, () =>
        sealed.consume(secureInputId, ctx.accountId, async (values) => {
          // Throw before applying so the transaction keeps the submitted values.
          if (!sameSet(Object.keys(values), shown) || !sameSet(asked, shown)) {
            throw new PersonFieldsChanged();
          }
          const out = await inOperationScope(op, ctx.orgId, () => fn(values));
          state.entered = Object.keys(values).sort();
          return out;
        }),
      );
    },
  };
}

function formatCallResult(
  op: PlatformOperation,
  params: unknown,
  result: unknown,
  octx: OperationContext,
  ctx: BuiltinCallContext,
  deps: PlatformToolDeps,
  state: PersonInputState,
): BuiltinResult {
  const summary = { zh: `调用平台操作 ${op.id}`, en: `Called ${op.id}` };
  const lines =
    octx.personInputs !== undefined && ctx.secureInputId !== undefined
      ? [submittedLine(ctx.secureInputId), ...state.entered.map(enteredLine)]
      : state.entered.map(enteredLine);
  if (octx.personInputs !== undefined && !state.applied) {
    // an operation bug: the person typed values the write never used (they expire unread)
    deps.log?.warn("platform operation did not use the person's values", { operation: op.id });
    lines.push(unusedValuesText(op.id));
  }
  const handoff = handoffOf(op, params, result, octx, deps.log);
  const out = withReviewUrl(asResult(withoutPersonAvatars(result)), handoff);
  // a result shown once to the run's person: the web reads it by this call (R6)
  const view: ToolView | null =
    op.revealsOnce !== undefined ? { kind: "reveal", reveal: op.revealsOnce } : handoff;
  return {
    content: [
      { type: "text", text: JSON.stringify(out) },
      ...(lines.length === 0 ? [] : [{ type: "text" as const, text: lines.join("\n") }]),
    ],
    display: { summary },
    ...(view !== null && { view }),
  };
}

export async function executeCall(
  deps: PlatformToolDeps,
  input: PlatformInput,
  ctx: BuiltinCallContext,
): Promise<BuiltinResult> {
  const op = operationOf(deps, "call", input.operation);
  const params = paramsOf(op, input.params);
  // fresh facts right before running: the role may be gone since the confirmation (Review Focus 3)
  const f = await deps.actor.facts(factsCtx(ctx));
  const verdict = availability(op, f);
  if (!verdict.ok) throw new ToolError(unavailableOpText(op.id, verdict.reason));
  const role: ErrorRole = errorRoleOf(f);
  const octx: OperationContext = {
    ...(f.deviceDenied && { deviceDenied: true }),
    orgId: ctx.orgId,
    actorAccountId: ctx.accountId,
    agentId: ctx.agentId,
    conversationId: ctx.conversationId,
    runId: ctx.runId ?? null,
    callId: ctx.callId,
    signal: ctx.signal,
    errorRole: role,
    ...(op.personOnly && ctx.personallyConfirmed && { personallyConfirmed: true as const }),
  };
  const state: PersonInputState = { entered: [], applied: false };
  let result: unknown;
  try {
    await attachVerifiedFile(op, params, deps, octx, ctx);
    await attachPersonInputs(op, params, deps, octx, ctx, state);
    result = await inOperationScope(op, ctx.orgId, () => op.run(params, octx));
  } catch (e) {
    if (e instanceof SealedInputsExpiredError) throw new ToolError(PERSON_INPUTS_EXPIRED_TEXT);
    if (e instanceof PersonFieldsChanged) throw new ToolError(PERSON_FIELDS_CHANGED_TEXT);
    if (e instanceof PersonFieldsRefused) throw new ToolError(personRefusedText(op.id, e.message));
    // a service refusal after the approval (a race the precheck could not see) still names the
    // next step for this actor (Review Focus 2)
    throw toToolError(e, (code) => nextStepFor(op.errors, code, role));
  }
  return formatCallResult(op, params, result, octx, ctx, deps, state);
}
