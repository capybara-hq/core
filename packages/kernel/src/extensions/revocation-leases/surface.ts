import {
  AGENTS_KEY,
  CONVERSATIONS_KEY,
  CREDENTIAL_PLACEMENT_KEY_PREFIXES,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
  DIAL_IN_KEY_PREFIX,
  INBOX_KEY,
  PEOPLE_FIELD_KEY_PREFIX,
  PEOPLE_KEY,
  PERSONAL_CREDENTIALS_KEY,
  POLICY_HOOK_KEY_PREFIX,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PUSH_DELIVERY_KEY_PREFIXES,
  SECRET_RAW_READ_KEY_PREFIX,
  SECRET_REFERENCE_KEY_PREFIX,
  SETUP_CHECK_KEY_PREFIX,
  SILENT_TOOL_KEY_PREFIX,
  TRIGGERS_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import {
  EXECUTION_REALMS,
  type ExecutionRealm,
  effectiveKeys,
  effectiveRealms,
  fullAccessKey,
  type RevisionGrant,
  type RevisionGrantState,
} from "../revision-grants.js";

/**
 * A revision whose grant no longer lets it run where it would (whole grant revoked, or server full
 * access revoked while the remaining grant still needs it, or no isolated form): it waits for a new
 * review instead of failing.
 */
export class RevocationPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RevocationPendingError";
  }
}

/** What revoking one key does (the spec's revocation table). */
export type KeyClass =
  /** A registration (route, tool, provider, hook, view, setup check): withdrawn. */
  | { kind: "registration" }
  /** A `ctx` resource or operation: refused with `ExtensionPermissionError`, handles closed. */
  | { kind: "capability" }
  /** `execution.full-access:<realm>`: the privileged generation is unloaded. */
  | { kind: "full_access"; realm: ExecutionRealm }
  /**
   * A key no running surface can withdraw on its own (network, config, tables, embeds,
   * dependencies, client code, raw egress, migration warnings): only a whole-grant revocation,
   * which unloads the revision, takes it away, so {@link revocableKeys} refuses it alone.
   */
  | { kind: "unenforced" };

const REGISTRATION_PREFIXES = [
  "provides:",
  "permissions.http",
  "permissions.tools:",
  "permissions.hooks:",
  POLICY_HOOK_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
  UI_COMPONENT_KEY_PREFIX,
  "ui.query:",
  "ui.action:",
  SETUP_CHECK_KEY_PREFIX,
];
/** Capability keys `ctx` refuses (create-ctx.ts gates each of them). */
const CAPABILITY_KEYS = new Set([
  "permissions.secrets",
  "permissions.storage",
  "permissions.kv",
  "permissions.lock",
  "permissions.bus",
  "permissions.queue",
  "permissions.outbox",
  INBOX_KEY,
  AGENTS_KEY,
  CONVERSATIONS_KEY,
  PEOPLE_KEY,
  PERSONAL_CREDENTIALS_KEY,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_SITE_ACCESS_KEY,
]);
const CAPABILITY_PREFIXES = [
  ...CREDENTIAL_PLACEMENT_KEY_PREFIXES,
  ...PUSH_DELIVERY_KEY_PREFIXES,
  SECRET_RAW_READ_KEY_PREFIX,
  SECRET_REFERENCE_KEY_PREFIX,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PEOPLE_FIELD_KEY_PREFIX,
  "permissions.models:",
  SILENT_TOOL_KEY_PREFIX,
  DIAL_IN_KEY_PREFIX,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  TRIGGERS_KEY_PREFIX,
];

export function classifyKey(key: string): KeyClass {
  for (const realm of EXECUTION_REALMS) {
    if (key === fullAccessKey(realm)) return { kind: "full_access", realm };
  }
  if (REGISTRATION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { kind: "registration" };
  }
  if (CAPABILITY_KEYS.has(key) || CAPABILITY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return { kind: "capability" };
  }
  return { kind: "unenforced" };
}

/** The keys a partial revocation cannot honour on its own (revoke the whole grant instead). */
export function unrevocableKeys(keys: readonly string[]): string[] {
  return keys.filter((key) => classifyKey(key).kind === "unenforced");
}

/** The grant fields revocation reads. */
export type GrantSurface = Pick<
  RevisionGrant,
  | "personalStorage"
  | "keys"
  | "disabledKeys"
  | "retiredKeys"
  | "realms"
  | "retiredForcing"
  | "state"
  | "generation"
>;

/**
 * What a full-access realm whose key no longer serves becomes: `isolated` when the remaining grant
 * fits the sandbox, otherwise `pending_approval`. The remaining grant fits when none of the realm's
 * forcing keys still applies: each was retired, or is a permission key that no longer serves (a
 * host reason such as `host.no-isolation` is never a grant key, so it keeps the realm pending).
 */
export function realmAfterRevocation(
  grant: GrantSurface,
  realm: ExecutionRealm,
): "isolated" | "pending_approval" {
  if (grant.state === "revoked" || grant.state === "retired") return "pending_approval";
  const serving = new Set(effectiveKeys(grant));
  const retired = new Set(grant.retiredForcing[realm] ?? []);
  const inForce = (grant.realms[realm] ?? []).filter(
    (key) => !retired.has(key) && (serving.has(key) || !grant.keys.includes(key)),
  );
  return inForce.length === 0 ? "isolated" : "pending_approval";
}

/** The realms a grant reviewed whose full access no longer serves. */
function revokedRealms(grant: GrantSurface): ExecutionRealm[] {
  const serving = new Set(grant.state === "revoked" ? [] : effectiveKeys(grant));
  return EXECUTION_REALMS.filter(
    (realm) => grant.realms[realm] !== undefined && !serving.has(fullAccessKey(realm)),
  );
}

/**
 * A revision grant as the inventory shows it: the withdrawn keys by class and the remaining
 * serving surface (**Partially revoked** when some, not all, keys are withdrawn).
 */
export interface RevocationView {
  state: RevisionGrantState;
  generation: number;
  /** Keys revoked or retired (every key once the grant is revoked). */
  withdrawn: string[];
  /** Keys still serving. */
  serving: string[];
  registrations: string[];
  capabilities: string[];
  fullAccess: { realm: ExecutionRealm; next: "isolated" | "pending_approval" }[];
}

export function revocationView(grant: GrantSurface): RevocationView {
  const serving =
    grant.state === "revoked" || grant.state === "retired" ? [] : effectiveKeys(grant);
  const kept = new Set(serving);
  const withdrawn = grant.keys.filter((key) => !kept.has(key));
  const registrations: string[] = [];
  const capabilities: string[] = [];
  for (const key of withdrawn) {
    const kind = classifyKey(key).kind;
    if (kind === "registration") registrations.push(key);
    else if (kind === "capability") capabilities.push(key);
  }
  return {
    state: grant.state,
    generation: grant.generation,
    withdrawn,
    serving,
    registrations,
    capabilities,
    fullAccess: revokedRealms(grant).map((realm) => ({
      realm,
      next: realmAfterRevocation(grant, realm),
    })),
  };
}

/** A revision's grant state as one lease caches it. */
export interface LeaseState {
  readonly hostNoIsolation?: true;
  status: "no_grant" | RevisionGrantState;
  generation?: number;
  /** Grant keys that no longer serve: revoked or retired, every key once the grant is revoked. */
  refused: ReadonlySet<string>;
  /** The keys the grant serves (reviewed, neither revoked nor retired); empty without a grant. */
  serving: ReadonlySet<string>;
  /** Realms the grant reviewed whose full access no longer serves. */
  realmsRevoked: readonly ExecutionRealm[];
}

export const NO_GRANT: LeaseState = {
  status: "no_grant",
  refused: new Set(),
  serving: new Set(),
  realmsRevoked: [],
};

/**
 * The lease state of a revision's newest grant generation. A retired grant is not a revocation
 * (its revision was superseded; admission of a superseded revision belongs to the enforcing
 * cutover), so it refuses nothing here.
 */
export function leaseStateOf(grant: GrantSurface | undefined): LeaseState {
  if (!grant) return NO_GRANT;
  if (grant.state === "retired") {
    // what the superseded generation still served: never a key it had revoked or retired
    const serving = new Set(effectiveKeys(grant));
    return {
      status: "retired",
      generation: grant.generation,
      refused: new Set(grant.keys.filter((key) => !serving.has(key))),
      serving,
      realmsRevoked: [],
    };
  }
  const serving = new Set(grant.state === "revoked" ? [] : effectiveKeys(grant));
  const realmsRevoked = revokedRealms(grant);
  // Device host services run outside the sandbox. Withdraw their handlers with the realm.
  if (realmsRevoked.includes("device")) {
    for (const key of serving) if (key.startsWith(DEVICE_HOST_KEY_PREFIX)) serving.delete(key);
  }
  return {
    status: grant.state,
    ...(grant.state !== "revoked" &&
      effectiveRealms(grant).server?.includes("host.no-isolation") && {
        hostNoIsolation: true as const,
      }),
    generation: grant.generation,
    refused: new Set(grant.keys.filter((key) => !serving.has(key))),
    serving,
    realmsRevoked,
  };
}

/** A grant is behind the state: a retired one too (it still serves its effective keys). */
export const hasGrant = (state: LeaseState | undefined): boolean =>
  state !== undefined && state.status !== "no_grant";

/** Restoring `key` needs a new setup: its refusal disposed what setup made. */
export function restoreNeedsSetup(key: string): boolean {
  return (
    classifyKey(key).kind !== "capability" ||
    key === "permissions.bus" ||
    key === "permissions.queue" ||
    key.startsWith(DEVICE_HOST_KEY_PREFIX)
  );
}

/**
 * The enforcing decision for one key under a confirmed lease state: refused when the grant no
 * longer serves it, when the whole grant is revoked, or when an in-process generation lost its
 * server full access. Keys the grant never reviewed are not revocation's to refuse.
 */
export function leaseAllows(state: LeaseState, key: string, inProcess: boolean): boolean {
  if (inProcess && state.realmsRevoked.includes("server")) return false;
  if (state.refused.has(key)) return false;
  // a key a revocation can withdraw serves only when the grant serves it: never a key the grant
  // never had, and nothing without a grant (an admitted revision always has one)
  return classifyKey(key).kind === "unenforced" || state.serving.has(key);
}
