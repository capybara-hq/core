import { createHash } from "node:crypto";
import {
  ARK_REGION_PROFILE,
  BAILIAN_REGION_PROFILE,
  type CredentialPlacementDeclaration,
  type VendorRegionProfile,
  vendorRegionBase,
} from "@capybara-hq/plugin-sdk";
import type { PlatformRoute } from "./platform-routes.js";

export type ModelBinding = { origin: string; prefix: string; endpoint?: string };
export type ModelPlacement = { kind: "bearer" } | { kind: "named-header"; name: string };
/**
 * The model ids a `{model}` path segment may name in one call: the call's own resolved model
 * (stream) or the configured catalog (listModels). Absent, a `{model}` row refuses.
 */
export type ModelIds = readonly string[];
/** One model id path segment: Anthropic's id grammar, bounded. No `%`, `/` or dot segment. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODEL_SEGMENT = "/{model}";
// Literal optional queries are compared before decoding. Encoded aliases are not reviewed.
type Operation = readonly [string, string, string, optionalQuery?: "beta=true"];
export interface ModelRoute extends PlatformRoute {
  /** `catalog`: the config field listing the configured model ids, if the provider has one. */
  model: { key: string; placement: ModelPlacement; catalog?: string };
  /** Whether a declaration's operation, method and path prefix name a row of the table. */
  paths(operation: string, verb: string, pathPrefix: string): string[];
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
  const prefix = `${declaredPrefix(row)}/`;
  if (models === undefined || !path.startsWith(prefix)) return false;
  const id = path.slice(prefix.length);
  return MODEL_ID.test(id) && models.includes(id);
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
    paths(operation, verb, pathPrefix) {
      return operations
        .filter(
          ([op, v, path]) => op === operation && v === verb && declaredPrefix(path) === pathPrefix,
        )
        .map(([, , path, query]) => (query ? `${path} [?${query}]` : path));
    },
    declares(operation, verb, pathPrefix) {
      return route.paths(operation, verb, pathPrefix).length > 0;
    },
    policy(operation, method, _credential, verb, models) {
      const hit = operations.find(
        ([op, v, path, query]) =>
          op === operation &&
          v === verb &&
          (matchesPath(path, method, models) ||
            (query !== undefined && method === `${path}?${query}`)),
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
 * listing names one of the configured catalog ids.
 * A catalog that is not a list of strings names none.
 */
export function modelIds(
  route: ModelRoute,
  call: { config: unknown; model?: string | undefined },
): ModelIds {
  if (call.model !== undefined) return [call.model];
  if (route.model.catalog === undefined) return [];
  const value = (call.config as Record<string, unknown> | undefined)?.[route.model.catalog];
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
      ["model-provider.stream", "POST", "/v1/messages", "beta=true"],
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
      (url.href !== raw && url.href !== `${raw}/`) ||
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

/** Headers only the host sets on a credentialed model request: the child setting one refuses. */
const CHILD_AUTHORITY_HEADERS = ["authorization", "cookie", "x-api-key"] as const;
export function childSetsAuthority(headers: RequestInit["headers"] | undefined): boolean {
  const set = new Headers(headers);
  return CHILD_AUTHORITY_HEADERS.some((name) => set.has(name));
}

/** One closed query value: an enumerated literal, a bounded decimal or the call's own model id. */
type QueryRule =
  | { kind: "enum"; values: readonly string[] }
  | { kind: "int"; min: number; max: number }
  | { kind: "model" };
/** A closed query schema: every key is required, no other key is accepted. */
type QuerySchema = Readonly<Record<string, QueryRule>>;
/** One reviewed vendor-region request, its path relative to the profile's base prefix. */
interface VendorRow {
  operation: CredentialPlacementDeclaration["operation"];
  method: "GET" | "POST";
  /** A literal path, or ending in `/{task}`: one task id segment. */
  path: string;
  query?: QuerySchema;
  /** The exact vendor headers (names lowercase) and values the child may pass. */
  headers?: Readonly<Record<string, string>>;
}
const TASK_SEGMENT = "/{task}";
/** A DashScope task id (a UUID in practice), one segment: no `%`, `/` or dot segment. */
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const bailianList = {
  page_no: { kind: "int", min: 1, max: 1000 },
  page_size: { kind: "enum", values: ["200"] },
  supports: { kind: "enum", values: ["inference"] },
  language: { kind: "enum", values: ["zh-CN", "en-US"] },
} as const satisfies QuerySchema;
const sse = { "x-dashscope-sse": "enable" } as const;
/**
 * The reviewed requests of each vendor-region profile, exactly the calls the official plugins make
 * (plugins/ark/src, plugins/bailian/src). Only listed rows may carry DashScope headers.
 */
export const vendorRegionRoutes: Readonly<
  Record<VendorRegionProfile, { rows: readonly VendorRow[] }>
> = {
  "ark-v1": {
    rows: [
      { operation: "model-provider.listModels", method: "GET", path: "/models" },
      { operation: "model-provider.stream", method: "POST", path: "/chat/completions" },
      { operation: "model-provider.embed", method: "POST", path: "/embeddings/multimodal" },
      { operation: "model-provider.generateImage", method: "POST", path: "/images/generations" },
    ],
  },
  "bailian-v1": {
    rows: [
      {
        operation: "model-provider.listModels",
        method: "GET",
        path: "/models",
        query: bailianList,
      },
      // findModel: the stream's endpoint lookup lists only the call's own model.
      {
        operation: "model-provider.stream",
        method: "GET",
        path: "/models",
        query: { ...bailianList, model: { kind: "model" } },
      },
      {
        operation: "model-provider.stream",
        method: "POST",
        path: "/services/aigc/text-generation/generation",
        headers: sse,
      },
      {
        operation: "model-provider.stream",
        method: "POST",
        path: "/services/aigc/multimodal-generation/generation",
        headers: sse,
      },
      {
        operation: "model-provider.embed",
        method: "POST",
        path: "/services/embeddings/text-embedding/text-embedding",
      },
      {
        operation: "model-provider.generateImage",
        method: "POST",
        path: "/services/aigc/multimodal-generation/generation",
      },
      {
        operation: "model-provider.generateImage",
        method: "POST",
        path: "/services/aigc/text2image/image-synthesis",
        headers: { "x-dashscope-async": "enable" },
      },
      { operation: "model-provider.generateImage", method: "GET", path: "/tasks/{task}" },
    ],
  },
};
/** The base prefix a profile owns; placement paths are relative to it. */
export function vendorRegionPrefix(profile: VendorRegionProfile): string {
  return profile === "ark-v1" ? ARK_REGION_PROFILE.prefix : BAILIAN_REGION_PROFILE.prefix;
}
function vendorDeclared(path: string) {
  return path.endsWith(TASK_SEGMENT) ? path.slice(0, -TASK_SEGMENT.length) : path;
}
/** Whether a vendor-region placement names a reviewed row of its profile. */
export function declaresVendorRow(d: CredentialPlacementDeclaration): boolean {
  if (
    d.destination.kind !== "vendor-region" ||
    !Object.hasOwn(vendorRegionRoutes, d.destination.profile)
  )
    return false;
  return vendorRegionRoutes[d.destination.profile].rows.some(
    (row) =>
      row.operation === d.operation &&
      row.method === d.method &&
      vendorDeclared(row.path) === d.pathPrefix,
  );
}
/** One query component after exactly one decode; `+` and anything still escaped refuse. */
function decodeOnce(raw: string): string | undefined {
  if (raw.includes("+")) return;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return;
  }
  return value.includes("%") ? undefined : value;
}
function parseQueryParams(url: URL, schema: QuerySchema): Map<string, string> | null {
  if (!url.search.startsWith("?")) return null;
  const seen = new Map<string, string>();
  for (const part of url.search.slice(1).split("&")) {
    const eq = part.indexOf("=");
    if (eq < 1) return null;
    const key = decodeOnce(part.slice(0, eq));
    const value = decodeOnce(part.slice(eq + 1));
    if (!key || !value || seen.has(key) || !Object.hasOwn(schema, key)) return null;
    seen.set(key, value);
  }
  return seen;
}

function queryRuleMatches(
  value: string,
  rule: QuerySchema[string],
  model: string | undefined,
): boolean {
  if (rule.kind === "enum") return rule.values.includes(value);
  if (rule.kind === "model") return model !== undefined && value === model;
  if (!/^[1-9][0-9]{0,9}$/.test(value)) return false;
  const n = Number(value);
  return n >= rule.min && n <= rule.max;
}

function queryMatches(url: URL, schema: QuerySchema | undefined, model: string | undefined) {
  if (!schema) return url.search === "" && !url.href.includes("?");
  const seen = parseQueryParams(url, schema);
  if (seen === null) return false;
  for (const [key, rule] of Object.entries(schema)) {
    const value = seen.get(key);
    if (value === undefined || !queryRuleMatches(value, rule, model)) return false;
  }
  return true;
}
export function dashScopeHeadersAllowed(headers: Headers, allowed?: VendorRow["headers"]) {
  for (const [name, value] of headers) {
    if (!name.startsWith("x-dashscope-")) continue;
    if (!allowed || !Object.hasOwn(allowed, name) || allowed[name] !== value) return false;
  }
  return true;
}
/**
 * Whether one credentialed request is exactly a reviewed row of the placement's vendor-region
 * profile: the origin and base prefix the profile derives from the same effective config, the
 * declared operation and method, the exact path (one task id segment at most), the closed query
 * schema (`model` bound to the call's own model id) and the vendor header allowlist. A child
 * setting Authorization, Cookie or X-Api-Key refuses.
 */
export function vendorRequestAllowed(
  d: CredentialPlacementDeclaration,
  call: { config: unknown; model?: string | undefined },
  url: URL,
  method: string,
  headers: RequestInit["headers"] | undefined,
): boolean {
  if (d.destination.kind !== "vendor-region" || method !== d.method) return false;
  const profile = d.destination.profile;
  const routes = Object.hasOwn(vendorRegionRoutes, profile)
    ? vendorRegionRoutes[profile]
    : undefined;
  const base = vendorRegionBase(profile, call.config);
  if (
    !routes ||
    !base ||
    url.origin !== base.origin ||
    url.username ||
    url.password ||
    url.href.includes("#")
  )
    return false;
  if (!url.pathname.startsWith(`${base.prefix}/`)) return false;
  const path = url.pathname.slice(base.prefix.length);
  const set = new Headers(headers);
  if (childSetsAuthority(set)) return false;
  return routes.rows.some((row) => {
    if (
      row.operation !== d.operation ||
      row.method !== method ||
      vendorDeclared(row.path) !== d.pathPrefix
    )
      return false;
    if (row.path.endsWith(TASK_SEGMENT)) {
      const prefix = `${vendorDeclared(row.path)}/`;
      if (!path.startsWith(prefix) || !TASK_ID.test(path.slice(prefix.length))) return false;
    } else if (row.path !== path) return false;
    return queryMatches(url, row.query, call.model) && dashScopeHeadersAllowed(set, row.headers);
  });
}

/** Public placements matching a reviewed row follow that row regardless of package name. */
export function declaredModelRoute(d: CredentialPlacementDeclaration) {
  return modelRoutes.find((route) => matchesModelDeclaration(route, d));
}

/** Render the same path and query constraints the broker uses. */
export function reviewModelPath(d: CredentialPlacementDeclaration): string {
  if (d.destination.kind !== "vendor-region") {
    const route = declaredModelRoute(d);
    if (route) {
      return route
        .paths(d.operation, d.method, d.pathPrefix)
        .map((path) => path.replace(MODEL_SEGMENT, "/{id}"))
        .join(" | ");
    }
    return d.platformCredential
      ? d.pathPrefix
      : `${d.pathPrefix.replace(/\/$/, "")}/** (any subpath or query)`;
  }
  const rows = vendorRegionRoutes[d.destination.profile].rows.filter(
    (r) =>
      r.operation === d.operation &&
      r.method === d.method &&
      vendorDeclared(r.path) === d.pathPrefix,
  );
  return rows.map(reviewVendorRow).join(" | ") || d.pathPrefix;
}

function dashScopeHeaderLabel(name: string): string {
  if (name === "x-dashscope-sse") return "X-DashScope-SSE";
  if (name === "x-dashscope-async") return "X-DashScope-Async";
  return name;
}

function formatQueryRule(rule: QuerySchema[string]): string {
  if (rule.kind === "model") return "{id}";
  if (rule.kind === "int") return `${rule.min}..${rule.max}`;
  if (rule.values.length === 1) return rule.values[0] as string;
  return `{${rule.values.join("|")}}`;
}

function reviewVendorRow(row: VendorRow): string {
  const headers = Object.entries(row.headers ?? {}).map(
    ([name, value]) => `${dashScopeHeaderLabel(name)}: ${value}`,
  );
  const suffix = headers.length ? ` [${headers.join(", ")}]` : "";
  const path = row.path.replace(TASK_SEGMENT, "/{id}");
  if (!row.query) return path + suffix;
  const query = Object.entries(row.query).map(([key, rule]) => `${key}=${formatQueryRule(rule)}`);
  return `${path}?${query.join("&")}${suffix}`;
}
