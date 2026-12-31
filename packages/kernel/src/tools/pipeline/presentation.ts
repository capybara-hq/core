import {
  CARD_BADGE_MAX,
  CARD_TEXT_MAX,
  type ToolDisplay,
  validateToolDisplay,
} from "@capybara-hq/plugin-sdk";
import type { AppendEvent } from "../../conversations/event-log.js";
import { type ToolView, ToolViewSchema } from "../../conversations/events.js";
import type { AuditEntry } from "../../runtime/hook-calls.js";
import { type SubagentParent, subagentWaitingIdemKey } from "../../runtime/loop.js";
import { rootSurfaceOf } from "../../runtime/subagents/child.js";
import type { NetworkAskDetail } from "../approvals.service.js";
import {
  DEVICE_CODE_PATTERN,
  deviceCodeIdemKey,
  GITHUB_DEVICE_LOGIN_URL,
} from "../builtins/sandbox/device-code.js";
import { isAlwaysLoaded } from "../builtins/tool-search.js";
import { type DenialHint, NETWORK_ASK_KEPT_MAX_BYTES, type ReportedHost } from "../network-asks.js";
import { spillIfLarge } from "../outputs.js";
import type { ResolvedTool, ToolResultMedia } from "../registry.js";
import type { StoreResultImage } from "../result-images.js";
import { idem } from "./helpers.js";
import type {
  CallAudit,
  PipelineDeps,
  PipelineRuntime,
  ToolCard,
  ToolResultWriteInput,
  ToolStepContext,
} from "./types.js";

/**
 * Builtin result `loadedTools` (see `BuiltinResult`): keep only keys available in this step and
 * not always-loaded builtins, deduplicated in order.
 */
export function loadedFrom(result: unknown, tools: readonly ResolvedTool[]): string[] {
  const raw = (result as { loadedTools?: unknown } | null)?.loadedTools;
  if (!Array.isArray(raw)) return [];
  const known = new Set(tools.filter((t) => !isAlwaysLoaded(t.key)).map((t) => t.key));
  return [...new Set(raw.filter((k): k is string => typeof k === "string" && known.has(k)))];
}

/** A builtin result's `media` (see `BuiltinResult`): a non-empty array, else nothing. */
export function mediaFrom(result: unknown): ToolResultMedia[] | undefined {
  const raw = (result as { media?: unknown } | null)?.media;
  return Array.isArray(raw) && raw.length > 0 ? (raw as ToolResultMedia[]) : undefined;
}

/** Appends text notes to a `{ content: [] }` tool result; leaves other shapes unchanged. */
export function withNotes(result: unknown, notes: readonly string[]): unknown {
  if (notes.length === 0) return result;
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return result;
  return {
    ...(result as object),
    content: [...content, ...notes.map((text) => ({ type: "text", text }))],
  };
}

/** A network ask's kept display fields, written with its result when the ask settles. */
export const keptExtras = (kept: NetworkAskDetail["result"] | undefined) => ({
  ...(kept?.outputId !== undefined && { outputId: kept.outputId }),
  ...(kept?.contentTypes !== undefined && { contentTypes: kept.contentTypes }),
  ...(kept?.display !== undefined && { display: kept.display }),
  ...(kept?.view !== undefined && { view: withoutPreview(kept.view) }),
  ...(kept?.media !== undefined && { media: kept.media }),
});

/** A builtin result's kernel-internal network report (see `BuiltinResult.networkReport`). */
export function networkReportOf(
  result: unknown,
): { deviceId: string; blocked: ReportedHost[]; privateAccess: string[] } | undefined {
  const r = (result as { networkReport?: unknown } | null)?.networkReport as
    | { deviceId?: unknown; blocked?: unknown; privateAccess?: unknown }
    | undefined;
  if (r === undefined || typeof r.deviceId !== "string" || !Array.isArray(r.blocked)) {
    return undefined;
  }
  const blocked = r.blocked.filter(
    (b): b is ReportedHost =>
      typeof b === "object" &&
      b !== null &&
      typeof (b as ReportedHost).host === "string" &&
      typeof (b as ReportedHost).port === "number" &&
      ["device", "org", "address", "unknown", "private"].includes((b as ReportedHost).layer),
  );
  const privateAccess = Array.isArray(r.privateAccess)
    ? r.privateAccess.filter((h): h is string => typeof h === "string")
    : [];
  return blocked.length === 0 && privateAccess.length === 0
    ? undefined
    : { deviceId: r.deviceId, blocked, privateAccess };
}

/** A builtin result's kernel-internal sandbox denial line (`BuiltinResult.networkReport.denialHint`). */
export function denialHintOf(result: unknown): DenialHint | undefined {
  const h = (result as { networkReport?: { denialHint?: unknown } } | null)?.networkReport
    ?.denialHint as { full?: unknown; afterAddressFact?: unknown } | undefined;
  if (h === undefined || typeof h.full !== "string" || typeof h.afterAddressFact !== "string") {
    return undefined;
  }
  return { full: h.full, afterAddressFact: h.afterAddressFact };
}

/**
 * A kernel-internal device code (see `BuiltinResult.loginCode` and `KeptToolResult.loginCode`):
 * the shape is checked again here so a malformed value never reaches the log (the event schema
 * would throw).
 */
export function validLoginCode(v: unknown): { url: string; code: string } | undefined {
  const r = v as { url?: unknown; code?: unknown } | null | undefined;
  if (
    r == null ||
    typeof r.url !== "string" ||
    typeof r.code !== "string" ||
    r.url !== GITHUB_DEVICE_LOGIN_URL ||
    !DEVICE_CODE_PATTERN.test(r.code)
  ) {
    return undefined;
  }
  return { url: r.url, code: r.code };
}

/** A builtin result's kernel-internal device code (`{ loginCode: { url, code } }`). */
export function loginCodeOf(result: unknown): { url: string; code: string } | undefined {
  return validLoginCode((result as { loginCode?: unknown } | null)?.loginCode);
}

/**
 * The display-only `device_code` event of the call whose output carried the code (auto mode spec
 * §6, P-D13). The key is per (run, call), so a retry of that call appends it once; a different
 * call with the same code is deduplicated by value (`EventLog.deviceCodeShown`).
 */
export function deviceCodeEvent(
  runId: string,
  step: number,
  callId: string,
  code: { url: string; code: string },
): AppendEvent {
  return {
    type: "device_code",
    runId,
    idemKey: deviceCodeIdemKey(runId, callId),
    payload: { step, callId, ...code },
  };
}

/**
 * Tool result display summary (`ToolResult.display`): returns `{ summary: { zh, en } }` when
 * valid, undefined when absent, or logs a warning and drops it when invalid (the result is still
 * written). Display summaries go into the event log for UI rendering only, never into model input.
 */
export function displayOf(
  deps: Pick<PipelineDeps, "log">,
  result: unknown,
  toolKey: string,
): ToolDisplay | undefined {
  const d = (result as { display?: unknown } | null)?.display;
  if (d === undefined) return undefined;
  const problems = validateToolDisplay(d);
  if (problems.length > 0) {
    deps.log.warn("tool returned an invalid display summary; dropped", { toolKey, problems });
    return undefined;
  }
  const { zh, en } = (d as ToolDisplay).summary;
  return { summary: { zh, en } };
}

function validatePinnedCardField(
  log: PipelineDeps["log"],
  value: unknown,
  placement: "pinned" | "process" | undefined,
  maxLen: number,
  toolKey: string,
  fieldLabel: "text" | "badge",
): string | undefined {
  if (value === undefined) return undefined;
  if (placement !== "pinned") {
    const noun = fieldLabel === "text" ? "inline card text" : "an inline card badge";
    log.warn(`tool returned ${noun} without a pinned placement; ${fieldLabel} dropped`, {
      toolKey,
    });
    return undefined;
  }
  if (typeof value !== "string" || value === "" || value.length > maxLen) {
    const noun = fieldLabel === "text" ? "inline card text" : "an inline card badge";
    log.warn(`tool returned ${noun} that is empty or too long; ${fieldLabel} dropped`, {
      toolKey,
    });
    return undefined;
  }
  return value;
}

/**
 * A plugin tool's inline card (`ToolResult.card` -> `tool_result.card`, display only): `view` must
 * be an `inline` ui contribution of the same extension and `key` at most 200 characters; anything
 * else is dropped with a warning and the result is written as usual. `placement` is kept when
 * `pinned` or `process` (an unknown value means `output`); `text` only with `pinned`, 1 to
 * {@link CARD_TEXT_MAX} characters; `badge` only with `pinned`, 1 to {@link CARD_BADGE_MAX}.
 */
export function cardOf(
  deps: Pick<PipelineDeps, "inlineViews" | "log">,
  result: unknown,
  plugin: string,
  toolKey: string,
): ToolCard | undefined {
  const c = (result as { card?: unknown } | null)?.card;
  if (c === undefined) return undefined;
  const x = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
  const views = deps.inlineViews(plugin);
  const keyOk =
    x.key === undefined || (typeof x.key === "string" && x.key !== "" && x.key.length <= 200);
  if (typeof x.view !== "string" || !views?.has(x.view) || !keyOk) {
    deps.log.warn(
      "tool returned an inline card that is not an inline view of its extension; dropped",
      { toolKey, view: typeof x.view === "string" ? x.view.slice(0, 100) : undefined },
    );
    return undefined;
  }
  // placement: an unknown value falls back to `output` (recorded as absent).
  let placement: "pinned" | "process" | undefined;
  if (x.placement === "pinned" || x.placement === "process") placement = x.placement;
  else if (x.placement !== undefined && x.placement !== "output") {
    deps.log.warn("tool returned an inline card with an unknown placement; using output", {
      toolKey,
      placement: typeof x.placement === "string" ? x.placement.slice(0, 50) : undefined,
    });
  }
  const text = validatePinnedCardField(deps.log, x.text, placement, CARD_TEXT_MAX, toolKey, "text");
  const badge = validatePinnedCardField(
    deps.log,
    x.badge,
    placement,
    CARD_BADGE_MAX,
    toolKey,
    "badge",
  );
  return {
    plugin,
    view: x.view,
    ...(x.key !== undefined && { key: x.key as string }),
    ...(placement !== undefined && { placement }),
    ...(text !== undefined && { text }),
    ...(badge !== undefined && { badge }),
  };
}

/**
 * A plugin tool's `InputRequired.open` (display only): `contribution` must be a
 * `conversation.panel` of the same extension and `item` at most 200 characters; anything else is
 * dropped with a warning and the form is asked as usual. The plugin is the tool's, never the
 * extension's word.
 */
export function openOf(
  deps: Pick<PipelineDeps, "panels" | "log">,
  open: unknown,
  plugin: string,
  toolKey: string,
): { plugin: string; contribution: string; item?: string } | undefined {
  const x = (typeof open === "object" && open !== null ? open : {}) as Record<string, unknown>;
  const itemOk =
    x.item === undefined || (typeof x.item === "string" && x.item !== "" && x.item.length <= 200);
  if (typeof x.contribution !== "string" || !deps.panels(plugin).has(x.contribution) || !itemOk) {
    deps.log.warn(
      "tool asked for input with an open target that is not a panel of its extension; dropped",
      {
        toolKey,
        contribution: typeof x.contribution === "string" ? x.contribution.slice(0, 100) : undefined,
      },
    );
    return undefined;
  }
  return {
    plugin,
    contribution: x.contribution,
    ...(x.item !== undefined && { item: x.item as string }),
  };
}

/** An approval can replace, clip or annotate the result when it settles. */
export function withoutPreview(view: ToolView): ToolView {
  if (view.kind !== "command" || !view.preview) return view;
  const { preview: _preview, ...base } = view;
  return base;
}

/** Check after all pipeline notes and spills. EventLog replaces NUL on serialization. */
export function viewForContent(
  view: ToolView,
  assembled: string,
  content: string,
  outputId: string | undefined,
): ToolView {
  if (view.kind !== "command" || !view.preview) return view;
  return outputId === undefined && assembled === content && !content.includes("\0")
    ? view
    : withoutPreview(view);
}

/**
 * A builtin's structured view (`tool_result.view`, display only): checked against
 * {@link ToolViewSchema}; an invalid one is dropped with a warning and the result is written as usual.
 */
export function viewOf(
  deps: Pick<PipelineDeps, "log">,
  result: unknown,
  toolKey: string,
  rendered: string,
): ToolView | undefined {
  const v = (result as { view?: unknown } | null)?.view;
  if (v === undefined) return undefined;
  const parsed = ToolViewSchema.safeParse(v);
  if (!parsed.success) {
    deps.log.warn("builtin tool returned an invalid view; dropped", { toolKey });
    return undefined;
  }
  const view = parsed.data;
  if (view.kind !== "command" || !view.preview) return view;
  // Only foreground Bash returns the single text block the offsets describe.
  const blocks = (result as { content?: unknown }).content;
  if (
    toolKey !== "Bash" ||
    !Array.isArray(blocks) ||
    blocks.length !== 1 ||
    blocks[0]?.type !== "text" ||
    blocks[0].text !== rendered
  ) {
    return withoutPreview(view);
  }
  return view;
}

/**
 * How a call's result images are stored: a `read` copy bound to the calling conversation (a
 * sub-agent's own, never its root), owned by the run's trigger account; absent without the
 * attachments service.
 */
export function storeResultImage(
  runtime: Pick<PipelineRuntime, "resultImages">,
  ctx: ToolStepContext,
): StoreResultImage | undefined {
  const attachments = runtime.resultImages;
  if (attachments === undefined) return undefined;
  return (file) =>
    attachments.storeRead(ctx.orgId, ctx.conversationId, ctx.accountId || null, file);
}

/**
 * A kept result's content within what an ask keeps: output under the spill threshold but over
 * {@link NETWORK_ASK_KEPT_MAX_BYTES} is archived after all.
 */
export async function keptContent(
  runtime: Pick<PipelineRuntime, "deps" | "config">,
  ctx: ToolStepContext,
  callId: string,
  result: { text: string; content: string; outputId?: string },
): Promise<{ content: string; outputId: string | undefined }> {
  const { content, outputId } = result;
  if (Buffer.byteLength(content, "utf8") <= NETWORK_ASK_KEPT_MAX_BYTES || outputId !== undefined) {
    return { content, outputId };
  }
  const spilled = await spillIfLarge(
    result.text,
    { spillChars: 0, previewChars: runtime.config.get().tools.outputPreviewChars },
    (c) =>
      runtime.deps.outputs.save({
        orgId: ctx.orgId,
        conversationId: ctx.conversationId,
        callId,
        content: c,
      }),
  );
  return { content: spilled.content, outputId: spilled.outputId };
}

/** Appends a sub-agent's connect card to its root conversation ({@link rootSurfaceOf}). */
export async function surfaceConnectInRoot(
  deps: Pick<PipelineDeps, "db" | "eventLog">,
  ctx: ToolStepContext,
  parent: SubagentParent,
  callId: string,
  toolKey: string,
): Promise<void> {
  const target = await rootSurfaceOf(deps.db, ctx.conversationId, ctx.runId, parent);
  if (!target) return;
  await deps.eventLog.append(target.conversationId, [
    {
      type: "subagent_waiting",
      runId: target.runId,
      idemKey: subagentWaitingIdemKey(ctx.runId, `connect-${callId}`),
      payload: {
        subagentId: ctx.conversationId,
        childRunId: ctx.runId,
        path: target.path,
        kind: "connect",
        toolKey,
      },
    },
  ]);
}

/**
 * Pipeline stage 6: writes `tool_result` (alongside any pre-events such as `connection_required`).
 * When `callAudit` is provided (meaning the tool actually executed; `durationMs: null` means
 * unknown duration such as a recovered interrupted call), writes the `tool.called` audit row in
 * the same transaction via `runtime.writeResultIn`.
 */
export async function writeToolResult(
  runtime: Pick<PipelineRuntime, "deps" | "writeResultIn">,
  ctx: ToolStepContext,
  callId: string,
  toolKey: string,
  r: ToolResultWriteInput,
  pre: AppendEvent[] = [],
  callAudit?: CallAudit,
  /** Extra audit entries written in the same transaction (e.g. `hook.denied`). */
  audits: AuditEntry[] = [],
): Promise<void> {
  const events: AppendEvent[] = [
    ...pre,
    {
      type: "tool_result",
      runId: ctx.runId,
      idemKey: idem.result(ctx.runId, callId),
      payload: { step: ctx.step, callId, toolKey, ...r },
    },
  ];
  if (callAudit === undefined && audits.length === 0) {
    await runtime.deps.eventLog.append(ctx.conversationId, events);
    return;
  }
  const written = await runtime.writeResultIn(ctx, callId, toolKey, r, events, callAudit, audits);
  await runtime.deps.eventLog.notify(ctx.conversationId, Math.max(...written.map((e) => e.seq)));
}
