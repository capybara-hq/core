import { isNetDeniedError } from "@capybara-hq/plugin-sdk";
import {
  credentialResponseSignals,
  type KernelNetCredential,
  type KernelNetInjection,
  releaseCredentialResponse,
} from "../../../ctx/net.js";
import { loggedHost } from "../../../devices/public-suffix.js";
import { type LinkedSignal, linkSignals } from "../../../linked-signal.js";
import { modelStreamTransportIdle } from "../../../net/idle-bound.js";
import { childSetsAuthority, dashScopeHeadersAllowed } from "../../../net/model-routes.js";
import { isConnectorReference } from "../../../tools/connector-references.js";
import type { CodecScope } from "../codecs/index.js";
import { inheritedOrgModel } from "../credential-broker.js";
import type { Invocation } from "../lanes.js";
import { ModelUpload } from "../model-upload.js";
import { NetHandle } from "../net-handle.js";
import { IsolatedRpcError, RpcByteChunk } from "../rpc.js";
import { createStreamReader, getNetHandle, type Handles, openReader } from "./handles.js";
import {
  bytes,
  callLabels,
  own,
  parseNetOptions,
  refuse,
  requestInit,
  string,
  upgradeOptions,
  websocketOptions,
  workspaceRefusalLogger,
} from "./primitives.js";
import type { SecretBroker } from "./secrets.js";
import type { BrokerOptions, Dispatch } from "./types.js";

export interface NetBroker {
  fetch(
    urlValue: unknown,
    initValue: unknown,
    org: string | undefined,
    signal: AbortSignal,
    scope: Invocation,
    secretRef?: string,
    requester?: CodecScope,
    stated?: number,
  ): Promise<Response>;
  readNet(args: unknown[], _org: string | undefined, scope: Invocation): Promise<unknown>;
  handleModelUpload(
    name: "net.upload" | "net.chunk" | "net.discard",
    args: unknown[],
    scope: Invocation,
    requester: CodecScope | undefined,
  ): string | null;
  formatFetchResponse(
    response: Response,
    scope: Invocation,
    signal: AbortSignal,
  ): {
    status: number;
    statusText: string;
    headers: [string, string][];
    stream?: string;
  };
  dispatchEntries: Record<string, Dispatch>;
}

export interface NetBrokerDeps {
  options: BrokerOptions;
  readers: Handles;
  secrets: SecretBroker;
  isCurrent: (signal: AbortSignal) => boolean;
  protect: (scope: Invocation, value: string) => void;
}

const MODEL_UPLOAD_OPERATIONS = new Set([
  "model-provider.stream",
  "model-provider.embed",
  "model-provider.generateImage",
]);

export function createNetBroker({
  options,
  readers,
  secrets,
  isCurrent,
  protect,
}: NetBrokerDeps): NetBroker {
  const { ctx, observer } = options;
  const workspaceRefused = workspaceRefusalLogger(options);
  // A model invocation may stage one large request. Polls keep their normal inline budget.
  const modelUploads = new WeakMap<Invocation, ModelUpload>();
  /** Invocations whose refused destination was logged: one warning each, never a flood. */
  const warnedDestinations = new WeakSet<Invocation>();

  /**
   * A request to a destination the revision may not reach: refused, logged once per invocation
   * with closed fields only (plugin, org, host; never the path, query or any endpoint value), and
   * reported to a connector call, which then fails with an actionable error. The child chose the
   * host: the log keeps its registrable domain and one subdomain label, at most 253 characters
   * (`loggedHost`), so subdomain labels carry no data into the log.
   */
  const refuseDestination = (url: URL, org: string | undefined, scope: Invocation): never => {
    scope.connector?.refused(url.hostname);
    if (!warnedDestinations.has(scope)) {
      warnedDestinations.add(scope);
      ctx.log.warn("Isolated extension request to an unapproved destination refused", {
        plugin: options.plugin,
        orgId: org,
        host: loggedHost(url.hostname),
      });
    }
    return refuse();
  };

  const resolveFetchCredential = (
    secretRef: string | undefined,
    url: URL,
    init: ReturnType<typeof requestInit.parse>,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
    requester: CodecScope | undefined,
    modelCall: boolean,
  ) => {
    let loggedRewrite = false;
    const connectorCredential =
      secretRef !== undefined && isConnectorReference(secretRef)
        ? secrets.claimConnector(secretRef, url, org, scope, signal)
        : undefined;
    const placement =
      secretRef !== undefined && connectorCredential === undefined && requester && scope.codec
        ? options.credentials?.claim(
            secretRef,
            url,
            init.method,
            scope.codec,
            requester,
            signal,
            (value) => protect(scope, value),
            () => {
              observer?.credentialResponseRewrite(callLabels(scope));
              if (!loggedRewrite) {
                loggedRewrite = true;
                ctx.log.warn("Broker removed a reflected credential from an outbound response");
              }
            },
            init.redirect,
            scope.model?.confirm,
            init.headers,
            workspaceRefused(org),
          )
        : undefined;
    // Placements already checked their row. No other credential kind passes DashScope headers.
    if (modelCall && !placement && !dashScopeHeadersAllowed(new Headers(init.headers))) {
      return refuse();
    }
    let credential: KernelNetCredential | KernelNetInjection | undefined;
    if (secretRef !== undefined) {
      credential =
        connectorCredential ??
        placement ??
        secrets.claimSecret(secretRef, url.origin, org, scope, signal);
    }
    return { placement, credential };
  };

  const takeStagedUpload = (
    init: ReturnType<typeof requestInit.parse>,
    scope: Invocation,
    requester: CodecScope | undefined,
  ) => {
    const staged = modelUploads.get(scope);
    if (
      init.upload &&
      (!requester || !staged || init.method !== "POST" || init.body !== undefined)
    ) {
      if (requester) staged?.discard(init.upload.id, requester);
      return refuse();
    }
    if (!init.upload || !requester) return undefined;
    return staged?.take(init.upload.id, requester, init.upload.size);
  };

  const prepareFetch = (
    urlValue: unknown,
    initValue: unknown,
    org: string | undefined,
    signal: AbortSignal,
    scope: Invocation,
    secretRef?: string,
    requester?: CodecScope,
    stated?: number,
  ) => {
    const requested = new URL(string(urlValue));
    // A model stream's fetch inherits the model's idle bound, behind its watchdog.
    let idleTimeoutMs = stated;
    if (idleTimeoutMs === undefined && scope.model?.idleMs !== undefined) {
      idleTimeoutMs = modelStreamTransportIdle(scope.model.idleMs);
    }
    const init = requestInit.parse(initValue);
    const config = scope.credentialConfig;
    const modelCall = Boolean(config && "scope" in config);
    if (modelCall && childSetsAuthority(init.headers)) return refuse();
    const gateway =
      config && "scope" in config
        ? ctx.modelGateway?.select(config, requested, init.method)
        : undefined;
    // URL parsing removes dot segments before the route matcher can see them.
    if (modelCall && (gateway || secretRef !== undefined) && requested.href !== urlValue) {
      return refuse();
    }
    const url = gateway?.url ?? requested;
    if (
      gateway &&
      (!scope.model || !org || (secretRef !== undefined && isConnectorReference(secretRef)))
    ) {
      return refuse();
    }
    const { placement, credential } = resolveFetchCredential(
      secretRef,
      url,
      init,
      org,
      scope,
      signal,
      requester,
      modelCall,
    );
    const upload = takeStagedUpload(init, scope, requester);
    return { url, init, config, gateway, placement, credential, upload, idleTimeoutMs };
  };

  const resolveFetchBody = (
    upload: ReturnType<typeof takeStagedUpload>,
    init: ReturnType<typeof requestInit.parse>,
    org: string | undefined,
  ): Uint8Array | undefined => {
    let body: Uint8Array | undefined = upload?.body;
    if (body === undefined && init.body !== undefined) {
      body = bytes(init.body);
    }
    if (body) observer?.netBytesOut(org, body.byteLength);
    return body;
  };

  const sendPreparedFetch = async (
    prepared: ReturnType<typeof prepareFetch>,
    request: RequestInit,
    org: string | undefined,
    scope: Invocation,
    secretRef: string | undefined,
    inherited: boolean,
    authorize: () => Promise<void>,
  ) => {
    const { url, config, gateway, placement, credential, idleTimeoutMs } = prepared;
    if (gateway) {
      if (!scope.model || (secretRef !== undefined && !placement)) return refuse();
      return await gateway.send(
        request,
        placement,
        scope.model.confirm,
        scope.authoritySignal,
        idleTimeoutMs,
        scope.model.routeEvidence,
      );
    }
    const imageResult =
      config?.operation === "model-provider.generateImage" && credential === undefined;
    const netOpts = {
      ...(org !== undefined && { orgId: org }),
      ...(org !== undefined && (inherited || imageResult) && { publicOnly: true as const }),
      ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
    };
    return await ctx.net.fetch(
      url.href,
      request,
      netOpts,
      // A platform setup probe must satisfy broker policy unless the host uses a live alias.
      org === undefined ? authorize : undefined,
      credential,
      scope.authoritySignal,
    );
  };

  const fetch = async (
    urlValue: unknown,
    initValue: unknown,
    org: string | undefined,
    signal: AbortSignal,
    scope: Invocation,
    secretRef?: string,
    requester?: CodecScope,
    stated?: number,
  ) => {
    const prepared = prepareFetch(
      urlValue,
      initValue,
      org,
      signal,
      scope,
      secretRef,
      requester,
      stated,
    );
    const { url, init, gateway, placement, upload } = prepared;
    const authorize = async () => {
      // a connector session call reaches its endpoint's origins (decided by the kernel from the
      // endpoint it opened the session with); only the destination: ctx.net's rules still apply
      const endpointOrigin = org !== undefined && scope.connector?.reaches(url) === true;
      if (!endpointOrigin && !placement?.workspaceOrigin && !(await options.network(url, org))) {
        if (!isCurrent(signal)) return refuse();
        return refuseDestination(url, org, scope);
      }
      if (!isCurrent(signal)) return refuse();
    };
    try {
      if (org !== undefined && !gateway) await authorize();
      const inherited = inheritedOrgModel(scope.credentialConfig);
      // Placed credentials recheck the same snapshot during resolution, after network authorization.
      if (inherited && !placement) {
        if (!scope.model) return refuse();
        await scope.model.confirm();
      }
      if (!isCurrent(signal)) return refuse();
      if (upload) scope.codec?.remainingMs();
      const body = resolveFetchBody(upload, init, org);
      const request: RequestInit = {
        method: init.method,
        headers: init.headers,
        redirect: init.redirect ?? "error",
        ...(body && { body }),
        signal,
      };
      return await sendPreparedFetch(
        prepared,
        request,
        org,
        scope,
        secretRef,
        inherited,
        authorize,
      );
    } catch (error) {
      // ctx.net refused it (a private address, plain http, a redirect): the child gets a refusal
      // it can tell apart from a kernel failure (a web fetch then fails as `unavailable`), a
      // connector call fails with the kernel's reason (#1884), and ctx.net has logged the reason
      // with closed fields (plugin, org, host, code). Any other error stays a failure.
      if (isNetDeniedError(error)) {
        scope.connector?.refused(error.host, error.message);
        throw new IsolatedRpcError("refused");
      }
      throw error;
    } finally {
      upload?.release();
    }
  };

  const prepareDial = (
    ws: boolean,
    raw: unknown,
    opts: unknown,
    org: string,
    scope: Invocation,
  ) => {
    if (
      !scope.cleanup ||
      !scope.signal ||
      scope.providerProbe ||
      scope.privateSearch ||
      scope.authoritySignal?.aborted
    ) {
      return refuse();
    }
    const url = new URL(string(raw));
    if (ws) {
      if (url.protocol !== "wss:" && url.protocol !== "ws:") return refuse();
      url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    } else if (!["http:", "https:"].includes(url.protocol)) {
      return refuse();
    }
    const parsed = (ws ? websocketOptions : upgradeOptions).safeParse(opts);
    if (!parsed.success) return refuse();
    own(org, parsed.data.orgId ?? org);
    return { url, parsed: parsed.data, scopeSignal: scope.signal };
  };

  const openWebsocket = async (
    raw: unknown,
    opts: unknown,
    common: {
      readonly orgId: string;
      readonly signal: AbortSignal;
      readonly headers: [string, string][];
      readonly redirect: "error" | "follow";
    },
    socket: NetHandle,
    scope: Invocation,
    signal: AbortSignal,
    link: LinkedSignal,
    id: string,
  ) => {
    if (!ctx.net.websocket) return refuse();
    const { protocols } = websocketOptions.parse(opts);
    const opened = await ctx.net.websocket(
      string(raw),
      { ...(protocols !== undefined && { protocols }), ...common },
      undefined,
      scope.authoritySignal,
    );
    socket.attach(opened);
    if (link.signal.aborted || !isCurrent(signal)) return refuse();
    return { id, url: opened.url, protocol: opened.protocol };
  };

  const openUpgrade = async (
    raw: unknown,
    opts: unknown,
    common: {
      readonly orgId: string;
      readonly signal: AbortSignal;
      readonly headers: [string, string][];
      readonly redirect: "error" | "follow";
    },
    socket: NetHandle,
    scope: Invocation,
    signal: AbortSignal,
    link: LinkedSignal,
    id: string,
  ) => {
    if (!ctx.net.upgrade) return refuse();
    const { body, ...init } = upgradeOptions.parse(opts);
    const result = await ctx.net.upgrade(
      string(raw),
      {
        protocol: init.protocol,
        method: init.method ?? "GET",
        ...common,
        ...(body !== undefined && { body: bytes(body) }),
      },
      undefined,
      scope.authoritySignal,
    );
    if (result.socket) socket.attach(result.socket);
    if (link.signal.aborted || !isCurrent(signal)) return refuse();
    if (!result.socket) await readers.close(scope, id);
    const negotiated =
      result.socket && result.headers.get("upgrade")?.toLowerCase() === init.protocol.toLowerCase();
    return {
      status: result.status,
      // Only return the negotiated protocol. Never project arbitrary peer metadata.
      headers: negotiated ? [["upgrade", init.protocol]] : [],
      ...(result.socket && { id }),
    };
  };

  const dial =
    (ws: boolean): Dispatch =>
    async ([raw, opts], org, scope, signal) => {
      const { url, parsed, scopeSignal } = prepareDial(ws, raw, opts, org, scope);
      const socket = new NetHandle();
      const link = linkSignals([signal, scopeSignal, scope.authoritySignal, socket.end.signal]);
      const id = readers.add(scope, socket, () => socket.release(), "net");
      try {
        if (!(await options.network(url, org)) || !isCurrent(signal) || link.signal.aborted) {
          return refuse();
        }
        const common = {
          orgId: org,
          signal: link.signal,
          headers: parsed.headers,
          redirect: parsed.redirect ?? "error",
        } as const;
        if (ws) {
          return await openWebsocket(raw, opts, common, socket, scope, signal, link, id);
        }
        return await openUpgrade(raw, opts, common, socket, scope, signal, link, id);
      } catch {
        await readers.close(scope, id);
        return refuse();
      }
    };

  const handleModelUpload = (
    name: "net.upload" | "net.chunk" | "net.discard",
    args: unknown[],
    scope: Invocation,
    requester: CodecScope | undefined,
  ): string | null => {
    const config = scope.credentialConfig;
    if (
      !config ||
      !("uploadBytes" in config) ||
      !MODEL_UPLOAD_OPERATIONS.has(config.operation) ||
      config.scope !== "org" ||
      !requester ||
      !scope.codec ||
      !options.modelUploadBudget
    ) {
      return refuse();
    }
    const upload = modelUploads.get(scope);
    if (name === "net.upload") {
      if (upload || args.length !== 0) return refuse();
      const opened = new ModelUpload(scope.codec, options.modelUploadBudget, config.uploadBytes);
      modelUploads.set(scope, opened);
      return opened.handle;
    }
    if (!upload) return refuse();
    if (name === "net.chunk" && args.length === 3) {
      upload.write(args[0], requester, args[1], args[2]);
    } else if (name === "net.discard" && args.length === 1) {
      upload.discard(args[0], requester);
    } else {
      return refuse();
    }
    return null;
  };

  const formatFetchResponse = (response: Response, scope: Invocation, signal: AbortSignal) => {
    const credentialLifetime = credentialResponseSignals.get(response);
    if (!isCurrent(signal) || scope.signal?.aborted || credentialLifetime?.aborted) {
      // The request was sent under a live grant. Acknowledge it without handing over its body
      // or potentially sensitive response headers after revocation.
      void response.body?.cancel().catch(() => {});
      releaseCredentialResponse(response);
      return { status: response.status, statusText: "", headers: [] as [string, string][] };
    }
    if (!response.body) releaseCredentialResponse(response);
    return {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers] as [string, string][],
      ...(response.body && {
        stream: openReader(readers, scope, response.body, "net", credentialLifetime, () =>
          releaseCredentialResponse(response),
        ),
      }),
    };
  };

  const readNet = createStreamReader(readers, observer, "net");

  const dispatchEntries: Record<string, Dispatch> = {
    "net.websocket": dial(true),
    "net.upgrade": dial(false),
    "net.receive": async ([id, seq], _org, scope) => {
      const result = await getNetHandle(readers, scope, id).read(seq);
      if ("done" in result) await readers.close(scope, id);
      if (result instanceof RpcByteChunk) observer?.streamFrame(callLabels(scope), "net");
      return result;
    },
    "net.send": async ([id, seq, flags, data], _org, scope) => {
      const result = await getNetHandle(readers, scope, id).write(seq, flags, data);
      observer?.streamFrame(callLabels(scope), "net");
      return result;
    },
    "net.disconnect": async ([id, code, reason], _org, scope) => {
      getNetHandle(readers, scope, id).close(code, reason);
      return null;
    },
    "net.fetch": ([url, init, requested], org, scope, signal, requester) => {
      const opts = parseNetOptions(requested);
      own(org, opts.orgId ?? org);
      return fetch(url, init, org, signal, scope, opts.secretRef, requester, opts.idleTimeoutMs);
    },
    "net.read": readNet,
    "net.close": ([id], _org, scope) => readers.close(scope, id),
  };

  return { fetch, readNet, handleModelUpload, formatFetchResponse, dispatchEntries };
}
