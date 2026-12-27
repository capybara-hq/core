import {
  type Directory,
  type FilePreviewProvider,
  type IdentitySource,
  identityExchangeKey,
  identityTenantExchangeKey,
  type WebFetchPage,
  type WebFetchProvider,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import {
  BROKERED_PUSH_SEND,
  type KernelPushProvider,
  PushProxyUnsupportedError,
} from "../../../push/isolated-delivery.js";
import { toolCallDeadlines } from "../../../tools/call-deadline.js";
import { isolatedEndpointSchema } from "../admission.js";
import type { ChildCallback } from "../child-protocol.js";
import { CONNECTOR_CALLBACKS, connectorCodec } from "../codecs/connector.js";
import { directoryCodec, directoryReply, directoryRequest } from "../codecs/directory.js";
import {
  filePreviewCodec,
  previewInvocationRequest,
  previewReply,
  previewSources,
} from "../codecs/file-preview.js";
import {
  checkIdentityAuthorizeUrl,
  IdentityJwks,
  IsolatedIdentityRefused,
  identityConfig,
  identityExchange,
  identitySourceCodec,
  isolatedIdentityRevision,
} from "../codecs/identity-source.js";
import type { CodecInvocation } from "../codecs/index.js";
import { objectStoreCodec } from "../codecs/object-store.js";
import {
  configuredReply,
  type ProviderConfigured,
  projectProviderConfig,
} from "../codecs/provider-config.js";
import {
  pushApps,
  pushAppsRequest,
  pushDeliveryRequest,
  pushProviderCodec,
  pushReply,
} from "../codecs/push-provider.js";
import {
  fetchReply,
  fetchRequest,
  netLimitError,
  sinkFullError,
  WEB_FETCH_DEFAULT_CHARS,
  WEB_FETCH_NET_LIMIT,
  webFetchChars,
  webFetchCodec,
  webFetchSinkBytes,
} from "../codecs/web-fetch.js";
import { searchReply, searchRequest, webSearchCodec } from "../codecs/web-search.js";
import { type ConnectorSend, isolatedConnector } from "../connector-adapter.js";
import type { IsolationObserver } from "../metrics.js";
import { StorageBinding, storageAdapter, storageInvocation } from "../object-store-broker.js";
import { PushDeliveryBinding } from "../push-broker.js";
import { IsolatedRpcError } from "../rpc.js";
import { reviewedStorageConfig, StorageClients } from "../s3-transport.js";
import { type BindDeps, isolatedPoint, type SendFn, SIGN_IN_ADMISSION } from "./types.js";

export function bindDirectory(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "directory" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { deploymentSchema } = deps;
  const point: Directory = {
    ...(descriptor.configured && {
      configured: async (config: unknown, _presence?: unknown, orgId?: string) =>
        configuredReply(
          await send(
            "directory.configured",
            [projectProviderConfig(deploymentSchema, config)],
            { orgId, config: {} },
            {
              codecCall: {
                point: directoryCodec.point,
                method: "configured",
                roles: ["api", "gateway", "worker"],
                providerProbe: true,
              },
            },
          ),
        ),
    }),
    listMembers: async ({ orgId, cursor, signal }) =>
      directoryReply(
        await send(
          "directory.listMembers",
          (codec, config) => [
            directoryRequest({
              orgId: codec.laneScope().orgId,
              cursor,
              ...projectProviderConfig(deploymentSchema, config),
            }),
          ],
          { orgId, config: {}, signal },
          {
            codecCall: {
              point: directoryCodec.point,
              method: "listMembers",
              credentialOperation: "directory.listMembers",
              roles: ["worker"],
            },
          },
        ),
      ),
  };
  ctx.provide(directoryCodec.point, isolatedPoint(point));
}

export function bindWebSearch(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "web-search" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { deploymentSchema } = deps;
  const point: WebSearchProvider = {
    ...(descriptor.configured && {
      configured: async (config: unknown, _presence?: unknown, orgId?: string) =>
        configuredReply(
          await send(
            "web-search.configured",
            [projectProviderConfig(deploymentSchema, config)],
            { orgId, config: {} },
            {
              codecCall: {
                point: webSearchCodec.point,
                method: "configured",
                roles: ["api", "gateway", "worker"],
                providerProbe: true,
              },
            },
          ),
        ),
    }),
    search: async ({ orgId, config: _config, signal, ...args }) =>
      searchReply(
        await send(
          "web-search.search",
          (codec, config) => [
            searchRequest({
              ...args,
              orgId: codec.laneScope().orgId,
              ...projectProviderConfig(deploymentSchema, config),
            }),
          ],
          { orgId, config: {}, signal },
          {
            codecCall: {
              point: webSearchCodec.point,
              method: "search",
              deadline: toolCallDeadlines.get(signal),
              roles: ["api", "worker"],
              privateSearch: true,
              credentialOperation: "web-search.search",
            },
          },
        ),
        args.maxResults,
      ),
  };
  ctx.provide(webSearchCodec.point, isolatedPoint(point));
}

function mapWebFetchFailure(error: unknown, codec: CodecInvocation<unknown, unknown>): unknown {
  if (codec.netFetchCount.exceeded) return netLimitError();
  if (codec.sink?.overloaded) return sinkFullError();
  return error;
}

export function bindWebFetch(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "web-fetch" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { deploymentSchema, webFetchMaxChars } = deps;
  // plan task 3.2e: `fetch` is leased (past the unary ceiling, bounded by the WebFetch call's
  // deadline), its markdown arrives through the invocation's sink, and its `net.fetch`
  // requests are bounded; `configured` stays a short unary call. 3.3a prerequisite (a): the
  // child gets the public config and credential presence only; the key reaches the provider's
  // request through a `web-fetch.fetch` credential placement
  // `configured` answers through the lane, so asynchronously; the kernel awaits it either way
  const point: Omit<WebFetchProvider, "configured"> & { configured?: ProviderConfigured } = {
    ...(descriptor.configured && {
      configured: async (config: unknown, _presence?: unknown, orgId?: string) =>
        configuredReply(
          await send(
            "web-fetch.configured",
            [projectProviderConfig(deploymentSchema, config)],
            { orgId, config: {} },
            {
              codecCall: {
                point: webFetchCodec.point,
                method: "configured",
                roles: ["api", "gateway", "worker"],
                providerProbe: true,
              },
            },
          ),
        ),
    }),
    fetch: async ({ url, orgId, signal }) => {
      const maxChars = webFetchChars(webFetchMaxChars?.() ?? WEB_FETCH_DEFAULT_CHARS);
      return send<WebFetchPage>(
        "web-fetch.fetch",
        (codec, config) => [
          fetchRequest({
            url,
            orgId: codec.laneScope().orgId,
            maxChars,
            ...projectProviderConfig(deploymentSchema, config),
          }),
        ],
        { orgId, config: {}, signal },
        {
          codecCall: {
            point: webFetchCodec.point,
            method: "fetch",
            deadline: toolCallDeadlines.get(signal),
            roles: ["api", "worker"],
            sinkBytes: webFetchSinkBytes(maxChars),
            netFetchLimit: WEB_FETCH_NET_LIMIT,
            credentialOperation: "web-fetch.fetch",
          },
          finish: (value, codec) => fetchReply(value, codec.sink, codec.netFetchCount, maxChars),
          // the child may fail outright once a request is refused (a provider that does not
          // catch it): the kernel's own count still decides the error
          failed: mapWebFetchFailure,
        },
      );
    },
  };
  ctx.provide(webFetchCodec.point, isolatedPoint(point as WebFetchProvider));
}

export function bindFilePreview(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "file-preview" }>,
  send: SendFn,
): void {
  const point: FilePreviewProvider = {
    previewers: descriptor.previewers.map(({ renderId, embed, accepts, ...previewer }) => ({
      ...previewer,
      accepts: {
        ...(accepts.mimeTypes !== undefined && { mimeTypes: accepts.mimeTypes }),
        ...(accepts.extensions !== undefined && { extensions: accepts.extensions }),
      },
      ...(embed !== undefined && { embed }),
      ...(renderId && {
        render: async (args) => {
          const source = previewSources.get(args);
          if (!source) throw new IsolatedRpcError("refused");
          return previewReply(
            await send(
              renderId,
              (codec) => [previewInvocationRequest(args, previewer.maxBytes, codec)],
              args,
              {
                codecCall: {
                  point: filePreviewCodec.point,
                  method: "render",
                  roles: ["api"],
                  deadline: source.deadline,
                },
              },
            ),
          );
        },
      }),
    })),
  };
  ctx.provide(filePreviewCodec.point, isolatedPoint(point));
}

export function bindIdentitySource(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "identity-source" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { manifest, revision, network, deploymentSchema } = deps;
  const policy = manifest.permissions?.identityPolicy;
  if (!policy || !manifest.provides.includes(identitySourceCodec.point)) {
    throw new IsolatedRpcError("refused");
  }
  const id = descriptor.id;
  const jwks = new IdentityJwks();
  const point: IdentitySource & { [isolatedIdentityRevision]: string } = {
    [isolatedIdentityRevision]: revision,
    label: policy.label,
    ...(policy.tenant && { tenant: policy.tenant }),
    async authorizeUrl(args) {
      const config = identityConfig(deploymentSchema, args.config, policy);
      const { redirectUri, state, nonce } = args;
      const reply = await send(
        id,
        [
          {
            config: config.projection,
            redirectUri,
            state,
            nonce,
            ...(policy.pkce && {
              codeChallenge: args.codeChallenge,
              codeChallengeMethod: args.codeChallengeMethod,
            }),
          },
        ],
        { config: undefined, signal: args.signal },
        {
          codecCall: {
            point: identitySourceCodec.point,
            method: "authorizeUrl",
            deployment: true,
            roles: ["api"],
            admission: SIGN_IN_ADMISSION,
          },
          finish: (value) => checkIdentityAuthorizeUrl(value, policy, config.clientId, args),
        },
      );
      return reply;
    },
    async callback(args) {
      const config = identityConfig(deploymentSchema, args.config, policy);
      const exchange = identityExchange(ctx, manifest.name, policy, config, args, {
        network,
        jwks,
      });
      try {
        return await send(
          descriptor.callbackId,
          (codec) => [
            {
              config: config.projection,
              exchange: codec.issueHandle(exchange),
              redirectUri: args.redirectUri,
              nonce: args.nonce,
            },
          ],
          { config: undefined, signal: args.signal },
          {
            codecCall: {
              point: identitySourceCodec.point,
              method: "callback",
              deployment: true,
              roles: ["api"],
              admission: SIGN_IN_ADMISSION,
            },
            async finish(value) {
              try {
                const tenantKey = identityTenantExchangeKey(policy);
                if (tenantKey) {
                  const aux = await ctx.identityExchangeGrant?.(tenantKey);
                  if (!aux || aux.aborted) throw new IsolatedRpcError("refused");
                  const now = identityConfig(deploymentSchema, ctx.config, policy);
                  if (now.clientSecret !== config.clientSecret || now.clientId !== config.clientId)
                    throw new IsolatedRpcError("refused");
                }
                const granted = await ctx.identityExchangeGrant?.(identityExchangeKey(policy));
                if (!granted || granted.aborted || args.signal.aborted)
                  throw new IsolatedRpcError("refused");
              } catch (error) {
                exchange.reportRefusal("grant");
                throw error;
              }
              try {
                return exchange.redeem(value);
              } catch (error) {
                exchange.reportRefusal("evidence");
                throw error;
              }
            },
          },
        );
      } catch (error) {
        exchange.reportRefusal("callback");
        // the kernel's allowed-tenants check refused the account: so answered, whatever the
        // child made of the refused exchange
        if (exchange.accountRefused) throw new IsolatedIdentityRefused("allowed_tenants");
        throw error;
      }
    },
  };
  ctx.provide(identitySourceCodec.point, isolatedPoint(point));
}

export function bindConnector(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "connector" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { manifest } = deps;
  if (!manifest.provides.includes(connectorCodec.point)) throw new IsolatedRpcError("refused");
  let endpointSchema: z.ZodType;
  try {
    endpointSchema = isolatedEndpointSchema(descriptor.endpointSchema);
  } catch {
    ctx.log.warn("Isolated extension registration refused", {
      plugin: manifest.name,
      descriptor: "connector",
      rule: "endpoint schema outside the isolated subset",
    });
    throw new IsolatedRpcError("refused");
  }
  const connectorSend: ConnectorSend = (method, request, options) =>
    send(
      CONNECTOR_CALLBACKS[method],
      [request],
      { orgId: options.orgId, config: {}, signal: options.signal },
      {
        codecCall: {
          point: connectorCodec.point,
          method,
          deadline: options.deadline,
          roles: ["api", "worker"],
        },
        pin: options.pin,
        ...(options.call && { connectorCall: options.call }),
      },
    );
  ctx.provide(
    connectorCodec.point,
    isolatedPoint(
      isolatedConnector({
        kind: descriptor.connectorKind,
        endpointSchema: endpointSchema as never,
        endpointJsonSchema: descriptor.endpointSchema,
        inspect: descriptor.inspect,
        send: connectorSend,
      }),
    ),
  );
}

export function bindObjectStore(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "object-store" }>,
  send: SendFn,
  observer: IsolationObserver | undefined,
  deps: BindDeps,
): void {
  const { deploymentSchema, storageGate, storageAdmission, codecSinkBudget } = deps;
  const id = descriptor.id;
  reviewedStorageConfig(deploymentSchema, ctx.config);
  const clients = new StorageClients(ctx.net, ctx.signal);
  const call: Parameters<typeof storageAdapter>[1] = async (op, signal, io) => {
    if (!storageGate || (!storageGate.isProbe(signal) && !storageGate.ready()))
      throw new IsolatedRpcError("refused");
    if (storageAdmission && op.method === "put" && storageGate.isProbe(signal))
      throw new IsolatedRpcError("refused");
    const generation = ctx.config;
    const config = reviewedStorageConfig(deploymentSchema, generation);
    const owner = clients.acquire(config, generation);
    const storage = new StorageBinding(
      op,
      config,
      owner.transport,
      () => ctx.config === generation && !owner.stop.signal.aborted,
      io,
      {
        log: ctx.log,
        observer,
        ...(!storageGate.isProbe(signal) && {
          unavailable: () => storageGate.lost(),
          transient: () => storageGate.transient(),
        }),
      },
      owner.stop.signal,
      codecSinkBudget,
      storageAdmission,
    );
    return storageInvocation(storage, signal, owner.stop.signal, () =>
      send(
        id,
        [],
        { config: {}, signal },
        {
          codecCall: {
            point: objectStoreCodec.point,
            method: op.method,
            roles: ["api", "worker", "gateway"],
            deployment: true,
            storage,
          },
        },
      ),
    );
  };
  storageGate?.bind(
    (signal) => call({ method: "list", prefix: "deployment/.readiness/", limit: 1 }, signal),
    () => ctx.config,
  );
  const point = storageAdapter(descriptor.uri, call);
  ctx.provide(objectStoreCodec.point, isolatedPoint(point));
}

export function bindPushProvider(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "push-provider" }>,
  send: SendFn,
  deps: BindDeps,
): void {
  const { deploymentSchema, pushBroker } = deps;
  const point: KernelPushProvider = {
    apps: async () =>
      pushApps(
        await send(
          descriptor.appsId,
          [pushAppsRequest(deploymentSchema, ctx.config)],
          { config: {} },
          {
            codecCall: {
              point: pushProviderCodec.point,
              method: "apps",
              deployment: true,
              roles: ["api", "worker"],
            },
          },
        ),
      ),
    send: async () => {
      throw new IsolatedRpcError("refused");
    },
    [BROKERED_PUSH_SEND]: async ({ registration, openToken, message, signal }) => {
      if (!pushBroker) throw new IsolatedRpcError("refused");
      const binding = new PushDeliveryBinding(openToken);
      const reply = await send(
        descriptor.sendId,
        (codec) => [
          pushDeliveryRequest(
            codec,
            binding,
            registration,
            message,
            pushAppsRequest(deploymentSchema, ctx.config),
          ),
        ],
        { config: {}, signal },
        {
          codecCall: {
            point: pushProviderCodec.point,
            method: "send",
            deployment: true,
            roles: ["worker"],
            confirmResult: () => {
              if (!binding.confirmResponse) throw new IsolatedRpcError("refused");
              return binding.confirmResponse();
            },
          },
        },
      ).catch((error: unknown) => {
        if (binding.proxyUnsupported) throw new PushProxyUnsupportedError();
        throw error;
      });
      const results = pushReply(registration, reply);
      // the provider read the response as a refused credential: derive a new one next time
      if (results.some((r) => r.status === "failed" && r.kind === "auth")) {
        binding.credentialRejected?.();
      }
      return results;
    },
  };
  ctx.provide(pushProviderCodec.point, isolatedPoint(point));
}
