import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import { dispatchChannelCall } from "./broker/channel.js";
import { Handles } from "./broker/handles.js";
import { createBrokerLogger } from "./broker/logging.js";
import { createNetBroker } from "./broker/net.js";
import { createOrgDispatch } from "./broker/org-dispatch.js";
import {
  ACKNOWLEDGED_WRITES,
  kvWriteOptions,
  REDIS_METHODS,
  refuse,
  string,
} from "./broker/primitives.js";
import { createScopedRouter } from "./broker/scoped-routes.js";
import { createSecretBroker } from "./broker/secrets.js";
import {
  type BrokerOptions,
  type Dispatch,
  type IsolatedBroker,
  UNHANDLED,
} from "./broker/types.js";
import type { CodecScope } from "./codecs/index.js";
import { deviceCallback, dispatchDeviceStep } from "./device-provider-broker.js";
import {
  isolationNetFetchDiagnostics,
  isolationRedisDiagnostics,
  redisCallContext,
  tracedNetFetch,
} from "./diagnostics.js";
import type { BrokerCall, Invocation } from "./lanes.js";

export type { BrokerOptions, IsolatedBroker } from "./broker/types.js";

function incrementIsolatedKv(ctx: KernelExtensionContext, [key, opts]: unknown[], org: string) {
  return ctx.kv.incr(`${org}:${string(key)}`, kvWriteOptions.parse(opts));
}

function invokeOrgDispatch(
  dispatch: Record<string, Dispatch>,
  name: string,
  args: unknown[],
  org: string,
  scope: Invocation,
  signal: AbortSignal,
  requester: CodecScope | undefined,
): unknown {
  const callId = scope.diagnosticCallId;
  // Diagnostics only (#1519): Redis commands of a traced callback carry its call id.
  if (callId !== undefined && REDIS_METHODS.has(name) && isolationRedisDiagnostics.hasSubscribers) {
    return redisCallContext.run(callId, () =>
      dispatch[name]?.(args, org, scope, signal, requester),
    );
  }
  // Diagnostics only (#1519): the stages of a traced call's upstream fetch.
  // An untraced fetch takes the plain path below: no closure, no extra await.
  if (callId !== undefined && name === "net.fetch" && isolationNetFetchDiagnostics.hasSubscribers) {
    return tracedNetFetch(callId, async () =>
      dispatch[name]?.(args, org, scope, signal, requester),
    );
  }
  return dispatch[name]?.(args, org, scope, signal, requester);
}

export function createIsolatedBroker(options: BrokerOptions): IsolatedBroker {
  const { ctx, observer } = options;
  const isCurrent = (signal: AbortSignal) => !signal.aborted && options.current();
  const readers = new Handles(observer);
  const leases = new Handles();
  const uploads = new Handles(observer);
  const logger = createBrokerLogger(options);
  const secrets = createSecretBroker({ options, isCurrent, protect: logger.protect });
  const netBroker = createNetBroker({
    options,
    readers,
    secrets,
    isCurrent,
    protect: logger.protect,
  });
  const dispatch = createOrgDispatch({
    options,
    readers,
    leases,
    uploads,
    secrets,
    netBroker,
    isCurrent,
    incrementKv: (args, org) => incrementIsolatedKv(ctx, args, org),
  });
  const scopedRouter = createScopedRouter({
    options,
    readers,
    logger,
    secrets,
    netBroker,
    isCurrent,
  });

  const brokerCall: BrokerCall = async (method, args, scope, signal, requester) => {
    if (scope.localRead) {
      if (method !== "broker.codec.write" || !requester || !scope.codec?.accepts(requester))
        return refuse();
      scope.localRead();
    }
    if (deviceCallback(method, scope)) {
      return dispatchDeviceStep(method, args, scope, signal, requester, options);
    }
    if (
      signal.aborted ||
      scope.signal?.aborted ||
      scope.authoritySignal?.aborted ||
      args.length > 4 ||
      !method.startsWith("broker.")
    ) {
      return refuse();
    }
    const org = scope.orgId;
    const name = method.slice("broker.".length);
    // The registry cannot publish this generation before its first ListObjects succeeds.
    // Only the host-bound probe may cross that barrier. The ordinary handle, operation,
    // lane and grant checks still run in dispatchStorageStep before and after the read.
    const admitted = () =>
      isCurrent(signal) ||
      (!signal.aborted &&
        name === "objectStore.step" &&
        args[1] === "list" &&
        scope.mode === "deployment" &&
        org === undefined &&
        scope.storageProbe?.() === true);

    const run = (): Promise<unknown> => {
      if (!admitted()) return refuse();
      const channelResult = dispatchChannelCall(name, args, org, scope, signal, requester, readers);
      if (channelResult !== UNHANDLED) return Promise.resolve(channelResult);
      const preConfigResult = scopedRouter.dispatchPreConfig(
        name,
        args,
        org,
        scope,
        signal,
        requester,
      );
      if (preConfigResult !== UNHANDLED) return Promise.resolve(preConfigResult);
      const platformListing = scopedRouter.validateCredentialConfig(scope, org, requester);
      const postConfigResult = scopedRouter.dispatchPostConfig(
        name,
        args,
        org,
        scope,
        signal,
        requester,
        platformListing,
      );
      if (postConfigResult !== UNHANDLED) return Promise.resolve(postConfigResult);
      const nonOrgResult = scopedRouter.dispatchNonOrg(name, args, org, scope, signal);
      if (nonOrgResult !== UNHANDLED) return Promise.resolve(nonOrgResult);
      if (scope.mode !== "org" || org === undefined || !Object.hasOwn(dispatch, name)) {
        return refuse();
      }
      return Promise.resolve(
        invokeOrgDispatch(dispatch, name, args, org, scope, signal, requester),
      );
    };

    const dispatchCall = (): Promise<unknown> => {
      const config = scope.credentialConfig;
      if (
        !ctx.modelGateway ||
        !config ||
        !("scope" in config) ||
        (name !== "net.fetch" && name !== "secrets.configReference")
      ) {
        return run();
      }
      return ctx.modelGateway.guard(config, name === "net.fetch" ? args[0] : undefined, run);
    };

    const result = await (org === undefined
      ? asPlatform("Dispatch an isolated deployment callback", dispatchCall)
      : withOrgScope(org, dispatchCall));
    if (name === "net.fetch" || name === "channel.request") {
      return netBroker.formatFetchResponse(result as Response, scope, signal);
    }
    // The scope was checked before dispatch. Reporting a completed write as refused can cause
    // the caller to repeat it. Reads and live handles still require current authority.
    if (!ACKNOWLEDGED_WRITES.has(name) && !admitted()) return refuse();
    return result;
  };

  return Object.assign(brokerCall, { childLogText: logger.childLogText });
}
