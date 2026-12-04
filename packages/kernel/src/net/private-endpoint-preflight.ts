import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import semver from "semver";
import type { KernelConfig } from "../config/schema.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  isForbiddenAddress,
  isLoopbackHost,
  type LookupFn,
  normalizeHost,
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
  { plugin: "object-store-s3", field: "endpoint", alias: "object-store", ctxNetFrom: undefined },
];

export const PRIVATE_ENDPOINTS_DOC = "docs/deploy/upgrade.md#private-endpoints-for-plugin-egress";

/** A brokered pin whose private platform endpoint no alias grants to it. */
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

/** Whether `host` is a private destination: loopback, a private IP, or a name resolving to one. */
async function isPrivateHost(host: string, lookup: LookupFn): Promise<boolean> {
  const h = normalizeHost(host);
  if (isLoopbackHost(h)) return true;
  if (isIP(h) !== 0) return isForbiddenAddress(h);
  try {
    return (await lookup(h)).some((a) => isForbiddenAddress(a.address));
  } catch {
    // unknown: ctx.net would report net.dns_failed itself; no claim either way
    return false;
  }
}

/**
 * The gaps of the given pins (`{ name, version }`: a bootstrap manifest's entries, or the
 * installed versions): for each brokered pin present, its platform endpoint (`extensionConfig`
 * from file / env / Nacos, else `storedEndpoint` from PG) when private and not granted by an alias
 * with its origin.
 */
export async function privateEndpointGaps(o: {
  config: Pick<KernelConfig, "net" | "extensionConfig">;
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
    const granted = Object.values(o.config.net.privateEndpoints).some((e) => {
      try {
        return e.plugins.includes(pin.plugin) && new URL(e.origin).origin === origin;
      } catch {
        return false;
      }
    });
    if (granted) continue;
    if (!(await isPrivateHost(url.hostname, o.lookup ?? defaultLookup))) continue;
    const blocking = routesThroughCtxNet(pin, entry.version);
    const effect = blocking
      ? `${pin.plugin} ${entry.version} reaches it through ctx.net, which refuses private addresses without an alias`
      : `the ${pin.plugin} build that reaches it through ctx.net will refuse it without an alias`;
    gaps.push({
      plugin: pin.plugin,
      version: entry.version,
      origin,
      alias: pin.alias,
      blocking,
      message:
        `${pin.plugin}'s platform endpoint ${origin} is a private address and no net.privateEndpoints alias grants it to ${pin.plugin}: ` +
        `${effect}. ${aliasConfigHint(pin.alias, origin, pin.plugin)}`,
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
