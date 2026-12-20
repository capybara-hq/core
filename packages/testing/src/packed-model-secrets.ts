import { randomUUID } from "node:crypto";
import type {
  ArkDiscoveryDeclaration,
  CredentialPlacementDeclaration,
} from "@capybara-hq/plugin-sdk";

/** The parts of a packed model manifest that decide which deployment secrets a suite fills. */
export interface PackedModelManifest {
  permissions?:
    | {
        credentialPlacements?: readonly CredentialPlacementDeclaration[] | undefined;
        arkDiscovery?: ArkDiscoveryDeclaration | undefined;
      }
    | undefined;
  config: { deployment: readonly { path: string; secret?: boolean | undefined }[] };
}

function getPath(source: Record<string, unknown>, path: string): unknown {
  let node: unknown = source;
  for (const part of path.split(".")) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    node[part] = next && typeof next === "object" ? next : {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts.at(-1) as string] = value;
}

/**
 * The deployment settings with the archive's reviewed secrets filled in: fake values for the
 * data-plane keys, or the live ones when given. Every data-plane secret must be a reviewed bearer
 * placement on a model-provider operation. The reviewed Ark management pair (`arkDiscovery`) is
 * signed by the kernel, never sent as a bearer: it stays unset unless a live value is given, so
 * the suite runs against the foundation models.
 */
export function packedModelSecrets(
  manifest: PackedModelManifest,
  config: Record<string, unknown>,
  live?: Record<string, string | Record<string, string>>,
): Record<string, unknown> {
  const settings: Record<string, unknown> = { ...config };
  const placements = manifest.permissions?.credentialPlacements ?? [];
  const discovery = manifest.permissions?.arkDiscovery;
  const management = new Set<string>(
    discovery ? [discovery.accessKeyId, discovery.secretAccessKey] : [],
  );
  const secrets = manifest.config.deployment.filter((f) => f.secret).map((f) => f.path);
  if (live && Object.keys(live).some((field) => !secrets.includes(field)))
    throw new Error("Unreviewed credential");
  for (const field of secrets) {
    // a secret written into the plain settings would bypass the brokered path
    if (getPath(settings, field) !== undefined) throw new Error("Expected a brokered model secret");
    if (management.has(field)) {
      const value = live?.[field];
      if (value !== undefined) setPath(settings, field, value);
      continue;
    }
    if (
      !placements.some(
        (p) =>
          p.scheme === "bearer" && p.field === field && p.operation.startsWith("model-provider."),
      )
    )
      throw new Error("Expected a brokered model secret");
    const endpoint = placements.find(
      (p) => p.scheme === "bearer" && p.field === field && p.destination.kind === "model-endpoint",
    )?.destination;
    const fakeValue = () => {
      if (endpoint?.kind !== "model-endpoint") return randomUUID();
      const entries = settings[endpoint.field];
      if (!Array.isArray(entries)) throw new Error("Missing model endpoints");
      return Object.fromEntries(entries.map((entry) => [entry.name, randomUUID()]));
    };
    const value = live ? live[field] : fakeValue();
    if (!value) throw new Error("Missing model credential");
    setPath(settings, field, value);
  }
  return settings;
}

/**
 * The kernel `net` settings of a live packed run on a host whose only egress is an HTTP(S) proxy:
 * `CAPYBARA_TEST_NET_HTTPS_PROXY` (and an optional comma-separated `CAPYBARA_TEST_NET_NO_PROXY`).
 * Both tiers get the same settings, so they compare over the same egress path. Undefined when unset.
 */
export function livePackedModelNet(
  env: NodeJS.ProcessEnv,
): { httpsProxy: string; noProxy?: string[] } | undefined {
  const httpsProxy = env.CAPYBARA_TEST_NET_HTTPS_PROXY?.trim();
  if (!httpsProxy) return undefined;
  const noProxy = (env.CAPYBARA_TEST_NET_NO_PROXY ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return { httpsProxy, ...(noProxy.length > 0 && { noProxy }) };
}
