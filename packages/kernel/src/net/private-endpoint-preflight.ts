import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import semver from "semver";
import { publicEndpointInputs } from "../config/extension-files.js";
import type { KernelConfig } from "../config/schema.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  aliasNetPolicy,
  matchPrivateEndpoints,
  type PrivateEndpointMatch,
  UndeclaredPrivateEndpointError,
} from "./private-endpoints.js";
import {
  isLoopbackHost,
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
  /** The first brokered version to declare this alias, when later than ctxNetFrom. */
  aliasFrom?: string;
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
    ctxNetFrom: "0.1.0-rc.15",
    aliasFrom: "0.1.0-rc.16",
  },
];

export const PRIVATE_ENDPOINTS_DOC = "docs/deploy/upgrade.md#private-endpoints-for-plugin-egress";

/**
 * Why `ctx.net` would refuse the pin's requests: no alias for a private origin (`missing`), an
 * alias whose path prefix or methods do not admit them (`narrow`), an alias whose origin resolves
 * to an address it may not reach (`address`: loopback without `allowLoopback`, link-local,
 * metadata, the Engine's port), the host does not resolve where the check runs (`unresolved`), or
 * an alias lists a plugin that does not declare it in `permissions.net.privateEndpoints`
 * (`undeclared`: the extension cannot use this alias).
 */
export type PrivateEndpointGapKind = "missing" | "narrow" | "address" | "unresolved" | "undeclared";

/** A brokered pin whose platform endpoint `ctx.net` would not admit (or cannot be checked). */
export type PrivateEndpointGap = {
  plugin: string;
  version: string;
  kind: PrivateEndpointGapKind;
  /** The origin the plugin's requests go to (for S3 without path style: the bucket's host). */
  origin: string;
  /** The alias to add (`missing`, `unresolved`) or the configured alias reporting a gap. */
  alias: string;
  /**
   * The version reaches the endpoint through `ctx.net` (the gap applies now, not after an upgrade);
   * null when the kernel cannot tell (a URL field found by the generic scan).
   */
  ctxNet: boolean | null;
  /** The config field holding the URL (the generic scan), e.g. `endpoints[0].baseUrl`. */
  field?: string;
  /** The gap blocks a known ctx.net endpoint or a configured alias the extension cannot use. */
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

/**
 * Whether `net.allowInsecureLoopback` lifts the loopback refusals for `caller`: only for an
 * extension known to run in-process (`ctx/net.ts` never applies it to an isolated one). Unknown
 * counts as isolated, so a diagnosis never reports ok what an isolated lane refuses.
 */
const insecureLoopbackFor = (net: { allowInsecureLoopback?: boolean }, caller: Caller) =>
  net.allowInsecureLoopback === true && caller.inProcess === true;

/** The address check the runtime applies to a no-org request without an alias. */
const noAliasPolicy = (net: { allowInsecureLoopback?: boolean }, caller: Caller): NetPolicy => ({
  allowInsecureLoopback: insecureLoopbackFor(net, caller),
  allowPrivateHosts: [],
  trustedOrigins: [],
  extension: { privateHint: "" },
});

type PreflightConfig = Pick<KernelConfig, "net"> & {
  extensionHost?: Pick<KernelConfig["extensionHost"], "isolation">;
};

/**
 * Who makes the requests and with which methods (an alias must admit them all), and whether that
 * extension is known to run in-process.
 */
type Caller = { plugin: string; methods: readonly string[]; inProcess?: boolean };

type Verdict =
  | { kind: "ok" }
  | { kind: "missing"; http: boolean }
  | { kind: "narrow"; alias: string; reason: string }
  | { kind: "undeclared"; aliases: string[]; aliasFrom?: string }
  | { kind: "address"; alias: string; reason: string }
  | { kind: "unresolved" };

/**
 * What `ctx.net` would do with `pin`'s platform requests to `target`, using its own matcher and
 * address checks: each method is matched on its own (the alias admitting it), and the host's
 * addresses are checked under each admitting alias's policy (or the no-alias policy).
 */
function matchCallerAliases(
  pin: Caller,
  target: URL,
  config: PreflightConfig,
  declaration?: { alias: string; upgradeTo?: string },
): { anyAlias: boolean; matches: Map<string, PrivateEndpointMatch> } | Verdict {
  const declared = declaration
    ? (alias: string) => declaration.upgradeTo === undefined && alias === declaration.alias
    : undefined;
  const matches = new Map<string, PrivateEndpointMatch>();
  for (const method of pin.methods) {
    let match: PrivateEndpointMatch | undefined;
    try {
      [match] = matchPrivateEndpoints(
        config.net.privateEndpoints,
        pin.plugin,
        target.href,
        method,
        undefined,
        declared,
      );
    } catch (e) {
      if (e instanceof UndeclaredPrivateEndpointError) {
        return {
          kind: "undeclared",
          aliases: e.aliases,
          ...(declaration?.upgradeTo !== undefined && { aliasFrom: declaration.upgradeTo }),
        };
      }
      if (!(e instanceof NetDeniedError)) throw e;
      return {
        kind: "narrow",
        alias: declaration?.alias ?? aliasesOf(config, pin, target.origin),
        reason: e.message,
      };
    }
    // no alias of the plugin has the origin: the same for every method
    if (match === undefined) return { anyAlias: false, matches };
    matches.set(match.alias, match);
  }
  return { anyAlias: true, matches };
}

function policiesForMatches(
  anyAlias: boolean,
  matches: ReadonlyMap<string, PrivateEndpointMatch>,
  config: PreflightConfig,
  pin: Caller,
  target: URL,
  declaration?: { alias: string; upgradeTo?: string },
): { alias?: string; policy: NetPolicy }[] | Verdict {
  if (!anyAlias) return [{ policy: noAliasPolicy(config.net, pin) }];
  const policies: { alias?: string; policy: NetPolicy }[] = [];
  try {
    for (const match of matches.values()) {
      policies.push({
        alias: match.alias,
        policy: {
          ...noAliasPolicy(config.net, pin),
          privateEndpoint: aliasNetPolicy(match, config.extensionHost?.isolation?.engineUrl),
        },
      });
    }
    return policies;
  } catch (e) {
    if (!(e instanceof NetDeniedError)) throw e;
    return {
      kind: "address",
      alias: declaration?.alias ?? aliasesOf(config, pin, target.origin),
      reason: e.message,
    };
  }
}

async function verdictFor(
  pin: Caller,
  target: URL,
  config: PreflightConfig,
  lookup: LookupFn,
  declaration?: { alias: string; upgradeTo?: string },
): Promise<Verdict> {
  const host = normalizeHost(target.hostname);
  const missing = (http: boolean): Verdict =>
    declaration?.upgradeTo === undefined
      ? { kind: "missing", http }
      : { kind: "undeclared", aliases: [], aliasFrom: declaration.upgradeTo };
  const matched = matchCallerAliases(pin, target, config, declaration);
  if ("kind" in matched) return matched;
  // without an alias, plain http is refused before any address check (safeFetch)
  if (
    !matched.anyAlias &&
    target.protocol === "http:" &&
    !(insecureLoopbackFor(config.net, pin) && isLoopbackHost(host))
  ) {
    return missing(true);
  }
  const policies = policiesForMatches(
    matched.anyAlias,
    matched.matches,
    config,
    pin,
    target,
    declaration,
  );
  if (!Array.isArray(policies)) return policies;
  for (const { alias, policy } of policies) {
    try {
      await resolvePublic(host, policy, lookup, target.origin);
    } catch (e) {
      if (!(e instanceof NetDeniedError)) throw e;
      if (e.code === "net.dns_failed") return { kind: "unresolved" };
      return alias === undefined ? missing(false) : { kind: "address", alias, reason: e.message };
    }
  }
  return { kind: "ok" };
}

const aliasesOf = (config: PreflightConfig, pin: Caller, origin: string): string =>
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
function widenEnv(config: PreflightConfig, alias: string, pin: Caller, target: URL): string {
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

/** A gap's kind, message and fixing settings from a verdict (shared by both checks). */
function gapFrom(o: {
  caller: Caller;
  version: string;
  /** The alias name to suggest when none exists. */
  alias: string;
  target: URL;
  verdict: Exclude<Verdict, { kind: "ok" }>;
  ctxNet: boolean | null;
  /** How the message names the URL ("platform endpoint", "platform setting baseUrl"). */
  label: string;
  field?: string;
  config: PreflightConfig;
}): PrivateEndpointGap {
  const { caller, verdict, target } = o;
  const plugin = caller.plugin;
  const origin = target.origin;
  let effect: string;
  if (o.ctxNet === true) {
    effect = `${plugin} ${o.version} reaches it through ctx.net, which refuses it`;
  } else if (o.ctxNet === false) {
    effect = `the ${plugin} build that reaches it through ctx.net will refuse it`;
  } else {
    effect = `${plugin} reaches it through ctx.net (now, or once it is updated), which refuses it`;
  }
  let alias = o.alias;
  let problem: string;
  let env: string;
  switch (verdict.kind) {
    case "missing":
      problem = `${verdict.http ? "uses plain http" : "is a private address"} and no net.privateEndpoints alias grants it to ${plugin}: ${effect}. ${aliasConfigHint(alias, origin, plugin)}`;
      env = aliasEnvLines(alias, origin, plugin);
      break;
    case "undeclared":
      if (verdict.aliasFrom !== undefined) {
        problem = `requires a private endpoint alias, but ${plugin} ${o.version} declares none. Upgrade ${plugin} to ${verdict.aliasFrom} or later to use the ${alias} alias. See ${PRIVATE_ENDPOINTS_DOC}.`;
        env = "";
      } else {
        problem = `matches the configured net.privateEndpoints alias ${verdict.aliases.join(", ")}, which ${plugin} does not declare: ${effect}. ${aliasConfigHint(alias, origin, plugin)}`;
        env = aliasEnvLines(alias, origin, plugin);
      }
      alias = verdict.aliases[0] ?? alias;
      break;
    case "narrow":
      alias = verdict.alias.split(", ")[0] ?? alias;
      env = widenEnv(o.config, alias, caller, target);
      problem = `is not admitted by the net.privateEndpoints alias ${verdict.alias} (${verdict.reason}): ${effect}. The alias must allow ${caller.methods.join(", ")} on ${target.pathname}. See ${PRIVATE_ENDPOINTS_DOC}.`;
      break;
    case "address": {
      alias = verdict.alias.split(", ")[0] ?? alias;
      const loopback = /loopback/.test(verdict.reason);
      env = loopback ? `${envPrefix(alias)}__ALLOW_LOOPBACK=true` : "";
      problem = `resolves to an address the net.privateEndpoints alias ${verdict.alias} may not reach (${verdict.reason}): ${effect}. ${loopback ? "Set allowLoopback on the alias" : "Point the plugin at another address"}. See ${PRIVATE_ENDPOINTS_DOC}.`;
      break;
    }
    default:
      problem = `does not resolve where this check runs, so it cannot tell whether ${plugin} needs an alias. If the endpoint is private, add one. ${aliasConfigHint(alias, origin, plugin)}`;
      env = aliasEnvLines(alias, origin, plugin);
  }
  return {
    plugin,
    version: o.version,
    kind: verdict.kind,
    origin,
    alias,
    ctxNet: o.ctxNet,
    ...(o.field !== undefined && { field: o.field }),
    blocking: o.ctxNet === true && verdict.kind !== "unresolved",
    message: `${plugin}'s ${o.label} ${origin} ${problem}`,
    env,
  };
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
  /**
   * Whether the plugin runs in-process here (`net.allowInsecureLoopback` applies only then); unknown
   * or isolated when absent or false.
   */
  inProcess?: (plugin: string) => boolean;
}): Promise<PrivateEndpointGap[]> {
  const gaps: PrivateEndpointGap[] = [];
  for (const pin of o.brokered ?? BROKERED_ENDPOINT_PINS) {
    const entry = o.pins.find((p) => p.name === pin.plugin);
    if (entry === undefined) continue;
    const fromFile = publicEndpointInputs(o.config.extensionConfig, pin.plugin);
    const effective = { ...((await o.storedConfig(pin.plugin)) ?? {}), ...fromFile };
    const target = pin.target(effective);
    if (target === undefined) continue;
    const ctxNet = routesThroughCtxNet(pin, entry.version);
    const verdict = await verdictFor(
      { plugin: pin.plugin, methods: pin.methods, inProcess: o.inProcess?.(pin.plugin) === true },
      target,
      o.config,
      o.lookup ?? defaultLookup,
      ctxNet
        ? {
            alias: pin.alias,
            ...(pin.aliasFrom !== undefined &&
              semver.lt(entry.version, pin.aliasFrom) && { upgradeTo: pin.aliasFrom }),
          }
        : undefined,
    );
    if (verdict.kind === "ok") continue;
    const verdicts =
      verdict.kind === "undeclared" && verdict.aliases.length > 0
        ? verdict.aliases.map((alias) => ({ ...verdict, aliases: [alias] }))
        : [verdict];
    for (const item of verdicts) {
      gaps.push(
        gapFrom({
          caller: pin,
          version: entry.version,
          alias: pin.alias,
          target,
          verdict: item,
          ctxNet,
          label: "platform endpoint",
          config: o.config,
        }),
      );
    }
  }
  return gaps;
}

/** Methods the generic scan checks an alias against (a URL field's requests are unknown). */
const GENERIC_METHODS = ["GET", "POST"] as const;

type JsonNode = Record<string, unknown>;
const isObj = (v: unknown): v is JsonNode =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The URL values of `value` that the deployment JSON Schema declares as URLs (`format: "uri"` or
 * `"url"`, as `z.url()` emits), with their paths: through `properties`, `items`, `prefixItems`,
 * `additionalProperties`, local `$ref`s and `anyOf` / `oneOf` / `allOf` branches.
 */
function resolveLocalRef(ref: string, root: unknown): unknown {
  let node: unknown = root;
  for (const seg of ref.slice(2).split("/")) node = isObj(node) ? node[seg] : undefined;
  return node;
}

function collectUrlFieldsFromContainers(
  schema: JsonNode,
  value: unknown,
  root: unknown,
  path: string,
  depth: number,
  out: { path: string; url: string }[],
): void {
  if (isObj(value)) {
    const props = isObj(schema.properties) ? schema.properties : {};
    const fallback = isObj(schema.additionalProperties) ? schema.additionalProperties : undefined;
    for (const [k, v] of Object.entries(value)) {
      out.push(
        ...urlFields(props[k] ?? fallback, v, root, path === "" ? k : `${path}.${k}`, depth + 1),
      );
    }
  }
  if (Array.isArray(value)) {
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    value.forEach((v, i) => {
      out.push(...urlFields(prefix[i] ?? schema.items, v, root, `${path}[${i}]`, depth + 1));
    });
  }
}

export function urlFields(
  schema: unknown,
  value: unknown,
  root: unknown = schema,
  path = "",
  depth = 0,
): { path: string; url: string }[] {
  if (!isObj(schema) || depth > 24) return [];
  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
    return urlFields(resolveLocalRef(schema.$ref, root), value, root, path, depth + 1);
  }
  const out: { path: string; url: string }[] = [];
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const branches = schema[key];
    if (Array.isArray(branches)) {
      for (const b of branches) out.push(...urlFields(b, value, root, path, depth + 1));
    }
  }
  if (typeof value === "string" && (schema.format === "uri" || schema.format === "url")) {
    out.push({ path, url: value });
  }
  collectUrlFieldsFromContainers(schema, value, root, path, depth, out);
  // a value found through two branches is reported once
  return out.filter((f, i) => out.findIndex((g) => g.path === f.path) === i);
}

/** An enabled extension as the generic scan reads it. */
export type ScannedExtension = {
  name: string;
  version: string;
  /** Its deployment config JSON Schema (`configSchemas.deployment`). */
  schema: unknown;
  /** Its deployment config stored in PG (non-secret fields), if any. */
  stored: Readonly<Record<string, unknown>> | undefined;
  /** The aliases its manifest declares (`permissions.net.privateEndpoints`), sorted; none when absent. */
  privateEndpoints?: string[];
};

/**
 * The aliases of `net.privateEndpoints` that list an extension which does not declare them in its
 * manifest (`permissions.net.privateEndpoints`). These aliases are refused because admission
 * requires a declared key served by the revision grant. When the plugin declares other aliases,
 * the env lines move the origin to the first of them.
 */
export function undeclaredAliasGaps(o: {
  config: Pick<KernelConfig, "net">;
  extensions: readonly Pick<ScannedExtension, "name" | "version" | "privateEndpoints">[];
}): PrivateEndpointGap[] {
  const gaps: PrivateEndpointGap[] = [];
  const endpoints = Object.entries(o.config.net.privateEndpoints ?? {}).sort(([a], [b]) => {
    if (a < b) return -1;
    return a > b ? 1 : 0;
  });
  for (const ext of o.extensions) {
    for (const [alias, e] of endpoints) {
      const aliases = ext.privateEndpoints ?? [];
      if (!e.plugins.includes(ext.name) || aliases.includes(alias)) continue;
      const declared = aliases[0];
      gaps.push({
        plugin: ext.name,
        version: ext.version,
        kind: "undeclared",
        origin: e.origin,
        alias,
        ctxNet: null,
        blocking: true,
        message:
          `The net.privateEndpoints alias ${alias} (${e.origin}) lists ${ext.name}, but ${ext.name} ${ext.version} does not declare it (permissions.net.privateEndpoints${declared === undefined ? "" : `: ${aliases.join(", ")}`}). ` +
          `The kernel refuses requests through this alias. ${declared === undefined ? `Remove ${ext.name} from the alias, or upgrade ${ext.name} to a version that declares it.` : `Rename the alias to ${declared}.`} See ${PRIVATE_ENDPOINTS_DOC}.`,
        env: declared === undefined ? "" : aliasEnvLines(declared, e.origin, ext.name),
      });
    }
  }
  return gaps;
}

/**
 * The generic platform URL check (warnings only, never a refusal): every URL field of an enabled
 * extension's effective platform deployment config (file / env / Nacos over PG) that `ctx.net`
 * would refuse for a request made outside an organization: a private or loopback address or plain
 * http without an admitting alias, an alias that does not admit it, or a host that does not
 * resolve here. `configUrlFetch` sends the platform's own value there (SDK), and the kernel's copy
 * of the SDK serves already installed plugins too, so the gap may apply from this kernel release.
 * Plugins the brokered check covers ({@link BROKERED_ENDPOINT_PINS}) are skipped. One gap per
 * plugin and origin.
 */
export async function platformUrlGaps(o: {
  config: Pick<KernelConfig, "net" | "extensionConfig"> & {
    extensionHost?: Pick<KernelConfig["extensionHost"], "isolation">;
  };
  extensions: readonly ScannedExtension[];
  lookup?: LookupFn;
  skip?: readonly string[];
  /**
   * Whether the plugin runs in-process here (`net.allowInsecureLoopback` applies only then); unknown
   * or isolated when absent or false.
   */
  inProcess?: (plugin: string) => boolean;
}): Promise<PrivateEndpointGap[]> {
  const skip = new Set(o.skip ?? BROKERED_ENDPOINT_PINS.map((p) => p.plugin));
  const gaps: PrivateEndpointGap[] = [];
  for (const ext of o.extensions) {
    if (skip.has(ext.name)) continue;
    const fromFile = publicEndpointInputs(o.config.extensionConfig, ext.name);
    const effective = { ...(ext.stored ?? {}), ...fromFile };
    const seen = new Set<string>();
    for (const { path, url } of urlFields(ext.schema, effective)) {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        continue;
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") continue;
      if (seen.has(target.origin)) continue;
      seen.add(target.origin);
      const caller: Caller = {
        plugin: ext.name,
        methods: GENERIC_METHODS,
        inProcess: o.inProcess?.(ext.name) === true,
      };
      const verdict = await verdictFor(caller, target, o.config, o.lookup ?? defaultLookup);
      if (verdict.kind === "ok") continue;
      gaps.push(
        gapFrom({
          caller,
          version: ext.version,
          alias: ext.name,
          target,
          verdict,
          ctxNet: null,
          label: `platform setting ${path}`,
          field: path,
          config: o.config,
        }),
      );
    }
  }
  return gaps;
}

/**
 * The enabled extensions installed from packages (`extension_installs` with `desired_state =
 * 'enabled'`), with their deployment config schema and the config stored in PG.
 */
export async function enabledExtensionsForScan(db: KernelSchemaDb): Promise<ScannedExtension[]> {
  const rows = await db
    .selectFrom("extension_installs")
    .innerJoin("extension_packages", "extension_packages.sha256", "extension_installs.sha256")
    .leftJoin(
      "extension_deployment_configs",
      "extension_deployment_configs.plugin",
      "extension_installs.name",
    )
    .select([
      "extension_installs.name as name",
      "extension_installs.version as version",
      "extension_packages.section as section",
      "extension_deployment_configs.config as stored",
    ])
    .where("extension_installs.desired_state", "=", "enabled")
    .execute();
  return rows.map((r) => ({
    name: r.name,
    version: r.version,
    schema: (r.section as { configSchemas?: { deployment?: unknown } } | null)?.configSchemas
      ?.deployment,
    stored: (r.stored as Record<string, unknown> | null) ?? undefined,
    privateEndpoints: declaredAliasesOf(r.section),
  }));
}

/**
 * The aliases a stored extension section's static manifest declares
 * (`manifest.permissions.net.privateEndpoints`), sorted.
 */
function declaredAliasesOf(section: unknown): string[] {
  const list = (
    section as {
      manifest?: { permissions?: { net?: { privateEndpoints?: { alias?: unknown }[] } } };
    } | null
  )?.manifest?.permissions?.net?.privateEndpoints;
  if (!Array.isArray(list)) return [];
  return list
    .map((e) => e?.alias)
    .filter((a): a is string => typeof a === "string")
    .sort();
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

/**
 * The deployment's private endpoint gaps: the installed brokered pins ({@link privateEndpointGaps})
 * and every URL field of an enabled extension ({@link platformUrlGaps}). Resolves their hosts.
 * Read by the admin health and the isolation status (plan task 1.4j).
 */
export async function readDeploymentPrivateEndpointGaps(
  db: KernelSchemaDb,
  config: KernelConfig,
  /** Whether the plugin runs in-process on this replica (see {@link privateEndpointGaps}). */
  inProcess?: (plugin: string) => boolean,
): Promise<PrivateEndpointGap[]> {
  const installed = await db
    .selectFrom("extension_installs")
    .select(["name", "version"])
    .where(
      "name",
      "in",
      BROKERED_ENDPOINT_PINS.map((p) => p.plugin),
    )
    .execute();
  const [pinned, generic] = await Promise.all([
    privateEndpointGaps({
      config,
      pins: installed,
      storedConfig: (plugin) => storedDeploymentConfig(db, plugin),
      ...(inProcess && { inProcess }),
    }),
    enabledExtensionsForScan(db).then(async (extensions) => [
      ...(await platformUrlGaps({ config, extensions, ...(inProcess && { inProcess }) })),
      ...undeclaredAliasGaps({ config, extensions }),
    ]),
  ]);
  return [
    ...pinned,
    ...generic.filter(
      (gap) =>
        gap.kind !== "undeclared" ||
        !pinned.some(
          (pin) => pin.kind === gap.kind && pin.plugin === gap.plugin && pin.alias === gap.alias,
        ),
    ),
  ];
}
