import { createHash } from "node:crypto";
import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";
import type { PlatformRoute } from "./platform-routes.js";

export type ModelBinding = { origin: string; prefix: string; endpoint?: string };
export type ModelPlacement = { kind: "bearer" } | { kind: "named-header"; name: string };
/**
 * The model ids a `{model}` path segment may name in one call: the call's own resolved model
 * (stream), the configured catalog (listModels), or any id in the grammar when the effective config
 * shows no catalog. Absent, a `{model}` row refuses.
 */
export type ModelIds = readonly string[] | "any";
/** One model id path segment: Anthropic's id grammar, bounded. No `%`, `/` or dot segment. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODEL_SEGMENT = "/{model}";
type Operation = readonly [string, string, string];
export interface ModelRoute extends PlatformRoute {
  /** `catalog`: the config field listing the configured model ids, if the provider has one. */
  model: { key: string; placement: ModelPlacement; catalog?: string };
  /** Whether a declaration's operation, method and path prefix name a row of the table. */
  declares(operation: string, verb: string, pathPrefix: string): boolean;
}
const chat = ["model-provider.stream", "POST", "/chat/completions"] as const;
const list = ["model-provider.listModels", "GET", "/models"] as const;
const bearer = { kind: "bearer" } as const;
/** The path prefix a declaration names for a row: a `{model}` row is declared without it. */
function declaredPrefix(path: string) {
  return path.endsWith(MODEL_SEGMENT) ? path.slice(0, -MODEL_SEGMENT.length) : path;
}
/** The exact request path of a row, or for a `{model}` row one id segment the call may name. */
function matchesPath(row: string, path: string, models: ModelIds | undefined) {
  if (!row.endsWith(MODEL_SEGMENT)) return row === path;
  const prefix = declaredPrefix(row) + "/";
  if (models === undefined || !path.startsWith(prefix)) return false;
  const id = path.slice(prefix.length);
  return MODEL_ID.test(id) && (models === "any" || models.includes(id));
}
function row(
  plugin: string,
  publicOrigin: string,
  operations: readonly Operation[],
  placement: ModelPlacement = bearer,
  named = false,
  catalog?: string,
): ModelRoute {
  const field = named ? "endpoints" : "baseUrl";
  const key = named ? "apiKeys" : "apiKey";
  const route: ModelRoute = {
    plugin,
    publicOrigin,
    field,
    alias: "llm-gateway",
    reviewField: "modelBindings",
    model: { key, placement, ...(catalog !== undefined && { catalog }) },
    consentPrefix: "permissions.net.credential-exchange:model-route-v1:",
    error: "Model request refused",
    declared: (p) =>
      p.credentialPlacements?.some((d) => matchesModelDeclaration(route, d)) === true,
    declares(operation, verb, pathPrefix) {
      return operations.some(
        ([op, v, path]) => op === operation && v === verb && declaredPrefix(path) === pathPrefix,
      );
    },
    policy(operation, method, _credential, verb, models) {
      const hit = operations.find(
        ([op, v, path]) => op === operation && v === verb && matchesPath(path, method, models),
      );
      if (hit) return { path: method, placement, declared: declaredPrefix(hit[2]) };
    },
    purpose(address) {
      return {
        en: `Use the platform model gateway ${address} with the matching inherited credential, if configured.`,
        zh: `通过平台模型网关 ${address} 调用模型，仅使用该端点已配置的继承凭据。`,
      };
    },
  };
  return route;
}
/**
 * The ids a `{model}` segment may name for one call: a model call names only its own model; a
 * listing names one of the configured catalog ids, or any id in the grammar without a catalog.
 * A catalog that is not a list of strings names none.
 */
export function modelIds(
  route: ModelRoute,
  call: { config: unknown; model?: string | undefined },
): ModelIds {
  if (call.model !== undefined) return [call.model];
  if (route.model.catalog === undefined) return [];
  const value = (call.config as Record<string, unknown> | undefined)?.[route.model.catalog];
  if (value === undefined) return "any";
  return Array.isArray(value) && value.every((id) => typeof id === "string") ? value : [];
}
export const modelRoutes = [
  row("openai", "https://api.openai.com", [
    ["model-provider.stream", "POST", "/responses"],
    ["model-provider.generateImage", "POST", "/images/generations"],
    ["model-provider.generateImage", "POST", "/images/edits"],
  ]),
  row("openai-compatible", "", [chat], bearer, true),
  row("deepseek", "https://api.deepseek.com", [list, chat]),
  row(
    "anthropic",
    "https://api.anthropic.com",
    [
      ["model-provider.listModels", "GET", "/v1/models"],
      // The SDK's models.retrieve, from listModels and from stream on a cold model cache.
      ["model-provider.listModels", "GET", "/v1/models/{model}"],
      ["model-provider.stream", "GET", "/v1/models/{model}"],
      ["model-provider.stream", "POST", "/v1/messages"],
    ],
    { kind: "named-header", name: "x-api-key" },
    false,
    "models",
  ),
];
export function matchesModelDeclaration(route: ModelRoute, d: CredentialPlacementDeclaration) {
  const expected = route.model.placement;
  return (
    d.scheme === "bearer" &&
    !d.platformCredential &&
    d.field === route.model.key &&
    d.destination.kind === (route.field === "endpoints" ? "model-endpoint" : "config-url") &&
    d.destination.field === route.field &&
    d.placement.kind === expected.kind &&
    (d.placement.kind !== "named-header" ||
      (expected.kind === "named-header" && d.placement.name === expected.name)) &&
    route.declares(d.operation, d.method, d.pathPrefix)
  );
}
export function modelBinding(
  origin: string,
  raw: unknown,
  endpoint?: string,
): ModelBinding | undefined {
  if (typeof raw !== "string" || !origin.startsWith("https://")) return;
  if (
    endpoint !== undefined &&
    (endpoint.length > 4096 ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(endpoint) ||
      endpoint === "constructor" ||
      endpoint === "prototype")
  )
    return;
  try {
    const url = new URL(raw);
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      (url.href !== raw && url.href !== raw + "/") ||
      !/^\/(?:[A-Za-z0-9_~.-]+\/)*[A-Za-z0-9_~.-]*$/.test(url.pathname) ||
      url.search ||
      url.hash ||
      url.href.includes("?") ||
      url.href.includes("#")
    )
      return;
    return {
      origin,
      prefix: url.pathname.replace(/\/$/, ""),
      ...(endpoint !== undefined && { endpoint }),
    };
  } catch {
    return;
  }
}
export function modelBindings(route: ModelRoute, origin: string, config: unknown): ModelBinding[] {
  const value = (config as Record<string, unknown> | undefined)?.[route.field];
  if (route.field !== "endpoints") {
    const b = modelBinding(origin, value);
    return b ? [b] : [];
  }
  if (!Array.isArray(value)) return [];
  const bindings: ModelBinding[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry?.name !== "string" || seen.has(entry.name)) return [];
    seen.add(entry.name);
    const b = modelBinding(origin, entry.baseUrl, entry.name);
    if (b) bindings.push(b);
  }
  return bindings;
}
export function modelConsentKey(route: ModelRoute, b: ModelBinding) {
  return (
    route.consentPrefix +
    createHash("sha256")
      .update(JSON.stringify([route.plugin, route.alias, b.endpoint ?? null, b.origin, b.prefix]))
      .digest("hex")
  );
}
