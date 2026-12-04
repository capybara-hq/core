import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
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
  /** The alias name a deployment adds for it (the compose files ship it). */
  alias: string;
  /** The methods its requests use at the endpoint; the alias must admit them all. */
  methods: readonly string[];
  /**
   * The URL the plugin's requests go to (origin and the path they start with), from its
   * effective deployment config; undefined when no platform endpoint is configured (a public
   * vendor default).
   */
  target: (config: Readonly<Record<string, unknown>>) => URL | undefined;
  /**
   * The first version that reaches the endpoint through `ctx.net`; undefined until it is released.
   * The PR moving the pin to that build sets it, which turns the warning into a refusal.
   */
  ctxNetFrom: string | undefined;
};

/**
 * Where object-store-s3's requests go, as the AWS SDK builds them: path style
 * (`<endpoint>/<bucket>/<key>`) with `forcePathStyle` or an IP-literal endpoint, otherwise
 * virtual-hosted (`<bucket>.<endpoint host>/<key>`, another origin).
 */
export function s3Target(config: Readonly<Record<string, unknown>>): URL | undefined {
  const endpoint = config.endpoint;
  if (typeof endpoint !== "string" || endpoint === "") return undefined;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return undefined;
  }
  const bucket = typeof config.bucket === "string" ? config.bucket : "";
  const base = u.pathname.replace(/\/+$/, "");
  const pathStyle =
    config.forcePathStyle === true || isIP(normalizeHost(u.hostname)) !== 0 || bucket === "";
  if (pathStyle) return new URL(`${u.origin}${base}/${bucket}`);
  return new URL(`${u.protocol}//${bucket}.${u.host}${base || "/"}`);
}

/**
 * Optional provider (a test seam, `KernelAppOptions.overrides`; the kernel never provides it):
 * the brokered pins the bootstrap preflight checks instead of {@link BROKERED_ENDPOINT_PINS}.
 */
export const BROKERED_ENDPOINT_PINS_SEAM = Symbol("BROKERED_ENDPOINT_PINS_SEAM");

export const BROKERED_ENDPOINT_PINS: readonly BrokeredEndpointPin[] = [
  {
    plugin: "object-store-s3",
    alias: "object-store",
    methods: ["GET", "HEAD", "PUT", "POST", "DELETE"],
    target: s3Target,
    ctxNetFrom: undefined,
  },
];

export const PRIVATE_ENDPOINTS_DOC = "docs/deploy/upgrade.md#private-endpoints-for-plugin-egress";

/**
 * Why `ctx.net` would refuse the pin's requests: no alias for a private origin (`missing`), an
 * alias whose path prefix or methods do not admit them (`narrow`), an alias whose origin resolves
 * to an address it may not reach (`address`: loopback without `allowLoopback`, link-local,
 * metadata, the Engine's port), or the host does not resolve where the check runs (`unresolved`).
 */
export type PrivateEndpointGapKind = "missing" | "narrow" | "address" | "unresolved";

/** A brokered pin whose platform endpoint `ctx.net` would not admit (or cannot be checked). */
export type PrivateEndpointGap = {
  plugin: string;
  version: string;
  kind: PrivateEndpointGapKind;
  /** The origin the plugin's requests go to (for S3 without path style: the bucket's host). */
  origin: string;
  /** The alias to add (`missing`, `unresolved`) or to change (`narrow`, `address`). */
  alias: string;
  /** The version reaches the endpoint through `ctx.net` (the gap applies now, not after an upgrade). */
  ctxNet: boolean;
  /** `ctxNet` and the gap is certain (not `unresolved`): the endpoint is unreachable. */
  blocking: boolean;
  /** English, actionable: what to change and where it is documented. */
  message: string;
  /** The environment variables that fix it, one per line; empty when no setting can. */
  env: string;
};

const envSegment = (s: string) => s.toUpperCase().replaceAll("-", "_");
const envPrefix = (alias: string) => `CAPYBARA_NET__PRIVATE_ENDPOINTS__${envSegment(alias)}`;

/** Whether `version` is `pin`'s `ctx.net` build. */
export function routesThroughCtxNet(pin: BrokeredEndpointPin, version: string): boolean {
  if (pin.ctxNetFrom === undefined) return false;
  const v = semver.valid(version);
  return v !== null && semver.gte(v, pin.ctxNetFrom);
}

/** The environment variables that add `alias` for `origin`, granted to `plugin`, one per line. */
export function aliasEnvLines(alias: string, origin: string, plugin: string): string {
  const env = envPrefix(alias);
  return `${env}__ORIGIN=${origin}\n${env}__PLUGINS='["${plugin}"]'`;
}

/** The env variables and file form that add `alias` for `origin`, granted to `plugin`. */
export function aliasConfigHint(alias: string, origin: string, plugin: string): string {
  const env = envPrefix(alias);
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

type PreflightConfig = Pick<KernelConfig, "net"> & {
  extensionHost?: Pick<KernelConfig["extensionHost"], "isolation">;
};

type Verdict =
  | { kind: "ok" }
  | { kind: "missing" }
  | { kind: "narrow"; alias: string; reason: string }
  | { kind: "address"; alias: string; reason: string }
  | { kind: "unresolved" };

/**
 * What `ctx.net` would do with `pin`'s platform requests to `target`, using its own matcher and
 * address checks: each method is matched on its own (the alias admitting it), and the host's
 * addresses are checked under each admitting alias's policy (or the no-alias policy).
 */
async function verdictFor(
  pin: BrokeredEndpointPin,
  target: URL,
  config: PreflightConfig,
  lookup: LookupFn,
): Promise<Verdict> {
  const host = normalizeHost(target.hostname);
  const matches = new Map<string, PrivateEndpointMatch>();
  let anyAlias = true;
  for (const method of pin.methods) {
    let match: PrivateEndpointMatch | undefined;
    try {
      match = matchPrivateEndpoint(config.net.privateEndpoints, pin.plugin, target.href, method);
    } catch (e) {
      if (!(e instanceof NetDeniedError)) throw e;
      return { kind: "narrow", alias: aliasesOf(config, pin, target.origin), reason: e.message };
    }
    // no alias of the plugin has the origin: the same for every method
    if (match === undefined) {
      anyAlias = false;
      break;
    }
    matches.set(match.alias, match);
  }
  const policies: { alias?: string; policy: NetPolicy }[] = [];
  try {
    if (!anyAlias) {
      policies.push({ policy: noAliasPolicy(config.net) });
    } else {
      for (const match of matches.values()) {
        policies.push({
          alias: match.alias,
          policy: {
            ...noAliasPolicy(config.net),
            privateEndpoint: aliasNetPolicy(match, config.extensionHost?.isolation?.engineUrl),
          },
        });
      }
    }
  } catch (e) {
    if (!(e instanceof NetDeniedError)) throw e;
    return { kind: "address", alias: aliasesOf(config, pin, target.origin), reason: e.message };
  }
  for (const { alias, policy } of policies) {
    try {
      await resolvePublic(host, policy, lookup, target.origin);
    } catch (e) {
      if (!(e instanceof NetDeniedError)) throw e;
      if (e.code === "net.dns_failed") return { kind: "unresolved" };
      return alias === undefined
        ? { kind: "missing" }
        : { kind: "address", alias, reason: e.message };
    }
  }
  return { kind: "ok" };
}

const aliasesOf = (config: PreflightConfig, pin: BrokeredEndpointPin, origin: string): string =>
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

/** The settings that widen `alias` to admit `pin`'s requests to `target`. */
function widenEnv(
  config: PreflightConfig,
  alias: string,
  pin: BrokeredEndpointPin,
  target: URL,
): string {
  const existing = config.net.privateEndpoints[alias];
  const env = envPrefix(alias);
  const lines: string[] = [];
  const prefix = target.pathname.replace(/\/+$/, "") || "/";
  const current = existing?.pathPrefix.replace(/\/+$/, "") ?? "";
  if (current !== "" && prefix !== current && !prefix.startsWith(`${current}/`)) {
    lines.push(`${env}__PATH_PREFIX=${prefix}`);
  }
  const methods: readonly string[] | undefined = existing?.methods;
  if (methods !== undefined && pin.methods.some((m) => !methods.includes(m))) {
    const all = [...new Set([...methods, ...pin.methods])];
    lines.push(`${env}__METHODS='${JSON.stringify(all)}'`);
  }
  return lines.join("\n");
}

/**
 * The gaps of the given pins (`{ name, version }`: a bootstrap manifest's entries, or the
 * installed versions): for each brokered pin present, where its requests go (`pin.target` over
 * its effective deployment config: `extensionConfig` from file / env / Nacos over the config
 * stored in PG) when `ctx.net` would not admit them ({@link verdictFor}). A certain gap blocks the
 * pin's `ctx.net` build; a host that does not resolve where the check runs is only a warning (the
 * check cannot tell; the runtime refusal then names the alias).
 */
export async function privateEndpointGaps(o: {
  config: Pick<KernelConfig, "net" | "extensionConfig"> & {
    extensionHost?: Pick<KernelConfig["extensionHost"], "isolation">;
  };
  pins: readonly { name: string; version: string }[];
  storedConfig: (plugin: string) => Promise<Readonly<Record<string, unknown>> | undefined>;
  lookup?: LookupFn;
  /** Defaults to {@link BROKERED_ENDPOINT_PINS}. */
  brokered?: readonly BrokeredEndpointPin[];
}): Promise<PrivateEndpointGap[]> {
  const gaps: PrivateEndpointGap[] = [];
  for (const pin of o.brokered ?? BROKERED_ENDPOINT_PINS) {
    const entry = o.pins.find((p) => p.name === pin.plugin);
    if (entry === undefined) continue;
    const fromFile = (o.config.extensionConfig[pin.plugin] ?? {}) as Record<string, unknown>;
    const effective = { ...((await o.storedConfig(pin.plugin)) ?? {}), ...fromFile };
    const target = pin.target(effective);
    if (target === undefined) continue;
    const origin = target.origin;
    const verdict = await verdictFor(pin, target, o.config, o.lookup ?? defaultLookup);
    if (verdict.kind === "ok") continue;
    const ctxNet = routesThroughCtxNet(pin, entry.version);
    const effect = ctxNet
      ? `${pin.plugin} ${entry.version} reaches it through ctx.net, which refuses it`
      : `the ${pin.plugin} build that reaches it through ctx.net will refuse it`;
    let alias = pin.alias;
    let problem: string;
    let env: string;
    switch (verdict.kind) {
      case "missing":
        problem = `is a private address and no net.privateEndpoints alias grants it to ${pin.plugin}: ${effect}. ${aliasConfigHint(pin.alias, origin, pin.plugin)}`;
        env = aliasEnvLines(pin.alias, origin, pin.plugin);
        break;
      case "narrow":
        alias = verdict.alias.split(", ")[0] ?? pin.alias;
        env = widenEnv(o.config, alias, pin, target);
        problem = `is not admitted by the net.privateEndpoints alias ${verdict.alias} (${verdict.reason}): ${effect}. The alias must allow ${pin.methods.join(", ")} on ${target.pathname}. See ${PRIVATE_ENDPOINTS_DOC}.`;
        break;
      case "address": {
        alias = verdict.alias.split(", ")[0] ?? pin.alias;
        const loopback = /loopback/.test(verdict.reason);
        env = loopback ? `${envPrefix(alias)}__ALLOW_LOOPBACK=true` : "";
        problem = `resolves to an address the net.privateEndpoints alias ${verdict.alias} may not reach (${verdict.reason}): ${effect}. ${loopback ? "Set allowLoopback on the alias" : "Point the plugin at another address"}. See ${PRIVATE_ENDPOINTS_DOC}.`;
        break;
      }
      default:
        problem = `does not resolve where this check runs, so it cannot tell whether ${pin.plugin} needs an alias. If the endpoint is private, add one. ${aliasConfigHint(pin.alias, origin, pin.plugin)}`;
        env = aliasEnvLines(pin.alias, origin, pin.plugin);
    }
    gaps.push({
      plugin: pin.plugin,
      version: entry.version,
      kind: verdict.kind,
      origin,
      alias,
      ctxNet,
      blocking: ctxNet && verdict.kind !== "unresolved",
      message: `${pin.plugin}'s platform endpoint ${origin} ${problem}`,
      env,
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
 * The deployment config of a plugin stored in PG (`extension_deployment_configs`, saved by a super
 * admin), without its secret fields (they live in `capybara.secrets` and are never read here);
 * undefined when none is stored.
 */
export async function storedDeploymentConfig(
  db: KernelSchemaDb,
  plugin: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const row = await db
    .selectFrom("extension_deployment_configs")
    .select("config")
    .where("plugin", "=", plugin)
    .executeTakeFirst();
  return row?.config as Record<string, unknown> | undefined;
}
