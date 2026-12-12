import { randomBytes } from "node:crypto";
import {
  type Connector,
  type ConnectorCredential,
  connectorEndpointJsonSchema,
  credentialOriginFields,
  credentialOrigins,
  type Logger,
  type SecretReference,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import { Injectable, Module } from "@nestjs/common";
import type { AuthInjection } from "./credentials.js";

/**
 * Connector credential references (plan task 3.2d): connector code never holds a token or key.
 * `ConnectorOpenArgs.auth()` returns a one-use reference this registry issued; the connector passes
 * it to `ctx.net.fetch(url, init, { orgId, secretRef })`, and `ctx.net` (in process) or the isolated
 * broker claims it here and attaches the credential on the kernel side (`ctx/net.ts`).
 *
 * Process-local state, by design: a reference belongs to one in-flight kernel operation (a tool
 * call, a tools listing, a content request) on this replica, and the request that claims it is made
 * by that operation's connector session on the same replica (in process, or through this replica's
 * isolated broker). Nothing else ever reads it, and nothing survives the operation: a reference dies
 * when it is claimed, when the operation's signal aborts, and at its expiry (at most
 * {@link CONNECTOR_REFERENCE_MAX_TTL_MS}). A reference is 256 random bits; it is never logged.
 */

/** The prefix that tells a connector reference from a 2.3g named secret reference. */
export const CONNECTOR_REFERENCE_PREFIX = "ccr_";

/** The longest a reference stays claimable (the operation's deadline is usually shorter). */
export const CONNECTOR_REFERENCE_MAX_TTL_MS = 60_000;

/** Unclaimed references one operation may hold at once (a connector claims each right away). */
export const CONNECTOR_REFERENCES_PER_OPERATION = 256;

const REFERENCE_RE = /^ccr_[A-Za-z0-9_-]{43}$/;

/** Whether a value has the shape of a connector reference (it may still be unknown or used). */
export function isConnectorReference(value: unknown): value is string {
  return typeof value === "string" && REFERENCE_RE.test(value);
}

/** The one refusal of a claim: never says which check failed, never carries the reference. */
export const CONNECTOR_REFERENCE_UNAVAILABLE = "The request secret reference is unavailable";

const unavailable = (): never => {
  throw new Error(CONNECTOR_REFERENCE_UNAVAILABLE);
};

/** What a claim hands the kernel's request path. */
export interface ClaimedConnectorCredential {
  injection: AuthInjection;
  /** The exact origins (`URL.origin`) the credential may be sent to. */
  origins: readonly string[];
  /** The operation the reference belonged to: the request follows it. */
  signal: AbortSignal;
  /** Told the status of the credentialed response (the issuer watches for a 401). */
  observe?(status: number): void;
}

interface Issued {
  plugin: string;
  orgId: string;
  injection: AuthInjection;
  origins: readonly string[];
  signal: AbortSignal;
  /** On the monotonic clock (`performance.now()`): a wall-clock change never stretches it. */
  expiresAt: number;
  observe?(status: number): void;
}

interface Operation {
  refs: Set<string>;
  onAbort: () => void;
}

@Injectable()
export class ConnectorReferences {
  private readonly live = new Map<string, Issued>();
  private readonly operations = new WeakMap<AbortSignal, Operation>();

  /** Issues a one-use reference to `injection`, bound to the plugin, org, origins and operation. */
  issue(args: {
    plugin: string;
    orgId: string;
    injection: AuthInjection;
    origins: readonly string[];
    signal: AbortSignal;
    ttlMs: number;
    observe?(status: number): void;
  }): SecretReference {
    const { plugin, orgId, injection, signal } = args;
    const origins = [...new Set(args.origins)];
    if (
      plugin === "" ||
      orgId === "" ||
      origins.length === 0 ||
      signal.aborted ||
      !Number.isFinite(args.ttlMs) ||
      args.ttlMs <= 0
    ) {
      return unavailable();
    }
    const now = performance.now();
    this.prune(now);
    let operation = this.operations.get(signal);
    if (operation === undefined) {
      const refs = new Set<string>();
      const onAbort = () => {
        for (const ref of refs) this.live.delete(ref);
        refs.clear();
        this.operations.delete(signal);
      };
      operation = { refs, onAbort };
      this.operations.set(signal, operation);
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (operation.refs.size >= CONNECTOR_REFERENCES_PER_OPERATION) return unavailable();
    const ref = `${CONNECTOR_REFERENCE_PREFIX}${randomBytes(32).toString("base64url")}`;
    this.live.set(ref, {
      plugin,
      orgId,
      injection,
      origins,
      signal,
      expiresAt: now + Math.min(args.ttlMs, CONNECTOR_REFERENCE_MAX_TTL_MS),
      ...(args.observe && { observe: args.observe }),
    });
    operation.refs.add(ref);
    return ref as SecretReference;
  }

  /**
   * Claims a reference for a request to `url` by `plugin` in `orgId`: the reference is spent
   * whatever the outcome, and the claim is refused (one generic error) when it is unknown, used,
   * expired or its operation ended, when another plugin or org presents it, or when the URL's
   * origin is not exactly one of its origins (scheme, host and port; no suffix or subdomain match).
   */
  claim(args: {
    plugin: string;
    orgId: string;
    ref: string;
    url: string;
  }): ClaimedConnectorCredential {
    if (!isConnectorReference(args.ref)) return unavailable();
    const issued = this.live.get(args.ref);
    if (issued === undefined) return unavailable();
    this.forget(args.ref, issued.signal);
    let origin: string;
    try {
      origin = new URL(args.url).origin;
    } catch {
      return unavailable();
    }
    if (
      issued.expiresAt <= performance.now() ||
      issued.signal.aborted ||
      issued.plugin !== args.plugin ||
      issued.orgId !== args.orgId ||
      !issued.origins.includes(origin)
    ) {
      return unavailable();
    }
    return {
      injection: issued.injection,
      origins: issued.origins,
      signal: issued.signal,
      ...(issued.observe && { observe: issued.observe }),
    };
  }

  /** Ends a reference unused: its operation is over (a no-op once claimed or expired). */
  revoke(ref: string): void {
    const issued = this.live.get(ref);
    if (issued !== undefined) this.forget(ref, issued.signal);
  }

  /** Tests only: the number of live references. */
  size(): number {
    this.prune(performance.now());
    return this.live.size;
  }

  private forget(ref: string, signal: AbortSignal): void {
    this.live.delete(ref);
    const operation = this.operations.get(signal);
    if (operation === undefined) return;
    operation.refs.delete(ref);
    if (operation.refs.size === 0) {
      signal.removeEventListener("abort", operation.onAbort);
      this.operations.delete(signal);
    }
  }

  private prune(now: number): void {
    for (const [ref, issued] of this.live) {
      if (issued.expiresAt <= now || issued.signal.aborted) this.forget(ref, issued.signal);
    }
  }
}

@Module({ providers: [ConnectorReferences], exports: [ConnectorReferences] })
export class ConnectorReferencesModule {}

type JsonSchema = Record<string, unknown>;

/**
 * Each connector's endpoint schema as JSON Schema, keyed by its zod `endpointSchema` object, built
 * once per schema. Keyed by the schema, not the connector: callers get the kernel's wrappers of a
 * provided connector (the provides gate's `Object.create` shell, the in-flight tracker's Proxy),
 * other objects than the one registered, which all hand out the same `endpointSchema`.
 */
const endpointSchemas = new WeakMap<object, JsonSchema>();

/**
 * Records the endpoint JSON Schema an isolated connector registered (plan task 3.2d): its kernel
 * adapter's zod schema is compiled from it and carries no credential-origin mark, so the credential
 * origins are read from the registered schema itself.
 */
export function registerConnectorEndpointJsonSchema(
  connector: Connector,
  schema: JsonSchema,
): void {
  endpointSchemas.set(connector.endpointSchema, schema);
}

function endpointJsonSchema(connector: Connector): JsonSchema {
  const key = connector.endpointSchema;
  if (typeof key !== "object" || key === null) return {};
  let schema = endpointSchemas.get(key);
  if (schema === undefined) {
    try {
      schema = connectorEndpointJsonSchema(key);
    } catch {
      // a schema that cannot be read declares no credential origin: credentials stay home
      schema = {};
    }
    endpointSchemas.set(key, schema);
  }
  return schema;
}

/**
 * The credential origins of a connection: the exact origins of the endpoint values in the fields
 * its connector marks with `credentialOrigin()`, read through the SDK's functions; `fields` names
 * the marked fields (for the error that says what to set).
 */
export function connectorCredentialOrigins(
  connector: Connector,
  endpoint: unknown,
): { origins: string[]; fields: string[] } {
  const schema = endpointJsonSchema(connector);
  return { origins: credentialOrigins(schema, endpoint), fields: credentialOriginFields(schema) };
}

/** The error of a connection whose credentials have nowhere they may be sent. */
export function noCredentialOriginMessage(fields: readonly string[]): string {
  return fields.length === 0
    ? "This connection has credentials but its connector declares no endpoint field that may receive them; ask an administrator to update the connector plugin."
    : `This connection has credentials but its endpoint sets no credential origin: set ${fields.join(" or ")}.`;
}

/**
 * `ConnectorOpenArgs.auth` and `onUnauthorized` for one kernel operation. `auth` reads the
 * credential through the caller's own `injection` (its caching, its record of what was injected
 * for result redaction) and hands the connector a one-use reference to it, never the value. A
 * connection that authenticates with nothing gets `{}`; one with credentials whose endpoint sets no
 * credential origin fails with a ToolError naming the fields to set.
 *
 * `onUnauthorized` runs the caller's `refresh` (the OAuth force refresh) at most once per operation,
 * and only after a reference this operation issued came back with a 401 on the kernel's request
 * path: connector code (an isolated child above all) cannot make the kernel refresh a credential at
 * will, so the "one onUnauthorized retry" rule holds on both tiers. A call without such a 401 does
 * nothing but log; a later one uses the credential as it stands.
 */
export function connectorAuth(args: {
  references: Pick<ConnectorReferences, "issue" | "revoke">;
  /** The connector extension's plugin name: only its `ctx.net` may claim the reference. */
  plugin: string;
  orgId: string;
  connector: Connector;
  endpoint: unknown;
  injection: () => Promise<AuthInjection>;
  /** The caller's refresh after a 401 (drops its cached injection, force-refreshes OAuth). */
  refresh: () => Promise<void>;
  log?: Pick<Logger, "warn">;
  /** The operation: its references die with it. */
  signal: AbortSignal;
  /** The operation's deadline from now (capped at {@link CONNECTOR_REFERENCE_MAX_TTL_MS}). */
  ttlMs: number;
}): ConnectorReferenceAuth {
  const issued = new Set<string>();
  let unauthorized = false;
  let refreshed = false;
  const observe = (status: number) => {
    if (status === 401) unauthorized = true;
  };
  const auth = async (): Promise<ConnectorCredential> => {
    const injection = await args.injection();
    if (
      Object.keys(injection.headers).length === 0 &&
      Object.keys(injection.query ?? {}).length === 0
    ) {
      return {};
    }
    const { origins, fields } = connectorCredentialOrigins(args.connector, args.endpoint);
    if (origins.length === 0) throw new ToolError(noCredentialOriginMessage(fields));
    const secretRef = args.references.issue({
      plugin: args.plugin,
      orgId: args.orgId,
      injection,
      origins,
      signal: args.signal,
      ttlMs: args.ttlMs,
      observe,
    });
    issued.add(secretRef);
    return { secretRef };
  };
  let warned = false;
  const onUnauthorized = async (): Promise<void> => {
    if (refreshed) return;
    if (!unauthorized) {
      // once per operation: a child calling it in a loop does not flood the log
      if (warned) return;
      warned = true;
      args.log?.warn("connector onUnauthorized without a 401 for its credential", {
        plugin: args.plugin,
        orgId: args.orgId,
      });
      return;
    }
    refreshed = true;
    await args.refresh();
  };
  return Object.assign(auth, {
    onUnauthorized,
    end: () => {
      for (const ref of issued) args.references.revoke(ref);
      issued.clear();
    },
  });
}

/**
 * {@link connectorAuth}'s `auth`; its `onUnauthorized` (the gated refresh); and `end()`: the
 * operation is over, so the references it issued and nobody claimed die now, not at their deadline
 * (the operation's signal may never abort).
 */
export type ConnectorReferenceAuth = (() => Promise<ConnectorCredential>) & {
  onUnauthorized(): Promise<void>;
  end(): void;
};
