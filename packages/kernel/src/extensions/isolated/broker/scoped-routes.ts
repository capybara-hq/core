import type { ArkEndpointPage } from "@capybara-hq/plugin-sdk";
import { isConnectorReference } from "../../../tools/connector-references.js";
import { CONNECTOR_CALLBACK_METHOD } from "../codecs/connector.js";
import { pullPreview } from "../codecs/file-preview.js";
import { pullPolicy } from "../codecs/hooks.js";
import { consumeIdentityExchange } from "../codecs/identity-source.js";
import type { CodecScope } from "../codecs/index.js";
import type { Invocation } from "../lanes.js";
import { dispatchStorageStep } from "../object-store-broker.js";
import type { Handles } from "./handles.js";
import type { BrokerLogger } from "./logging.js";
import type { NetBroker } from "./net.js";
import { LOG_METHODS, parseNetOptions, refuse } from "./primitives.js";
import type { SecretBroker } from "./secrets.js";
import { type BrokerOptions, UNHANDLED } from "./types.js";

const CODEC_BOUNDED_NET_METHODS = new Set(["net.fetch", "net.websocket", "net.upgrade"]);

export interface ScopedRouter {
  dispatchPreConfig(
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
  ): unknown;
  validateCredentialConfig(
    scope: Invocation,
    org: string | undefined,
    requester: CodecScope | undefined,
  ): boolean;
  dispatchPostConfig(
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
    platformListing: boolean,
  ): unknown;
  dispatchNonOrg(
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): unknown;
}

export interface ScopedRouterDeps {
  options: BrokerOptions;
  readers: Handles;
  logger: BrokerLogger;
  secrets: SecretBroker;
  netBroker: NetBroker;
  isCurrent: (signal: AbortSignal) => boolean;
}

export function createScopedRouter({
  options,
  readers,
  logger,
  secrets,
  netBroker,
  isCurrent,
}: ScopedRouterDeps): ScopedRouter {
  const { ctx } = options;
  // Setup checks have no codec. Bound signed calls in both lanes to the Ark listing
  // loop's 50 pages, independently of any broader codec network budget.
  const arkPages = new WeakMap<Invocation, { count: number; busy: boolean }>();

  const writeCodecSink = (args: unknown[], org: string | undefined, scope: Invocation): null => {
    const sink = scope.codec?.sink;
    if (!sink || args.length !== 1 || scope.codec?.signal.aborted) return refuse();
    const overloaded = sink.overloaded;
    try {
      sink.write(args[0]);
    } catch (error) {
      // once per sink: the replica's budget for codec results is spent (#1862 review L1)
      if (!overloaded && sink.overloaded) {
        ctx.log.warn("isolated codec result sink budget exhausted", {
          plugin: options.plugin,
          orgId: org,
        });
      }
      throw error;
    }
    return null;
  };

  const dispatchPreConfig = (
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
  ): unknown => {
    // an HTTP route invocation's body, written response and socket (plan task 3.2b): only on
    // the invocation the kernel opened for that request
    if (name.startsWith("target.")) {
      if (!scope.target || !requester || scope.mode !== "org" || !org || requester.orgId !== org) {
        return refuse();
      }
      return scope.target.callback(name, args, requester, ctx.conversations, signal);
    }
    if (name.startsWith("http.")) {
      if (!scope.http) return refuse();
      return scope.http.dispatch(name, args, signal);
    }
    // a codec invocation's result larger than a frame (plan task 3.2e): one chunk at a time
    // into its bounded sink; only while the invocation lives
    if (name === "codec.write") {
      return writeCodecSink(args, org, scope);
    }
    // a codec invocation's bound on the extension's requests (each redirect hop is one): past
    // it, refused; logged with closed fields only, never the URL
    if (CODEC_BOUNDED_NET_METHODS.has(name) && scope.codec && !scope.codec.takeNetFetch()) {
      ctx.log.warn("isolated codec call exceeded its network request bound", {
        plugin: options.plugin,
        orgId: org,
        hops: scope.codec.netFetchCount.count,
      });
      return refuse();
    }
    return UNHANDLED;
  };

  const validateCredentialConfig = (
    scope: Invocation,
    org: string | undefined,
    requester: CodecScope | undefined,
  ): boolean => {
    const config = scope.credentialConfig;
    if (!config || !("scope" in config)) return false;
    if (
      !requester ||
      !scope.codec?.accepts(requester) ||
      scope.providerProbe ||
      requester.mode !== scope.mode ||
      requester.orgId !== org
    ) {
      return refuse();
    }
    if (config.scope === "org") {
      if (scope.mode !== "org" || org !== config.orgId) return refuse();
      return false;
    }
    if (
      scope.mode !== "deployment" ||
      org !== undefined ||
      config.operation !== "model-provider.listModels" ||
      config.source !== "platform"
    ) {
      return refuse();
    }
    return config.scope === "platform";
  };

  const listArkEndpoints = async (args: unknown[], scope: Invocation) => {
    const budget = arkPages.get(scope) ?? { count: 0, busy: false };
    if (
      !scope.arkDiscovery ||
      args.length !== 1 ||
      budget.busy ||
      budget.count >= 50 ||
      (scope.mode !== "setupCheck" &&
        (scope.model?.method !== "model.listModels" || !scope.codec)) ||
      (scope.codec && !scope.codec.takeNetFetch())
    ) {
      return refuse();
    }
    budget.count++;
    budget.busy = true;
    arkPages.set(scope, budget);
    try {
      return await scope.arkDiscovery.listEndpoints(args[0] as ArkEndpointPage);
    } finally {
      budget.busy = false;
    }
  };

  const dispatchPlatformListing = (
    name: string,
    args: unknown[],
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
  ): unknown => {
    if (name === "net.fetch") {
      const opts = parseNetOptions(args[2]);
      if (
        args.length !== 3 ||
        opts.orgId !== undefined ||
        !opts.secretRef ||
        isConnectorReference(opts.secretRef)
      ) {
        return refuse();
      }
      return netBroker.fetch(
        args[0],
        args[1],
        undefined,
        signal,
        scope,
        opts.secretRef,
        requester,
        opts.idleTimeoutMs,
      );
    }
    if (name === "net.read") return netBroker.readNet(args, undefined, scope);
    if (name === "net.close") return readers.close(scope, args[0]);
    return UNHANDLED;
  };

  const dispatchPointCallback = (
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
  ): unknown => {
    if (name === "objectStore.step") {
      if (!scope.codec || !requester || scope.mode !== "deployment" || org !== undefined) {
        return refuse();
      }
      return dispatchStorageStep(scope.codec, requester, args, signal);
    }
    if (name === "push.deliver") {
      if (
        !options.pushBroker ||
        args.length !== 2 ||
        !scope.codec ||
        !requester ||
        scope.mode !== "deployment" ||
        scope.role !== "worker" ||
        org !== undefined
      ) {
        return refuse();
      }
      return options.pushBroker.deliver(scope.codec, requester, args[0], args[1], signal);
    }
    if (name === CONNECTOR_CALLBACK_METHOD) {
      // a kernel-issued session callback, accepted only as a broker call of the session call
      // the invocation is (its scope carries the call); anything else is refused
      if (
        scope.mode !== "org" ||
        org === undefined ||
        !scope.connector ||
        scope.providerProbe ||
        args.length < 1 ||
        args.length > 2
      ) {
        return refuse();
      }
      return scope.connector.callback(args[0], args[1], signal);
    }
    if (name === "policy.read") {
      if (args.length !== 1) return refuse();
      return pullPolicy(args[0], scope.codec, requester);
    }
    if (name === "preview.read") {
      if (args.length !== 1 || scope.mode !== "org") return refuse();
      return pullPreview(args[0], scope.codec, requester, signal);
    }
    return UNHANDLED;
  };

  const dispatchPostConfig = (
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
    platformListing: boolean,
  ): unknown => {
    if (name === "ark.listEndpoints") return listArkEndpoints(args, scope);
    if (name === "net.upload" || name === "net.chunk" || name === "net.discard") {
      return netBroker.handleModelUpload(name, args, scope, requester);
    }
    if (platformListing) {
      const listing = dispatchPlatformListing(name, args, scope, signal, requester);
      if (listing !== UNHANDLED) return listing;
    }
    if (name === "secrets.configReference") {
      return secrets.issueConfigReference(args, org, scope, signal, requester, platformListing);
    }
    return dispatchPointCallback(name, args, org, scope, signal, requester);
  };

  const exchangeIdentity = async (
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ) => {
    if (args.length !== 1 || org !== undefined || scope.mode !== "deployment" || !scope.codec) {
      return refuse();
    }
    const operation = consumeIdentityExchange(scope.codec, args[0]);
    // abort-any(rare): once per identity exchange (an SSO login)
    const result = await operation.run(AbortSignal.any([signal, scope.codec.signal]));
    if (!isCurrent(signal)) return refuse();
    return result;
  };

  const probeIdentityPolicy = async (
    args: unknown[],
    org: string | undefined,
    signal: AbortSignal,
  ) => {
    if (args.length !== 0 || org !== undefined || !options.identityProbe) return refuse();
    const result = await options.identityProbe(signal);
    if (!isCurrent(signal)) return refuse();
    return result;
  };

  const probeSetupUrl = async (
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ) => {
    if (name !== "net.probe" || args.length !== 1) return refuse();
    const result = await netBroker.fetch(
      args[0],
      { method: "HEAD", headers: [] },
      org,
      signal,
      scope,
    );
    await result.body?.cancel();
    return { status: result.status };
  };

  const dispatchNonOrg = (
    name: string,
    args: unknown[],
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): unknown => {
    if (scope.providerProbe && !Object.hasOwn(LOG_METHODS, name)) return refuse();
    if (Object.hasOwn(LOG_METHODS, name)) {
      logger.handleLog(name, args, scope);
      return undefined;
    }
    if (name === "net.exchangeIdentity") return exchangeIdentity(args, org, scope, signal);
    if (scope.mode === "setupCheck" && name === "net.probeIdentityPolicy") {
      return probeIdentityPolicy(args, org, signal);
    }
    if (scope.mode === "setupCheck") return probeSetupUrl(name, args, org, scope, signal);
    return UNHANDLED;
  };

  return { dispatchPreConfig, validateCredentialConfig, dispatchPostConfig, dispatchNonOrg };
}
