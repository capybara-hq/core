import { createHash } from "node:crypto";
import type { CredentialPlacementDeclaration } from "@capybara-hq/plugin-sdk";
import type { PlatformRoute } from "./platform-routes.js";

export type ModelBinding = { origin: string; prefix: string; endpoint?: string };
export type ModelPlacement = { kind: "bearer" } | { kind: "named-header"; name: string };
type Operation = readonly [string, string, string];
export interface ModelRoute extends PlatformRoute {
  model: { key: string; placement: ModelPlacement };
}
const chat = ["model-provider.stream", "POST", "/chat/completions"] as const;
const list = ["model-provider.listModels", "GET", "/models"] as const;
const bearer = { kind: "bearer" } as const;
function row(
  plugin: string,
  publicOrigin: string,
  operations: readonly Operation[],
  placement: ModelPlacement = bearer,
  named = false,
): ModelRoute {
  const field = named ? "endpoints" : "baseUrl";
  const key = named ? "apiKeys" : "apiKey";
  const route: ModelRoute = {
    plugin,
    publicOrigin,
    field,
    alias: "llm-gateway",
    reviewField: "modelBindings",
    model: { key, placement },
    consentPrefix: "permissions.net.credential-exchange:model-route-v1:",
    error: "Model request refused",
    declared: (p) =>
      p.credentialPlacements?.some((d) => matchesModelDeclaration(route, d)) === true,
    policy(operation, method, _credential, verb) {
      if (operations.some(([op, v, path]) => op === operation && v === verb && path === method))
        return { path: method, placement };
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
      ["model-provider.stream", "POST", "/v1/messages"],
    ],
    { kind: "named-header", name: "x-api-key" },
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
    !!route.policy(d.operation, d.pathPrefix, "", d.method)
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
