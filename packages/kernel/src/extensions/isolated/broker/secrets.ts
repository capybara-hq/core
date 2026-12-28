import { randomBytes } from "node:crypto";
import {
  injectedValues,
  type KernelNetCredential,
  type KernelNetInjection,
} from "../../../ctx/net.js";
import type { CodecScope } from "../codecs/index.js";
import type { Invocation } from "../lanes.js";
import {
  callLabels,
  own,
  refuse,
  SECRET_REFERENCE_TTL_MS,
  SECRET_REFS_PER_INVOCATION,
  scopedSecretName,
  secretUse,
  secretValue,
  workspaceRefusalLogger,
} from "./primitives.js";
import type { BrokerOptions, IssuedSecret } from "./types.js";

export interface SecretBroker {
  issueSecret(
    args: unknown[],
    org: string,
    scope: Invocation,
    signal: AbortSignal,
  ): Promise<string>;
  claimSecret(
    id: string,
    origin: string,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): KernelNetCredential;
  claimConnector(
    ref: string,
    url: URL,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): KernelNetInjection;
  getSecret(
    args: unknown[],
    org: string,
    scope: Invocation,
    signal: AbortSignal,
  ): Promise<string | null>;
  setSecret(args: unknown[], org: string, scope: Invocation): Promise<void>;
  issueConfigReference(
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
    platformListing: boolean,
  ): Promise<unknown>;
}

export interface SecretBrokerDeps {
  options: BrokerOptions;
  isCurrent: (signal: AbortSignal) => boolean;
  protect: (scope: Invocation, value: string) => void;
}

export function createSecretBroker({
  options,
  isCurrent,
  protect,
}: SecretBrokerDeps): SecretBroker {
  const { ctx, observer } = options;
  const now = options.secretClock ?? (() => performance.now());
  const workspaceRefused = workspaceRefusalLogger(options);
  const references = new WeakMap<Invocation, Map<string, IssuedSecret>>();

  const custody = () => {
    if (
      options.revision === undefined ||
      ctx.scopedSecrets === undefined ||
      ctx.scopedSecrets.namespace !== options.plugin
    ) {
      return refuse();
    }
    return { store: ctx.scopedSecrets, revision: options.revision };
  };

  const issueSecret = async (
    args: unknown[],
    org: string,
    scope: Invocation,
    signal: AbortSignal,
  ) => {
    if (args.length !== 2) return refuse();
    const name = scopedSecretName.parse(args[0]);
    const use = secretUse.parse(args[1]);
    const { store, revision } = custody();
    const authorized = await store.checkReference(org, name, use).catch(() => refuse());
    if (!isCurrent(signal) || scope.signal?.aborted || authorized.aborted) return refuse();
    let issued = references.get(scope);
    if (issued === undefined) {
      issued = new Map();
      references.set(scope, issued);
      scope.cleanup?.add(() => {
        references.delete(scope);
        return undefined;
      });
    }
    const time = now();
    for (const [id, entry] of issued) {
      if (entry.expiresAt <= time) issued.delete(id);
    }
    if (issued.size >= SECRET_REFS_PER_INVOCATION) return refuse();
    const id = randomBytes(24).toString("base64url");
    issued.set(id, {
      ...use,
      revision,
      namespace: store.namespace,
      org,
      name,
      expiresAt: time + SECRET_REFERENCE_TTL_MS,
    });
    protect(scope, id);
    return id;
  };

  const claimSecret = (
    id: string,
    origin: string,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): KernelNetCredential => {
    const issued = references.get(scope);
    const ref = issued?.get(id);
    if (!ref || org === undefined) return refuse();
    // Claim synchronously. Parallel RPCs cannot both get as far as a custody read.
    issued?.delete(id);
    const { store, revision } = custody();
    const ensureCurrent = () => {
      if (
        ref.revision !== revision ||
        ref.namespace !== store.namespace ||
        ref.org !== org ||
        scope.orgId !== org ||
        ref.origin !== origin ||
        ref.expiresAt <= now() ||
        !isCurrent(signal) ||
        scope.signal?.aborted
      ) {
        return refuse();
      }
    };
    ensureCurrent();
    return {
      origin,
      authorityKey: ref.name,
      async resolve() {
        ensureCurrent();
        const value = await store.readReference(org, ref.name, ref).catch(() => refuse());
        if (value === null) return refuse();
        const authorized = await store.checkReference(org, ref.name, ref).catch(() => refuse());
        ensureCurrent();
        if (authorized.aborted) return refuse();
        protect(scope, value);
        return {
          value,
          authoritySignal: authorized,
          // the request follows these until it ends and stops at the reference's expiry
          sources: [authorized, signal, ...(scope.signal === undefined ? [] : [scope.signal])],
          timeoutMs: Math.max(0, Math.floor(ref.expiresAt - now())),
        };
      },
    };
  };

  /**
   * A connector credential reference, claimed for this revision's extension and the invocation's
   * org; `ctx.net` checks the origin, protocol and headers again and attaches the credential.
   */
  const claimConnector = (
    ref: string,
    url: URL,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): KernelNetInjection => {
    const connectorRefs = options.connectorReferences;
    if (
      connectorRefs === undefined ||
      org === undefined ||
      scope.orgId !== org ||
      !isCurrent(signal) ||
      scope.signal?.aborted ||
      // defense in depth: a reference is claimed only by a call of the session that was issued it
      // (the boundary between sessions is still the org's lane: one child serves them all)
      !scope.connector?.owns(ref)
    ) {
      return refuse();
    }
    let claimed: ReturnType<typeof connectorRefs.claim>;
    try {
      claimed = connectorRefs.claim({ plugin: options.plugin, orgId: org, ref, url: url.href });
    } catch {
      return refuse();
    }
    // the child never sees these; a log line it sends that contains one is redacted all the same
    for (const value of injectedValues(claimed.injection)) protect(scope, value);
    let logged = false;
    return {
      kind: "injection",
      injection: claimed.injection,
      origins: claimed.origins,
      ...(claimed.observe && { observe: claimed.observe }),
      sources: [claimed.signal, signal, ...(scope.signal === undefined ? [] : [scope.signal])],
      rewritten: () => {
        observer?.credentialResponseRewrite(callLabels(scope));
        if (!logged) {
          logged = true;
          ctx.log.warn("Broker removed a reflected credential from an outbound response");
        }
      },
    };
  };

  const getSecret = async (
    args: unknown[],
    org: string,
    scope: Invocation,
    signal: AbortSignal,
  ) => {
    if (args.length !== 2) return refuse();
    own(org, args[0]);
    const name = scopedSecretName.parse(args[1]);
    const { store } = custody();
    const value = await store.readRaw(org, name).catch(() => refuse());
    if (scope.signal?.aborted || !isCurrent(signal)) return refuse();
    if (value !== null) protect(scope, value);
    return value;
  };

  const setSecret = async (args: unknown[], org: string, scope: Invocation) => {
    if (args.length !== 3) return refuse();
    own(org, args[0]);
    const name = scopedSecretName.parse(args[1]);
    const value = secretValue.parse(args[2]);
    protect(scope, value);
    const { store } = custody();
    return store.write(org, name, value).catch(() => refuse());
  };

  const issueConfigReference = async (
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
    platformListing: boolean,
  ) => {
    if (
      args.length !== 1 ||
      (!platformListing && (org === undefined || scope.mode !== "org")) ||
      scope.providerProbe ||
      !requester ||
      !scope.codec ||
      !scope.credentialConfig ||
      !options.credentials
    ) {
      return refuse();
    }
    if (ctx.modelGateway && "scope" in scope.credentialConfig) {
      if (!scope.model) return refuse();
      await ctx.modelGateway.beforeIssue(scope.credentialConfig, args[0], scope.model.confirm);
    }
    return options.credentials.issue(
      args[0],
      scope.credentialConfig,
      scope.codec,
      org,
      signal,
      workspaceRefused(org),
    );
  };

  return {
    issueSecret,
    claimSecret,
    claimConnector,
    getSecret,
    setSecret,
    issueConfigReference,
  };
}
