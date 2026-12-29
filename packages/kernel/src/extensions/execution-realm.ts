import {
  CLIENT_KEY,
  type DeviceTransport,
  DIAL_IN_KEY_PREFIX,
  deviceProviderTransports,
  IDENTITY_EXCHANGE_KEY_PREFIX,
  ISOLATED_CLIENT_REALM_AVAILABLE,
  ISOLATED_DEVICE_TRANSPORTS_SINCE,
  ISOLATED_EXTENSION_POINTS,
  ISOLATED_SURFACE_SINCE,
  PERMISSION_CATALOG_VERSION,
  PERMISSION_REALM_FIT,
  PROVIDER_CONTRACTS,
  permissionCatalogMatches,
} from "@capybara-hq/plugin-sdk";

import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";

export const UNQUALIFIED_DEVICE_PROVIDER = "execution.provider.unsupported:device-provider@2";
export const DIAL_IN_SHAPE_UNSUPPORTED_KEY = "execution.dialin.unsupported";

/** Only a standalone provider using the broker's protocol can declare isolated dial-in. */
export function dialInShapeFits(keys: readonly string[]): boolean {
  const protocols = keys.filter((key) => key.startsWith(DIAL_IN_KEY_PREFIX));
  if (!protocols.length) return true;
  const provides = keys.filter((key) => key.startsWith("provides:"));
  return (
    protocols.length === 1 &&
    protocols[0] === DIAL_IN_KEY_PREFIX + DEVICE_DIAL_IN_PROTOCOL &&
    provides.length === 1 &&
    provides[0] === "provides:device-provider@2" &&
    !keys.some((key) => key.startsWith("requires:") || key.startsWith("optional:"))
  );
}

export const ISOLATED_DEVICE_TRANSPORTS: readonly DeviceTransport[] = Object.freeze(
  (Object.keys(ISOLATED_DEVICE_TRANSPORTS_SINCE) as DeviceTransport[]).filter(
    (t) => (ISOLATED_DEVICE_TRANSPORTS_SINCE[t] ?? Infinity) <= PERMISSION_CATALOG_VERSION,
  ),
);

export type ExecutionRealm = "server" | "browser" | "device";
export const EXECUTION_REALMS: readonly ExecutionRealm[] = ["server", "browser", "device"];

/** The kernel-generated permission key of full access in one realm, revocable on its own. */
export function fullAccessKey(realm: ExecutionRealm): string {
  return `execution.full-access:${realm}`;
}

/**
 * The catalog-driven execution decision (extension permission model spec, "Purpose and boundary";
 * plan task 1.2e). Pure: from a revision's canonical permission keys, whether it has server and
 * client code, and the host's isolation state, it decides where each part runs and which
 * declarations force full access in which realm. Review (1.3a), bootstrap review (1.3c), the
 * tier selector (1.3b) and `capybara-plugin check` all read this one decision.
 *
 * - No server and no client code: declarative assets only, no extension process.
 * - Every server declaration has an isolated contract and the supervisor is available: isolated.
 * - A server declaration without an isolated contract: in-process server only under a full-access
 *   grant for the server realm; every such declaration is a forcing key (a provider contract's own
 *   `execution.provider.unsupported:<point>` key for a provided point).
 * - A host configured without isolation: the kernel adds `host.no-isolation` to the server realm.
 * - A supervisor configured but failing: a revision that would run isolated is unavailable (fail
 *   closed, never an in-process fallback); one already forced into the server realm is unaffected.
 * - A client entry runs in the isolated client realm when it declares `isolated` and the kernel
 *   provides that realm (`ISOLATED_CLIENT_REALM_AVAILABLE`); otherwise it needs browser full
 *   access, forced by its client declarations.
 * - A deployment config schema outside the isolated tier's declarative subset forces server full
 *   access through the kernel's `execution.config.unsupported` key, whether or not it declares a
 *   field.
 * - A service declared to run outside the device sandbox forces device full access.
 *
 * A key no catalog row matches exactly once is unknown: it is reported, and treated as forcing
 * server full access (fail closed) so it is never silently isolated.
 */

/** The host's isolation supervisor, as the kernel sees it. */
export type HostIsolation = "available" | "not_configured" | "failing";
/** Only a verified release revision has a private isolation slot. The result is
 * local to one decision and must never be used as the general supervisor state. */
export function placementHost(
  host: HostIsolation | "personal_storage",
  storage?: import("./personal-storage.js").PersonalStorageIdentity,
): HostIsolation {
  if (storage) return "available";
  return host === "personal_storage" ? "not_configured" : host;
}

/** The realm a client entry declares (`client.realm`); undeclared counts as `inPage`. */
export type ClientRealm = "isolated" | "inPage";

export const HOST_NO_ISOLATION_KEY = "host.no-isolation";

export function deviceBrokerName(plugin: string | undefined) {
  return plugin === "device-docker" || plugin === "device-e2b";
}

export interface ExecutionInput {
  /** A transport mark applies only to the reviewed broker names. Unknown identity keeps full access. */
  plugin?: string | undefined;
  /** The canonical permission keys of the reviewed revision (`permissionKeys`). */
  keys: readonly string[];
  /** The revision carries server code (an extension entry). */
  server: boolean;
  /** The revision carries a client entry, with its declared realm. */
  client?: { realm?: ClientRealm } | undefined;
  host: HostIsolation;
  /**
   * Whether the deployment config schema fits the isolated tier's declarative subset
   * (`deploymentConfigIsolatable`); a schema outside it forces server full access through
   * {@link CONFIG_SCHEMA_UNSUPPORTED_KEY}. Defaults to true (no config, or a supported schema).
   */
  configSchemaIsolatable?: boolean;
  /**
   * The secret fields of the deployment config schema that no reviewed credential broker names
   * (`unbrokeredSecretFields`): each forces server full access through
   * {@link SECRET_UNBROKERED_KEY_PREFIX} when nothing else does, since the isolated tier hands an
   * extension no secret value. Defaults to none.
   */
  unbrokeredSecrets?: readonly string[];
  /**
   * TESTS ONLY: extension points the isolated test harness treats as isolatable for this revision,
   * sourced only from `KERNEL_ISOLATION_TEST_SEAMS` through `testIsolatedPointsFor` (never config,
   * manifest, catalog, CLI or HTTP). A provided or consumed point listed here fits isolation like
   * one of `ISOLATED_EXTENSION_POINTS`: it can only drop that point's forcing key, never add a
   * realm or change any other key. Absent in production.
   */
  testIsolatedPoints?: readonly string[] | undefined;
}

export type RealmPlacement =
  /** Nothing runs in this realm. */
  | { mode: "none" }
  /** It runs in the realm's isolated form. */
  | { mode: "isolated" }
  /** It runs with the realm's privileges, only under a grant covering these forcing keys. */
  | { mode: "full-access"; forcingKeys: string[] }
  /** It would run isolated, but the isolation supervisor is failing: unavailable, fail closed. */
  | { mode: "unavailable"; reason: "isolation_unavailable" };

export interface ExecutionDecision {
  kind: "declarative" | "code";
  server: RealmPlacement;
  browser: RealmPlacement;
  device: RealmPlacement;
  /**
   * The full-access realms a grant must cover, each with its forcing keys: the `realms` of a
   * revision grant, whose `execution.full-access:<realm>` keys come from {@link fullAccessKeys}.
   */
  fullAccess: Partial<Record<ExecutionRealm, string[]>>;
  /** Keys no catalog row matches exactly once: the review shows and refuses them. */
  unknownKeys: string[];
  /**
   * False when there is an unknown key, whatever the revision carries (a declarative-only or
   * client-only revision included): such a decision can never be confirmed.
   */
  confirmable: boolean;
}

const sorted = (keys: Iterable<string>) => [...new Set(keys)].sort();

/**
 * The declaration prefix a key is looked up by in `ISOLATED_SURFACE_SINCE`: the part before the
 * first `:`, or the whole key when it has none (for example a family key such as
 * `permissions.deviceaccess.loopbackports`, which would otherwise lose its last character).
 */
export function surfacePrefix(key: string): string {
  const colon = key.indexOf(":");
  return colon === -1 ? key : key.slice(0, colon);
}

/** The realm a key forces, or `undefined` when it fits isolation (or is the kernel's own). */
function forcedRealm(
  key: string,
  testIsolatedPoints: readonly string[] | undefined,
): { realm: ExecutionRealm; forcingKey: string } | "unknown" | undefined {
  const matches = permissionCatalogMatches(key);
  const [match] = matches;
  if (!match || matches.length !== 1) return "unknown";
  const fit = PERMISSION_REALM_FIT[match.family];
  switch (fit) {
    case "isolated":
    case "kernel":
      return undefined;
    case "surface":
      return Object.hasOwn(ISOLATED_SURFACE_SINCE, surfacePrefix(key))
        ? undefined
        : { realm: "server", forcingKey: key };
    case "server":
    case "browser":
    case "device":
      return { realm: fit, forcingKey: key };
    case "point": {
      const point = match.declaration;
      if (ISOLATED_EXTENSION_POINTS.includes(point)) return undefined;
      // tests only (the isolation test seam): a fixture point treated as isolatable
      const provided = match.family === "provides" || match.family === "provides.standard";
      if (point !== "device-provider@2" && testIsolatedPoints?.includes(point)) return undefined;
      const contract = PROVIDER_CONTRACTS[point];
      return {
        realm: "server",
        forcingKey: provided && contract ? contract.forcingKey : key,
      };
    }
  }
}

/**
 * The kernel's forcing key of a deployment config schema outside the isolated subset. The config
 * field keys stay what they are (each fits isolation); the schema itself is what forces.
 */
export const CONFIG_SCHEMA_UNSUPPORTED_KEY = "execution.config.unsupported";

/**
 * The kernel's forcing key of an identity source outside the isolated sign-in slice
 * ({@link identitySourceShapeFits}) that nothing else forces into the server realm: it runs in
 * process under a server full-access grant instead of being placed isolated and then refused by
 * the admission. A server another key forces never gets it.
 */
export const IDENTITY_SHAPE_UNSUPPORTED_KEY = "execution.identity.unsupported";

/**
 * The kernel's forcing key prefix of a secret config field no reviewed broker uses (3.3a
 * prerequisite (b)), followed by the field's path. Like {@link IDENTITY_SHAPE_UNSUPPORTED_KEY}, it
 * is added only for a server nothing else forces: a revision already in full access keeps the
 * grant it was reviewed under.
 */
export const SECRET_UNBROKERED_KEY_PREFIX = "execution.config.secret-unbrokered:";

const IDENTITY_SOURCE_POINT = "identity-source@1";

/** Families an isolated identity source may declare besides its identity policy and its point. */
const IDENTITY_SLICE_FAMILIES: ReadonlySet<string> = new Set([
  // permissions.network, permissions.net.* (reviewed outbound hosts, private endpoints, credential
  // placements), permissions.setupChecks
  "permissions.network",
  "permissions.net.privateendpoints",
  "permissions.net.bearer",
  "permissions.net.credential-exchange",
  "permissions.net.basic",
  "permissions.net.apns-provider-token",
  "permissions.net.google-service-account",
  "setup.check",
  // not permissions: the config schema has its own forcing key, tables and warnings fit
  "config.deployment",
  "config.deployment.secret",
  "table",
  "migration.warnings",
  // consumed points are placed by the point rule (forcedRealm)
  "requires",
  "optional",
  "requires.custodian",
  "optional.custodian",
]);

/**
 * Whether a revision fits the isolated sign-in slice, from its canonical permission keys: one that
 * provides `identity-source@1` must declare a reviewed identity policy. A reviewed channel may also provide directory and use KV. Other identity sources
 * declare only network permissions and setup checks (so no callback can request raw config; its
 * setup checks get the policy projection). Any other revision fits. The one predicate of the
 * execution decision ({@link IDENTITY_SHAPE_UNSUPPORTED_KEY}) and the isolated admission
 * (`assertIsolatedSection`): they never disagree.
 */
export function identitySourceShapeFits(keys: readonly string[]): boolean {
  const prefix = "permissions.net.credential-exchange:channel-v1:";
  const channels = keys.filter((key) => key.startsWith(prefix));
  const policies = keys.filter((key) => key.startsWith(IDENTITY_EXCHANGE_KEY_PREFIX));
  const exchange = policies[0]?.slice(IDENTITY_EXCHANGE_KEY_PREFIX.length);
  // Match the reviewed OAuth endpoint, never a plugin name or a socket destination.
  const vendor = exchangeVendor(exchange);
  const mixed =
    keys.includes("provides:channel@1") &&
    policies.length === 1 &&
    !!vendor &&
    channels.length > 0 &&
    channels.every((key) => key.startsWith(`${prefix}${vendor}-`)) &&
    (vendor === "lark" ||
      !keys.some((key) => key.startsWith("permissions.net.credential-exchange:identity-tenant:")));
  let identity = false;
  let policy = false;
  let outside = false;
  for (const key of keys) {
    const [match, ...more] = permissionCatalogMatches(key);
    // an unknown key forces and blocks confirmation on its own
    if (!match || more.length > 0) continue;
    if (match.family === "provides" || match.family === "provides.standard") {
      if (match.declaration === IDENTITY_SOURCE_POINT) identity = true;
      else if (!mixed || !["channel@1", "directory@1"].includes(match.declaration ?? ""))
        outside = true;
    } else if (key.startsWith(IDENTITY_EXCHANGE_KEY_PREFIX)) {
      policy = true;
    } else if (
      !IDENTITY_SLICE_FAMILIES.has(match.family) &&
      !(mixed && match.family === "permissions.kv")
    ) {
      outside = true;
    }
  }
  return !identity || (policy && !outside);
}

function exchangeVendor(exchange: string | undefined): "slack" | "lark" | undefined {
  if (exchange?.startsWith("https://slack.com/")) return "slack";
  if (
    exchange?.startsWith("https://open.larksuite.com/") ||
    exchange?.startsWith("https://open.feishu.cn/")
  )
    return "lark";
  return undefined;
}

function collectDeviceProviderForcing(input: ExecutionInput, forcingKey: string): string[] {
  const out: string[] = [];
  for (const transport of deviceProviderTransports(input.keys)) {
    if (
      !ISOLATED_DEVICE_TRANSPORTS.includes(transport) ||
      (transport !== "dial-in" && !deviceBrokerName(input.plugin))
    )
      out.push(`${forcingKey}:${transport}`);
  }
  return out;
}

function collectForcingKeys(input: ExecutionInput): {
  forcing: Record<ExecutionRealm, string[]>;
  unknownKeys: string[];
} {
  const forcing: Record<ExecutionRealm, string[]> = { server: [], browser: [], device: [] };
  const unknownKeys: string[] = [];
  // a schema outside the subset forces full access, whether or not it declares a field
  if (input.configSchemaIsolatable === false) forcing.server.push(CONFIG_SCHEMA_UNSUPPORTED_KEY);
  for (const key of input.keys) {
    const forced = forcedRealm(key, input.testIsolatedPoints);
    if (forced === "unknown") {
      unknownKeys.push(key);
      forcing.server.push(key);
    } else if (forced) {
      if (forced.forcingKey === UNQUALIFIED_DEVICE_PROVIDER) {
        forcing.server.push(...collectDeviceProviderForcing(input, forced.forcingKey));
      } else forcing[forced.realm].push(forced.forcingKey);
    }
  }
  if (!dialInShapeFits(input.keys)) forcing.server.push(DIAL_IN_SHAPE_UNSUPPORTED_KEY);
  if (input.host !== "not_configured" && forcing.server.length === 0) {
    // An identity source outside the sign-in slice would be placed isolated and then refused by the
    // admission (the same predicate): it runs in process instead. Only then: a server another key
    // already forces keeps its keys, so a channel that also signs people in (Lark, Slack) keeps the
    // grant it was reviewed under.
    if (!identitySourceShapeFits(input.keys)) forcing.server.push(IDENTITY_SHAPE_UNSUPPORTED_KEY);
    // The isolated tier hands an extension no secret value (3.3a prerequisite (b)): a secret field
    // no reviewed broker uses could only work in process, so it forces the server there. Only then,
    // as above: a server another key already forces keeps its keys.
    if (forcing.server.length === 0 && input.unbrokeredSecrets?.length) {
      forcing.server.push(
        ...input.unbrokeredSecrets.map((f) => `${SECRET_UNBROKERED_KEY_PREFIX}${f}`),
      );
    }
  }
  return { forcing, unknownKeys };
}

function decideServerPlacement(input: ExecutionInput, serverForcing: string[]): RealmPlacement {
  if (!input.server) return { mode: "none" };
  const keys = sorted(serverForcing);
  if (input.host === "not_configured") {
    return { mode: "full-access", forcingKeys: sorted([...keys, HOST_NO_ISOLATION_KEY]) };
  }
  if (keys.length > 0) return { mode: "full-access", forcingKeys: keys };
  if (input.host === "failing") return { mode: "unavailable", reason: "isolation_unavailable" };
  return { mode: "isolated" };
}

function decideBrowserPlacement(input: ExecutionInput, browserForcing: string[]): RealmPlacement {
  if (input.client !== undefined) {
    if (input.client.realm === "isolated" && ISOLATED_CLIENT_REALM_AVAILABLE) {
      return { mode: "isolated" };
    }
    return {
      mode: "full-access",
      forcingKeys: sorted(browserForcing.length > 0 ? browserForcing : [CLIENT_KEY]),
    };
  }
  if (browserForcing.length > 0) {
    // client declarations without a client entry still need the page's privileges to mean anything
    return { mode: "full-access", forcingKeys: sorted(browserForcing) };
  }
  return { mode: "none" };
}

export function executionDecision(input: ExecutionInput): ExecutionDecision {
  const { forcing, unknownKeys } = collectForcingKeys(input);
  if (!input.server && input.client === undefined) {
    return {
      kind: "declarative",
      server: { mode: "none" },
      browser: { mode: "none" },
      device: { mode: "none" },
      fullAccess: {},
      unknownKeys: sorted(unknownKeys),
      confirmable: unknownKeys.length === 0,
    };
  }

  const server = decideServerPlacement(input, forcing.server);
  const browser = decideBrowserPlacement(input, forcing.browser);
  const device: RealmPlacement =
    forcing.device.length > 0
      ? { mode: "full-access", forcingKeys: sorted(forcing.device) }
      : { mode: "none" };

  const fullAccess: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const [realm, placement] of [
    ["server", server],
    ["browser", browser],
    ["device", device],
  ] as const) {
    if (placement.mode === "full-access") fullAccess[realm] = placement.forcingKeys;
  }
  return {
    kind: "code",
    server,
    browser,
    device,
    fullAccess,
    unknownKeys: sorted(unknownKeys),
    confirmable: unknownKeys.length === 0,
  };
}

/** The kernel-generated `execution.full-access:<realm>` keys a decision's grant must carry. */
export function fullAccessKeys(decision: Pick<ExecutionDecision, "fullAccess">): string[] {
  return (Object.keys(decision.fullAccess) as ExecutionRealm[]).map(fullAccessKey).sort();
}

/** A one-line summary for review lists and `capybara-plugin check`. */
export function describeExecution(decision: ExecutionDecision): string {
  const unknown = decision.confirmable
    ? ""
    : `; unconfirmable: unknown ${decision.unknownKeys.join(", ")}`;
  if (decision.kind === "declarative") return `declarative only: no extension process${unknown}`;
  const parts: string[] = [];
  for (const realm of ["server", "browser", "device"] as const) {
    const placement = decision[realm];
    if (placement.mode === "none") continue;
    if (placement.mode === "isolated") parts.push(`${realm}: isolated`);
    else if (placement.mode === "unavailable") parts.push(`${realm}: isolation unavailable`);
    else parts.push(`${realm}: full access (forced by ${placement.forcingKeys.join(", ")})`);
  }
  return `${parts.join("; ")}${unknown}`;
}
