import { randomUUID } from "node:crypto";
import {
  defineExtension,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  ModelError,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/**
 * Test model provider `model-script` (models `script-1` and `script-2`, phase C Task 8): answers
 * from a rule list, so a test can script multi-step controllers and parallel tool calls
 * (`model-fake` answers one tool call per response). Not an official plugin.
 *
 * Rules come from the deployment config `{ rules: Rule[] }`; rules a test sets at run time with
 * {@link scriptRules} (same process) are tried first. The first rule whose every `when` condition
 * holds answers; without a match the reply is the text `done`.
 *
 * Conditions: `systemIncludes` (any system block), `lastUserIncludes` (the last user message with
 * text), `lastToolResultIncludes` (any tool result of the last message before trailing system
 * messages), `systemMessageIncludes`
 * (any `role: "system"` message, e.g. a sub-agent delivery), `assistantTurns` (the number of
 * assistant messages in the request).
 *
 * Replies: `text` and / or `toolCalls` (stop reason `tool_use` when there are calls). In tool call
 * inputs, the string `{{lastAgentId}}` becomes the `agentId` of the last `Agent` result in the
 * request, and `{{agentId:N}}` the `agentId` of the N-th `Agent` result (1-based, request order).
 * `barrier` makes the request wait until `count` requests reached the barrier `name` or a test
 * opened it ({@link openBarrier}) (in this process; `barrier timeout` after `timeoutMs`), which
 * proves that requests run concurrently or holds one until the test lets it go.
 * `usage` overrides fields of the reported usage (default 10 input and 5 output tokens).
 * `fail` makes the request fail with a `ModelError` of that kind (after the barrier, if any).
 */
const When = z.object({
  systemIncludes: z.string().optional(),
  lastUserIncludes: z.string().optional(),
  lastToolResultIncludes: z.string().optional(),
  systemMessageIncludes: z.string().optional(),
  assistantTurns: z.number().int().nonnegative().optional(),
});

const Reply = z.object({
  text: z.string().optional(),
  fail: z.enum(["invalid_request", "auth"]).optional(),
  toolCalls: z.array(z.object({ name: z.string(), input: z.unknown() })).optional(),
  barrier: z
    .object({
      name: z.string(),
      count: z.number().int().positive(),
      timeoutMs: z.number().int().positive().default(10_000),
    })
    .optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      cacheReadTokens: z.number().int().nonnegative().optional(),
      cacheWriteTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

export const ScriptRule = z.object({ when: When.default({}), reply: Reply });
export type ScriptRule = z.input<typeof ScriptRule>;

const ConfigSchema = z.object({ rules: z.array(ScriptRule).default([]) });

interface ScriptState {
  rules: z.infer<typeof ScriptRule>[];
  barriers: Map<string, { arrived: number; open?: boolean; waiters: (() => void)[] }>;
}

const state = (): ScriptState => {
  const g = globalThis as { __modelScript?: ScriptState };
  g.__modelScript ??= { rules: [], barriers: new Map() };
  return g.__modelScript;
};

/** Counts provider calls even after the test releases the barrier. */
export function barrierArrivals(name: string): number {
  return state().barriers.get(name)?.arrived ?? 0;
}

/** Opens the barrier `name`: its waiting requests go on, later arrivals pass at once. */
export function openBarrier(name: string): void {
  const s = state();
  const entry = s.barriers.get(name) ?? { arrived: 0, waiters: [] };
  s.barriers.set(name, entry);
  entry.open = true;
  for (const w of entry.waiters.splice(0)) w();
}

/** Sets the run-time rules (tried before the config's); `[]` clears them and the barriers. */
export function scriptRules(rules: ScriptRule[]): void {
  const s = state();
  s.rules = rules.map((r) => ScriptRule.parse(r));
  s.barriers.clear();
}

const textOf = (blocks: ModelRequest["messages"][number]["content"]): string =>
  typeof blocks === "string"
    ? blocks
    : blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");

function lastUserText(req: ModelRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i];
    if (m?.role !== "user" || typeof m.content === "string") continue;
    const text = textOf(m.content);
    if (text !== "") return text;
  }
  return "";
}

function lastToolResults(req: ModelRequest): string {
  // system messages absorbed after the results (deliveries, interjection notes) are skipped
  let i = req.messages.length - 1;
  while (i >= 0 && req.messages[i]?.role === "system") i--;
  const m = req.messages[i];
  if (m?.role !== "user" || typeof m.content === "string") return "";
  return m.content.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])).join("\n");
}

/** The `agentId`s of the `agent` results in the request, in order. */
function agentIds(req: ModelRequest): string[] {
  const ids: string[] = [];
  for (const m of req.messages) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type !== "tool_result") continue;
      // a fork report's status line (`[agentId: <id> · …`) or an `Agent` result (`agentId: <id> (…`)
      const id = /agentId: ([^ ]+) [·(]/.exec(b.content)?.[1];
      if (id !== undefined) ids.push(id);
    }
  }
  return ids;
}

function matches(when: z.infer<typeof When>, req: ModelRequest): boolean {
  if (
    when.systemIncludes !== undefined &&
    !req.system.some((s) => s.text.includes(when.systemIncludes as string))
  ) {
    return false;
  }
  if (when.lastUserIncludes !== undefined && !lastUserText(req).includes(when.lastUserIncludes)) {
    return false;
  }
  if (
    when.lastToolResultIncludes !== undefined &&
    !lastToolResults(req).includes(when.lastToolResultIncludes)
  ) {
    return false;
  }
  if (
    when.systemMessageIncludes !== undefined &&
    !req.messages.some(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes(when.systemMessageIncludes as string),
    )
  ) {
    return false;
  }
  if (
    when.assistantTurns !== undefined &&
    req.messages.filter((m) => m.role === "assistant").length !== when.assistantTurns
  ) {
    return false;
  }
  return true;
}

const substitute = (v: unknown, ids: string[]): unknown =>
  typeof v === "string"
    ? v
        .replaceAll("{{lastAgentId}}", ids.at(-1) ?? "")
        .replace(/\{\{agentId:(\d+)\}\}/g, (_m, n: string) => ids[Number(n) - 1] ?? "")
    : Array.isArray(v)
      ? v.map((x) => substitute(x, ids))
      : typeof v === "object" && v !== null
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, ids)]))
        : v;

/** Waits at the barrier; false on timeout or abort. */
function barrier(
  b: { name: string; count: number; timeoutMs: number },
  signal: AbortSignal,
): Promise<boolean> {
  const s = state();
  const entry = s.barriers.get(b.name) ?? { arrived: 0, waiters: [] };
  s.barriers.set(b.name, entry);
  entry.arrived += 1;
  if (entry.open === true || entry.arrived >= b.count) {
    for (const w of entry.waiters.splice(0)) w();
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), b.timeoutMs);
    const release = () => {
      clearTimeout(timer);
      resolve(true);
    };
    entry.waiters.push(release);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve(false);
      },
      { once: true },
    );
  });
}

const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };

export default defineExtension(
  withFixturePurposes({
    name: "model-script",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [MODEL_PROVIDER_EXTENSION_POINT_V2],
    config: { deployment: ConfigSchema },
    setup(ctx) {
      const provider: ModelProvider = {
        async listModels() {
          // script-2 answers like script-1: a conversation can switch to it (UI refresh B)
          return ["script-1", "script-2"].map((id) => ({
            id,
            displayName: id,
            contextWindow: 64_000,
            maxOutputTokens: 4096,
            capabilities: {
              tools: true,
              vision: false,
              reasoning: false,
              midConversationSystem: true,
            },
            parameters: [],
          }));
        },
        async *stream(req, { signal }): AsyncGenerator<ModelStreamEvent> {
          if (signal.aborted) throw new ModelError("aborted", "Request aborted");
          const configured = (ctx.config as z.infer<typeof ConfigSchema>).rules ?? [];
          const rule = [...state().rules, ...configured.map((r) => ScriptRule.parse(r))].find((r) =>
            matches(r.when, req),
          );
          const reply = rule?.reply ?? { text: "done" };
          let text = reply.text;
          if (reply.barrier && !(await barrier(reply.barrier, signal))) {
            if (signal.aborted) throw new ModelError("aborted", "Request aborted");
            text = "barrier timeout";
          }
          if (reply.fail !== undefined) throw new ModelError(reply.fail, `Scripted ${reply.fail}`);
          const ids = agentIds(req);
          const calls = (reply.toolCalls ?? []).map((c) => ({
            type: "tool_call" as const,
            id: randomUUID(),
            name: c.name,
            input: substitute(c.input ?? {}, ids),
          }));
          const content = [
            ...(text !== undefined && text !== "" ? [{ type: "text" as const, text }] : []),
            ...calls,
          ];
          if (text) yield { type: "text_delta", text };
          yield {
            type: "message_complete",
            content,
            stopReason: calls.length > 0 ? "tool_use" : "end_turn",
            usage: {
              inputTokens: reply.usage?.inputTokens ?? usage.inputTokens,
              outputTokens: reply.usage?.outputTokens ?? usage.outputTokens,
              cacheReadTokens: reply.usage?.cacheReadTokens ?? usage.cacheReadTokens,
              cacheWriteTokens: reply.usage?.cacheWriteTokens ?? usage.cacheWriteTokens,
            },
          };
        },
      };
      ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, provider);
    },
  }),
);
