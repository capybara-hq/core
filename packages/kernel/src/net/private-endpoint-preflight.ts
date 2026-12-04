import { lookup as dnsLookup } from "node:dns/promises";
import semver from "semver";
import type { KernelConfig } from "../config/schema.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  aliasNetPolicy,
  matchPrivateEndpoint,
  type PrivateEndpointMatch,
} from "./private-endpoints.js";
import {
  type LookupFn,
  NetDeniedError,
  type NetPolicy,
  normalizeHost,
  resolvePublic,
} from "./public-address.js";

/**
 * The preflight for bootstrap pins that reach a platform-configured endpoint through `ctx.net`
 * (extension permission model plan P1.2b). Such a pin, upgraded to its `ctx.net` build while its
 * platform endpoint is private and no `net.privateEndpoints` alias grants that origin to it, loses
 * its endpoint (storage, for object-store-s3). The bootstrap step (`capybara bootstrap`, the
 * compose `init` container, a starting kernel) checks before it obtains or writes anything: a
 * warning while the pinned version still uses the global fetch, a refusal once it is the `ctx.net`
 * build, so init stops before the swap. The admin health overview reports the same gaps.
 */

export type BrokeredEndpointPin = {
  /** The bootstrap pin's plugin name. */
  plugin: string;
  /** The deployment config field holding its platform endpoint URL. */
  field: string;
  /** The alias name a deployment adds for it (the compose files ship it). */
  alias: string;
  /** The methods its requests use at the endpoint; the alias must admit them all under `/`. */
  methods: readonly string[];
  /**
   * The first version that reaches the endpoint through `ctx.net`; undefined until it is released.
   * The PR moving the pin to that build sets it, which turns the warning into a refusal.
   */
  ctxNetFrom: string | undefined;
};

/**
 * Optional provider (a test seam, `KernelAppOptions.overrides`; the kernel never provides it):
 * the brokered pins the bootstrap preflight checks instead of {@link BROKERED_ENDPOINT_PINS}.
 */
export const BROKERED_ENDPOINT_PINS_SEAM = Symbol("BROKERED_ENDPOINT_PINS_SEAM");

export const BROKERED_ENDPOINT_PINS: readonly BrokeredEndpointPin[] = [
  {
    plugin: "object-store-s3",
    field: "endpoint",
    alias: "object-store",
    methods: ["GET", "HEAD", "PUT", "POST", "DELETE"],
    ctxNetFrom: undefined,
  },
];

export const PRIVATE_ENDPOINTS_DOC = "docs/deploy/upgrade.md#private-endpoints-for-plugin-egress";

/** A brokered pin whose platform endpoint `ctx.net` would not admit (or cannot be checked). */
export type PrivateEndpointGap = {
  plugin: string;
  version: string;
  origin: string;
  alias: string;
  /** The version routes through `ctx.net`: without the alias the endpoint is unreachable. */
  blocking: boolean;
  /** English, actionable: the config to add and where it is documented. */
  message: string;
  /** The environment variables that add the alias, one per line. */
  env: string;
};

const envSegment = (s: string) => s.toUpperCase().replaceAll("-", "_");

/** Whether `version` is `pin`'s `ctx.net` build. */
export function routesThroughCtxNet(pin: BrokeredEndpointPin, version: string): boolean {
  if (pin.ctxNetFrom === undefined) return false;
  const v = semver.valid(version);
  return v !== null && semver.gte(v, pin.ctxNetFrom);
}

/** The environment variables that add `alias` for `origin`, granted to `plugin`, one per line. */
export function aliasEnvLines(alias: string, origin: string, plugin: string): string {
  const env = `CAPYBARA_NET__PRIVATE_ENDPOINTS__${envSegment(alias)}`;
  return `${env}__ORIGIN=${origin}\n${env}__PLUGINS='["${plugin}"]'`;
}

/** The env variables and file form that add `alias` for `origin`, granted to `plugin`. */
export function aliasConfigHint(alias: string, origin: string, plugin: string): string {
  const env = `CAPYBARA_NET__PRIVATE_ENDPOINTS__${envSegment(alias)}`;
  return (
    `Add the alias: ${env}__ORIGIN=${origin} and ${env}__PLUGINS='["${plugin}"]' ` +
    `(config file: net.privateEndpoints: {"${alias}": {"origin": "${origin}", "plugins": ["${plugin}"]}}). ` +
    `See ${PRIVATE_ENDPOINTS_DOC}.`
  );
}

const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true, verbatim: true });

/** The address check the runtime applies to a no-org request without an alias. */
const noAliasPolicy = (net: { allowInsecureLoopback?: boolean }): NetPolicy => ({
  allowInsecureLoopback: net.allowInsecureLoopback === true,
  allowPrivateHosts: [],
  trustedOrigins: [],
  extension: { privateHint: "" },
});

type Verdict =
  | { kind: "ok" }
  | { kind: "missing" }
  | { kind: "narrow"; alias: string; reason: string }
  | { kind: "unresolved" };

/**
 * What `ctx.net` would do with `pin`'s platform requests to `url`, using its own matcher and
 * address checks: admitted (`ok`: public, or an alias admits every method at every address), no
 * alias for a private origin (`missing`), an alias that does not admit them (`narrow`: a method,
 * path or address it refuses), or the host does not resolve here (`unresolved`).
 */
async function verdictFor(
  pin: BrokeredEndpointPin,
  url: URL,
  config: Pick<KernelConfig, "net"> & {
    extensionHost?: Pick<KernelConfig["extensionHost"], "isolation">;
  },
  lookup: LookupFn,
): Promise<Verdict> {
  const origin = url.origin;
  const host = normalizeHost(url.hostname);
  let match: PrivateEndpointMatch | undefined;
  for (const method of pin.methods) {
    try {
      match = matchPrivateEndpoint(config.net.privateEndpoints, pin.plugin, `${origin}/`, method);
    } catch (e) {
      if (!(e instanceof NetDeniedError)) throw e;
      return { kind: "narrow", alias: aliasesOf(config, pin, origin), reason: e.message };
    }
    if (match === undefined) break;
  }
  try {
    const policy: NetPolicy =
      match === undefined
        ? noAliasPolicy(config.net)
        : {
            ...noAliasPolicy(config.net),
            privateEndpoint: await aliasNetPolicy(
              match,
              config.extensionHost?.isolation?.engineUrl,
              lookup,
            ),
          };
    await resolvePublic(host, policy, lookup, origin);
    return { kind: "ok" };
  } catch (e) {
    if (!(e instanceof NetDeniedError)) throw e;
    if (e.code === "net.dns_failed") return { kind: "unresolved" };
    return match === undefined
      ? { kind: "missing" }
      : { kind: "narrow", alias: match.alias, reason: e.message };
  }
}

const aliasesOf = (
  config: Pick<KernelConfig, "net">,
  pin: BrokeredEndpointPin,
  origin: string,
): string =>
  Object.entries(config.net.privateEndpoints)
    .filter(([, e]) => {
      try {
        return e.plugins.includes(pin.plugin) && new URL(e.origin).origin === origin;
      } catch {
        return false;
      }
    })
    .map(([name]) => name)
    .join(", ");

/**
 * The gaps of the given pins (`{ name, version }`: a bootstrap manifest's entries, or the
 * installed versions): for each brokered pin present, its platform endpoint (`extensionConfig`
 * from file / env / Nacos, else `storedEndpoint` from PG) when `ctx.net` would not admit its
 * requests ({@link verdictFor}). A missing or too narrow alias blocks the pin's `ctx.net` build; a
 * host that does not resolve where the check runs is only a warning (the check cannot tell; the
 * runtime refusal then names the alias).
 */
export async function privateEndpointGaps(o: {
  config: Pick<KernelConfig, "net" | "extensionConfig"> & {
    extensionHost?: Pick<KernelConfig["extensionHost"], "isolation">;
  };
  pins: readonly { name: string; version: string }[];
  storedEndpoint: (plugin: string, field: string) => Promise<unknown>;
  lookup?: LookupFn;
  /** Defaults to {@link BROKERED_ENDPOINT_PINS}. */
  brokered?: readonly BrokeredEndpointPin[];
}): Promise<PrivateEndpointGap[]> {
  const gaps: PrivateEndpointGap[] = [];
  for (const pin of o.brokered ?? BROKERED_ENDPOINT_PINS) {
    const entry = o.pins.find((p) => p.name === pin.plugin);
    if (entry === undefined) continue;
    const fromConfig = (
      o.config.extensionConfig[pin.plugin] as Record<string, unknown> | undefined
    )?.[pin.field];
    const value = fromConfig ?? (await o.storedEndpoint(pin.plugin, pin.field));
    if (typeof value !== "string" || value === "") continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    const origin = url.origin;
    const verdict = await verdictFor(pin, url, o.config, o.lookup ?? defaultLookup);
    if (verdict.kind === "ok") continue;
    const ctxNet = routesThroughCtxNet(pin, entry.version);
    const effect = ctxNet
      ? `${pin.plugin} ${entry.version} reaches it through ctx.net, which refuses it`
      : `the ${pin.plugin} build that reaches it through ctx.net will refuse it`;
    const problem =
      verdict.kind === "missing"
        ? `is a private address and no net.privateEndpoints alias grants it to ${pin.plugin}: ${effect}. ${aliasConfigHint(pin.alias, origin, pin.plugin)}`
        : verdict.kind === "narrow"
          ? `is not admitted by the net.privateEndpoints alias ${verdict.alias} (${verdict.reason}): ${effect}. The alias must allow ${pin.methods.join(", ")} under / at an address it may reach. See ${PRIVATE_ENDPOINTS_DOC}.`
          : `does not resolve where this check runs, so it cannot tell whether ${pin.plugin} needs an alias. If the endpoint is private, add one. ${aliasConfigHint(pin.alias, origin, pin.plugin)}`;
    gaps.push({
      plugin: pin.plugin,
      version: entry.version,
      origin,
      alias: pin.alias,
      blocking: ctxNet && verdict.kind !== "unresolved",
      message: `${pin.plugin}'s platform endpoint ${origin} ${problem}`,
      env: aliasEnvLines(pin.alias, origin, pin.plugin),
    });
  }
  return gaps;
}

/** The bootstrap step refused: a brokered pin's private endpoint has no alias (see the header). */
export class PrivateEndpointMissingError extends Error {
  constructor(readonly gaps: readonly PrivateEndpointGap[]) {
    super(`bootstrap refused before installing anything: ${gaps.map((g) => g.message).join(" ")}`);
    this.name = "PrivateEndpointMissingError";
  }
}

/**
 * A non-secret field of a plugin's deployment config stored in PG (`extension_deployment_configs`,
 * saved by a super admin); undefined when none is stored. Secret fields live in `capybara.secrets`
 * and are never read here.
 */
export async function storedDeploymentField(
  db: KernelSchemaDb,
  plugin: string,
  field: string,
): Promise<unknown> {
  const row = await db
    .selectFrom("extension_deployment_configs")
    .select("config")
    .where("plugin", "=", plugin)
    .executeTakeFirst();
  return (row?.config as Record<string, unknown> | undefined)?.[field];
}
