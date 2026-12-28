import { ToolError } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { availability } from "../../../platform/availability.js";
import { errorRoleOf, errorsFor } from "../../../platform/errors.js";
import { PLATFORM_METHOD } from "../../../platform/method.js";
import { operationDomain } from "../../../platform/operation.js";
import type { BuiltinCallContext, BuiltinResult } from "../../registry.js";
import { availabilityFields, clip, json, kindOf, line } from "./format.js";
import { missingText, operationOf } from "./operation-helpers.js";
import { factsCtx, LIST_MAX, type PlatformToolDeps, SEARCH_MAX } from "./types.js";

export function browseRoot(deps: PlatformToolDeps): BuiltinResult {
  const domains = deps.ops.domains().map((d) => ({
    id: d.id,
    description: d.description,
    operations: deps.ops.inDomain(d.id).length,
  }));
  return json(
    { domains, method: PLATFORM_METHOD },
    { zh: "浏览平台操作", en: "Browsed platform operations" },
  );
}

export async function browseDomain(
  deps: PlatformToolDeps,
  domain: string,
  ctx: BuiltinCallContext,
): Promise<BuiltinResult> {
  const ids = deps.ops.domains().map((d) => d.id);
  if (!ids.includes(domain)) {
    throw new ToolError(
      `Unknown domain "${domain}". Use one of: ${ids.join(", ")}; or call browse without a domain.`,
    );
  }
  const f = await deps.actor.facts(factsCtx(ctx));
  const ops = deps.ops.inDomain(domain);
  return json(
    {
      domain,
      operations: ops.slice(0, LIST_MAX).map((op) => line(op, f)),
      ...(ops.length > LIST_MAX && { truncated: true, hint: "Use search to narrow the list." }),
    },
    { zh: `浏览平台操作：${domain}`, en: `Browsed platform operations: ${domain}` },
  );
}

export async function searchOperations(
  deps: PlatformToolDeps,
  query: string | undefined,
  ctx: BuiltinCallContext,
): Promise<BuiltinResult> {
  if (query === undefined || query.trim() === "") {
    throw new ToolError(missingText("search", "query", "words to look for"));
  }
  const f = await deps.actor.facts(factsCtx(ctx));
  const found = deps.ops.search(query, SEARCH_MAX);
  return json(
    {
      query,
      operations: found.map((op) => line(op, f)),
      ...(found.length === 0 && {
        hint: "Nothing matched; use other words, or browse a domain.",
      }),
    },
    { zh: `搜索平台操作：${clip(query)}`, en: `Searched platform operations: ${clip(query)}` },
  );
}

export async function describeOperation(
  deps: PlatformToolDeps,
  id: string | undefined,
  ctx: BuiltinCallContext,
): Promise<BuiltinResult> {
  const op = operationOf(deps, "describe", id);
  const f = await deps.actor.facts(factsCtx(ctx));
  return json(
    {
      id: op.id,
      description: op.description,
      kind: kindOf(op),
      confirm: op.confirm,
      inputSchema: z.toJSONSchema(op.input, { io: "input", unrepresentable: "any" }),
      example: op.example,
      ...(op.errors !== undefined &&
        op.errors.length > 0 && { errors: errorsFor(op.errors, errorRoleOf(f)) }),
      ...availabilityFields(availability(op, f)),
      related: deps.ops
        .inDomain(operationDomain(op.id))
        .filter((o) => o.id !== op.id)
        .map((o) => o.id),
    },
    { zh: `查看平台操作 ${op.id}`, en: `Described platform operation ${op.id}` },
  );
}

export function readDoc(deps: PlatformToolDeps, topic: string | undefined): BuiltinResult {
  if (topic === undefined || topic === "") {
    return json(
      { topics: deps.docs.topics(), hint: 'Read one with action "read" and its "topic".' },
      { zh: "查看平台文档目录", en: "Listed platform docs" },
    );
  }
  const text = deps.docs.read(topic);
  if (text === null) {
    throw new ToolError(`Unknown topic "${topic}". Call read without a topic to list the topics.`);
  }
  return {
    content: [{ type: "text", text }],
    display: { summary: { zh: `阅读平台文档 ${topic}`, en: `Read platform doc ${topic}` } },
  };
}
