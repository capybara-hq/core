import { PRIVATE_ENDPOINT_ALIAS_RE } from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../config/schema.js";
import {
  type PrivateEndpoint,
  privateEndpointOriginProblem,
  privateEndpointPathPrefixProblem,
} from "../net/private-endpoints.js";
import { STORAGE_PLUGIN } from "./personal-storage.js";

export type StorageCleanupScope =
  | { scope: "public" }
  | { scope: "private"; alias: string; endpoint: PrivateEndpoint };

/** Sole route shipped by the personal launcher. Other routes need their own review. */
export function personalComposeCleanup(): StorageCleanupScope {
  return {
    scope: "private",
    alias: "object-store",
    endpoint: {
      origin: "http://seaweedfs-s3:8333",
      plugins: [STORAGE_PLUGIN],
      allowLoopback: false,
      pathPrefix: "/",
    },
  };
}

function sorted(values: readonly string[]) {
  return [...new Set(values)].sort();
}

/** Only public policy fields enter the review. Never include signing material. */
export function storageCleanupReview(scope: StorageCleanupScope) {
  const common = {
    version: 1,
    plugin: STORAGE_PLUGIN,
    attempts: 1,
    budgetMs: 5000,
    exchange: "original-create-response-and-abort",
    connection: "same-pinned-http11",
    redirects: false,
    engine: "excluded",
    tls: "preserve-original-verification",
    egress: "guarded-v1",
  } as const;
  if (scope.scope === "public")
    return { ...common, scope: "public" as const, proxy: "original-policy" };
  const { alias, endpoint } = scope;
  if (
    scope.scope !== "private" ||
    !PRIVATE_ENDPOINT_ALIAS_RE.test(alias) ||
    privateEndpointOriginProblem(endpoint.origin) ||
    privateEndpointPathPrefixProblem(endpoint.pathPrefix) ||
    !endpoint.plugins.includes(STORAGE_PLUGIN) ||
    !(endpoint.operations ?? ["fetch"]).includes("fetch") ||
    (endpoint.methods &&
      (!endpoint.methods.includes("POST") || !endpoint.methods.includes("DELETE")))
  )
    throw new Error("Invalid private storage cleanup route");
  const target = new URL(endpoint.origin);
  return {
    ...common,
    scope: "private" as const,
    alias,
    origin: target.origin,
    port: Number(target.port || (target.protocol === "https:" ? 443 : 80)),
    pathPrefix: endpoint.pathPrefix,
    allowLoopback: endpoint.allowLoopback,
    plugins: sorted(endpoint.plugins),
    operations: sorted(endpoint.operations ?? ["fetch"]),
    methods: endpoint.methods ? sorted(endpoint.methods) : null,
    proxy: "alias-bypass",
  };
}
export type StorageCleanupReview = ReturnType<typeof storageCleanupReview>;

/** Resolve only the backend route. Browser-facing publicEndpoint never selects an alias. */
export function deploymentCleanupScope(config: KernelConfig): StorageCleanupScope {
  const aliases = Object.entries(config.net.privateEndpoints).filter(([, e]) =>
    e.plugins.includes(STORAGE_PLUGIN),
  );
  if (!aliases.length) return { scope: "public" };
  const backend = config.extensionConfig[STORAGE_PLUGIN];
  if (
    !backend ||
    typeof backend !== "object" ||
    !("endpoint" in backend) ||
    typeof backend.endpoint !== "string"
  )
    throw new Error("Personal private storage requires a reviewed startup endpoint");
  const origin = new URL(backend.endpoint).origin;
  const matches = aliases.filter(([, e]) => new URL(e.origin).origin === origin);
  const match = matches[0];
  if (matches.length !== 1 || !match)
    throw new Error("Personal storage requires a unique matching private endpoint");
  return { scope: "private", alias: match[0], endpoint: match[1] };
}
