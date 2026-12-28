import { z } from "zod";
import { ToolViewSchema } from "../../../conversations/events.js";
import type { KernelLogger } from "../../../log.js";
import type { ActorFacts } from "../../../platform/actor.js";
import { type Availability, availability } from "../../../platform/availability.js";
import type {
  HandoffView,
  OperationContext,
  PlatformOperation,
} from "../../../platform/operation.js";
import type { BuiltinResult } from "../../registry.js";
import { LIST_MAX } from "./types.js";

export const json = (value: unknown, summary: { zh: string; en: string }): BuiltinResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  display: { summary },
});

/** Longest model-written text quoted in a display summary (summaries are at most 200). */
const SUMMARY_QUOTE_MAX = 80;
export const clip = (s: string): string =>
  s.length > SUMMARY_QUOTE_MAX ? `${s.slice(0, SUMMARY_QUOTE_MAX)}…` : s;

/** The first sentence of a description: the line `browse` and `search` show. */
export const firstSentence = (text: string): string => {
  const m = /^(.+?[.!?])(\s|$)/s.exec(text.trim());
  return (m?.[1] ?? text).trim();
};

export const kindOf = (op: PlatformOperation): "read" | "write" =>
  op.confirm === "read" ? "read" : "write";

export const availabilityFields = (a: Availability) =>
  a.ok ? { available: true } : { available: false, reason: a.reason };

type JsonObjectSchema = {
  properties?: Record<string, unknown>;
  required?: string[];
  anyOf?: JsonObjectSchema[];
  oneOf?: JsonObjectSchema[];
};

/** The most input keys a `params` line names before it ends in `…`. */
const PARAMS_MAX = 8;
const paramsCache = new WeakMap<PlatformOperation, string>();

/**
 * An operation's input keys as `browse` and `search` show them, so a call needs no guess:
 * `"itemId"`, `"agentId, updatedAt, avatar?, quickActions?"` (`?` = optional), `""` when it takes
 * none. A union input lists the keys of every branch; a key is required when every branch requires
 * it. Types, bounds and an example stay in `describe`.
 */
export function paramsLine(op: PlatformOperation): string {
  const cached = paramsCache.get(op);
  if (cached !== undefined) return cached;
  const schema = z.toJSONSchema(op.input, {
    io: "input",
    unrepresentable: "any",
  }) as JsonObjectSchema;
  const branches = schema.anyOf ?? schema.oneOf ?? [schema];
  const keys: string[] = [];
  for (const b of branches) {
    for (const k of Object.keys(b.properties ?? {})) if (!keys.includes(k)) keys.push(k);
  }
  const required = (k: string) => branches.every((b) => b.required?.includes(k) ?? false);
  const ordered = [...keys.filter(required), ...keys.filter((k) => !required(k))];
  const names = ordered.map((k) => (required(k) ? k : `${k}?`));
  const text =
    names.length > PARAMS_MAX ? `${names.slice(0, PARAMS_MAX).join(", ")}, …` : names.join(", ");
  paramsCache.set(op, text);
  return text;
}

/** One operation as `browse` and `search` list it. */
export const line = (op: PlatformOperation, facts: ActorFacts) => ({
  id: op.id,
  description: firstSentence(op.description),
  kind: kindOf(op),
  params: paramsLine(op),
  ...availabilityFields(availability(op, facts)),
});

const capped = <T>(items: readonly T[]) => ({
  items: items.slice(0, LIST_MAX),
  ...(items.length > LIST_MAX && {
    total: items.length,
    truncated: true,
    hint: "Narrow the query or pass params.cursor where the operation pages.",
  }),
});

/**
 * The operation's link card for this result (platform web parity spec §6), or null. A throw or an
 * invalid card leaves it out with a warning: the result stands either way.
 */
export function handoffOf(
  op: PlatformOperation,
  params: unknown,
  result: unknown,
  ctx: OperationContext,
  log: Pick<KernelLogger, "warn"> | undefined,
): HandoffView | null {
  if (op.handoff === undefined) return null;
  try {
    const view = op.handoff(params, result, ctx);
    if (view === null) return null;
    const parsed = ToolViewSchema.safeParse(view);
    if (parsed.success && parsed.data.kind === "handoff") return parsed.data;
    log?.warn("platform operation returned an invalid handoff card; left out", {
      operation: op.id,
    });
  } catch (e) {
    log?.warn("platform operation handoff failed; card left out", {
      operation: op.id,
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return null;
}

/**
 * A link card's path is in the result text for the model too (`reviewUrl`, spec §6), unless the
 * operation already returned one.
 */
export function withReviewUrl(out: unknown, view: HandoffView | null): unknown {
  if (view === null || view.target.type !== "link") return out;
  if (typeof out !== "object" || out === null || Array.isArray(out)) return out;
  if ("reviewUrl" in out) return out;
  return { ...out, reviewUrl: view.target.url };
}

/** A key that carries a person's avatar: `avatarUrl`, `ownerAvatarUrl`, `createdByAvatarUrl`, … */
const AVATAR_KEY = /^(avatarUrl|[a-z][A-Za-z]*AvatarUrl)$/;
/** The prefix of every person avatar URL (`accountAvatarUrl`). */
const PERSON_AVATAR_PREFIX = "/api/v1/accounts/";

/**
 * An operation's result without people's avatars (account profile spec §3, §5.4: a person's
 * avatar is never model-visible). Drops every avatar key whose value is a person avatar URL or
 * null (a person shape without an image); an agent's own avatar URL stays. Names stay.
 */
export function withoutPersonAvatars(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPersonAvatars);
  if (typeof value !== "object" || value === null) return value;
  // a value that serializes itself (a Date) is not a record of fields
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (
      AVATAR_KEY.test(k) &&
      (v === null || (typeof v === "string" && v.startsWith(PERSON_AVATAR_PREFIX)))
    ) {
      continue;
    }
    out[k] = withoutPersonAvatars(v);
  }
  return out;
}

/** An operation's result as a JSON object: a bare list is capped, nothing becomes `{ ok: true }`. */
export function asResult(value: unknown): unknown {
  if (Array.isArray(value)) return capped(value);
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "object") return { result: value };
  return value;
}

/** Whether a value holds a `{"$output": …}` reference anywhere (the pipeline's form). */
export function hasOutputRef(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasOutputRef);
  if (typeof v !== "object" || v === null) return false;
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === "$output") return true;
  return Object.values(v).some(hasOutputRef);
}

/** Zod issues as one line: `path: message; …` (at most five). */
export function issuesText(error: z.ZodError): string {
  const parts = error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length === 0 ? "params" : i.path.join(".")}: ${i.message}`);
  if (error.issues.length > 5) parts.push(`and ${error.issues.length - 5} more`);
  return parts.join("; ");
}
