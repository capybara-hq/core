import type {
  BrokeredObjectStore,
  DeviceAccessCtx,
  DeviceProvider,
  IdentityExchangeReference,
  IdentitySource,
} from "@capybara-hq/plugin-sdk";
import {
  type BrokeredPushProvider,
  type Channel,
  CONNECTOR_EXTENSION_POINT,
  COUNTER_PROVIDER_METHODS,
  type Connector,
  type ContextProvider,
  type ConversationTarget,
  type CounterProvider,
  configJsonSchema,
  type Directory,
  type ExtensionContext,
  type FilePreviewArgs,
  type FilePreviewProvider,
  isIdentitySourceRefused,
  type PushDeliveryResponse,
  type PushDeliveryTemplate,
  type PushProvider,
  type SetupCheckArgs,
  TRIGGER_SOURCE_EXTENSION_POINT,
  type TriggerSource,
  validateToolSpec,
  type WebFetchProvider,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import { deepFreeze } from "../deep-freeze.js";
import { runChannel } from "./child-channel.js";
import type { ChildConnectorSessions } from "./child-connector.js";
import { childDeviceProvider, childE2bProvider } from "./child-device-provider.js";
import { bodyPuller, childRouteSocket, responseWriter } from "./child-http.js";
import {
  type ChildCallback,
  ISOLATED_MAX_CALLBACKS,
  ISOLATED_STREAM_CHUNK,
} from "./child-protocol.js";
import type { InvokeBroker } from "./child-streams.js";
import { methods as channelMethods } from "./codecs/channel.js";
import { contextReply, contextRequest } from "./codecs/context.js";
import { counterReadRequest, counterRequest } from "./codecs/counter.js";
import { directoryReply, directoryRequest } from "./codecs/directory.js";
import { previewMetadata, previewReply, previewRequest } from "./codecs/file-preview.js";
import { checkControlReply } from "./codecs/framing.js";
import { policyVerdict, readPolicy } from "./codecs/hooks.js";
import { decodeHttpRequest, encodeHttpResponse } from "./codecs/http.js";
import {
  IDENTITY_REFUSED_REPLY,
  identityAuthorizeRequest,
  identityCallbackReply,
  identityCallbackRequest,
} from "./codecs/identity-wire.js";
import {
  refuseStore,
  storageHandle,
  storageOperation,
  storageProgress,
  storageRequest,
  storageStep,
} from "./codecs/object-store.js";
import { configuredReply, providerConfig } from "./codecs/provider-config.js";
import { pushApps, pushChildAppsRequest, pushChildRequest } from "./codecs/push-provider.js";
import { type ChildTarget, targetMethods } from "./codecs/target-wire.js";
import { triggerLinkRequest, triggerVisibilityRequest } from "./codecs/trigger-source.js";
import { fetchRequest, runFetch } from "./codecs/web-fetch.js";
import { runSearch, searchRequest } from "./codecs/web-search.js";

type Handler = (
  args: unknown[],
  signal: AbortSignal,
  config: unknown,
) => unknown | Promise<unknown>;

type Runners = Pick<ExtensionContext, "hooks" | "http" | "provide" | "setup" | "tools">;

/** Functions stay in the child. The kernel receives only validated registration data and IDs. */
export class ChildRegistrationLedger {
  private readonly callbacks: ChildCallback[] = [];
  private readonly handlers = new Map<string, Handler>();
  private sealed = false;
  private nextOrdinal = 0;

  constructor(
    private readonly readPreview?: (handle: string, size: number) => Promise<Uint8Array>,
    private readonly deliverPush?: (
      handle: string,
      template: PushDeliveryTemplate,
    ) => Promise<PushDeliveryResponse>,
    /**
     * The current invocation's broker calls: an HTTP route's `http.*` (plan task 3.2b) and policy.read, plus a codec
     * result's `codec.write` (3.2e).
     */
    private readonly invocationBroker?: InvokeBroker,
    /** The lane's connector sessions: `connector@1` registers only where the child has them. */
    private readonly connectors?: ChildConnectorSessions,
    private readonly target?: ChildTarget,
  ) {}

  get declarations(): ChildCallback[] {
    return structuredClone(this.callbacks);
  }

  seal() {
    this.sealed = true;
  }

  handler(id: string): Handler {
    const handler = this.handlers.get(id);
    if (!handler) throw new Error("The isolated callback is unavailable");
    return handler;
  }

  private add(descriptor: ChildCallback, handlers: [string, Handler][]) {
    if (this.sealed) throw new Error("Isolated callbacks must be registered during setup");
    if (this.handlers.size + handlers.length > ISOLATED_MAX_CALLBACKS)
      throw new Error("The extension exceeded the callback limit");
    for (const [id] of handlers) {
      if (id.length > 256 || this.handlers.has(id))
        throw new Error("The isolated callback ID is invalid or already registered");
    }
    this.callbacks.push(structuredClone(descriptor));
    for (const [id, handler] of handlers) this.handlers.set(id, handler);
  }

  private static withCall<T>(value: unknown, signal: AbortSignal, config: unknown): T {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("The isolated call context is invalid");
    return { ...value, config, signal } as T;
  }

  private configured(point: string, provider: Pick<Directory, "configured">): [string, Handler][] {
    const configured = provider.configured?.bind(provider);
    if (!configured) return [];
    return [
      [
        `${point}.configured`,
        async ([value]) => {
          const { config, credentialPresent } = providerConfig(value);
          return configuredReply(await configured(config, credentialPresent));
        },
      ],
    ];
  }

  runners(): Runners {
    return {
      http: {
        registerRouter: (handlers) => {
          if (typeof handlers !== "object" || handlers === null)
            throw new Error("The isolated route registration is invalid");
          const broker = this.invocationBroker;
          for (const [route, bound] of Object.entries(handlers)) {
            const socketHandler =
              typeof bound === "object" && bound !== null && "websocket" in bound
                ? bound.websocket
                : undefined;
            if (
              (typeof bound !== "function" && typeof socketHandler !== "function") ||
              route.length > 300
            )
              throw new Error("The isolated route registration is invalid");
            // The kernel binds the route by its declared key; the id only names the callback.
            const id = `http:${this.nextOrdinal++}`;
            this.add({ kind: "http.route", id, route }, [
              [
                id,
                async ([value, caller], signal, config) => {
                  if (!broker) throw new Error("The isolated route has no kernel exchange");
                  const { frame, req, input } = await decodeHttpRequest(
                    value,
                    signal,
                    bodyPuller(broker),
                  );
                  if (typeof caller !== "object" || caller === null || Array.isArray(caller))
                    throw new Error("The isolated route caller is invalid");
                  // the effective config of an org caller arrives with the call, as in-process
                  const verified = ("orgId" in caller ? { ...caller, config } : caller) as never;
                  if (frame.mode === "socket") {
                    if (typeof socketHandler !== "function")
                      throw new Error("The isolated route is not a websocket route");
                    const { socket, closed } = childRouteSocket(broker);
                    await socketHandler(socket, req, verified, input);
                    // the invocation lives as long as the socket
                    await closed;
                    return { written: true };
                  }
                  if (typeof bound !== "function")
                    throw new Error("The isolated route is a websocket route");
                  return encodeHttpResponse(
                    await bound(req, verified, input),
                    frame.mode,
                    responseWriter(broker),
                    ISOLATED_STREAM_CHUNK,
                    signal,
                  );
                },
              ],
            ]);
          }
        },
      },
      tools: {
        register: (spec, handler, opts) => {
          if (validateToolSpec(spec).length > 0 || typeof handler !== "function")
            throw new Error("The isolated tool declaration is invalid");
          const id = `tool:${spec.name}`;
          const watchers: [string, Handler][] = [];
          const watcher = opts?.watch;
          const watchId = watcher === undefined ? undefined : `watch:${spec.name}`;
          if (watcher && watchId) {
            watchers.push([
              watchId,
              ([arg], signal, config) =>
                watcher(ChildRegistrationLedger.withCall(arg, signal, config)),
            ]);
          }
          this.add({ kind: "tool", id, spec, ...(watchId && { watchId }) }, [
            [
              id,
              ([input, call], signal, config) =>
                handler(input, ChildRegistrationLedger.withCall(call, signal, config)),
            ],
            ...watchers,
          ]);
        },
      },
      setup: {
        check: (target, def) => {
          const id = `setup.check:${target}`;
          this.add({ kind: "setup.check", id, target, place: def.place }, [
            [
              id,
              ([arg], signal, config) => {
                const call = ChildRegistrationLedger.withCall<SetupCheckArgs>(arg, signal, config);
                const broker = this.invocationBroker;
                if (call.target.kind === "extension-deployment" && call.arkDiscovery && broker) {
                  return def.run({
                    ...call,
                    target: { ...call.target, config },
                    arkDiscovery: {
                      present: call.arkDiscovery.present,
                      listEndpoints: (page) => broker("ark", "listEndpoints", [page], signal),
                    },
                  });
                }
                if (
                  call.target.kind === "channel-connection" &&
                  call.target.credentialPresent &&
                  broker
                ) {
                  return def.run({
                    ...call,
                    target: {
                      ...call.target,
                      probe: (signal) => broker("channel", "probe", [], signal),
                    },
                  });
                }
                return def.run(
                  call.target?.kind === "extension-deployment"
                    ? { ...call, target: { ...call.target, config } }
                    : call,
                );
              },
            ],
          ]);
        },
      },
      hooks: {
        on: (mount, handler, options) => {
          if (typeof handler !== "function") throw new Error("Invalid hook handler");
          if (options?.mode === "policy") {
            const id = `hook.policy:${mount}:${this.nextOrdinal++}`;
            this.add({ kind: "hook.policy", id, mount }, [
              [
                id,
                async ([payload], signal, config) => {
                  const broker = this.invocationBroker;
                  const event = await readPolicy(payload, (handle) => {
                    if (!broker) throw new Error("Policy input unavailable");
                    return broker("policy", "read", [handle], signal);
                  });
                  signal.throwIfAborted();
                  return policyVerdict(
                    await handler(deepFreeze(event) as Parameters<typeof handler>[0], signal, {
                      config,
                    }),
                  );
                },
              ],
            ]);
            return;
          }
          if (options?.mode !== "observe") throw new Error("Invalid hook mode");
          const id = `hook.observe:${mount}:${this.nextOrdinal++}`;
          this.add({ kind: "hook.observe", id, mount, options }, [
            [
              id,
              async ([payload], signal, config) => {
                await handler(payload as Parameters<typeof handler>[0], signal, { config });
              },
            ],
          ]);
        },
      },
      provide: (point, impl) => {
        if (point === "device-provider@2") {
          if (!this.invocationBroker) throw new Error("Device broker unavailable");
          // device-e2b registers the brokered transport; the host binds it to that name.
          const { descriptor, invoke } =
            Reflect.get(Object(impl), "transport") === "e2b"
              ? childE2bProvider(impl, this.invocationBroker)
              : childDeviceProvider(impl as DeviceProvider, this.invocationBroker);
          this.add(
            { kind: "device-provider", id: "device-provider", descriptor },
            descriptor.methods.map((method) => [
              `device-provider.${method}`,
              (args, signal) => invoke(method, args, signal),
            ]),
          );
          return;
        }
        if (point === "conversation-target@1") {
          const provider = impl as ConversationTarget;
          const target = this.target;
          if (!target || !targetMethods.every((method) => typeof provider?.[method] === "function"))
            throw new Error("Invalid conversation target");
          this.add(
            { kind: "conversation-target", id: "conversation-target" },
            targetMethods.map((method) => [
              `conversation-target.${method}`,
              ([value], signal, config) => target.invoke(provider, method, value, signal, config),
            ]),
          );
          return;
        }
        if (point === CONNECTOR_EXTENSION_POINT) {
          if (!this.connectors) throw new Error("Invalid connector");
          // one connector per extension: its handler IDs are fixed
          const { descriptor, handlers } = this.connectors.register(impl as Connector);
          this.add(descriptor, handlers);
          return;
        }
        if (point === "object-store@1") {
          const provider = impl as BrokeredObjectStore;
          const broker = this.invocationBroker;
          if (
            !broker ||
            provider?.transport !== "s3" ||
            typeof provider.execute !== "function" ||
            (provider.uri !== undefined && typeof provider.uri !== "function")
          )
            throw new Error(
              'Invalid brokered object store: on the isolated tier object-store@1 must provide { transport: "s3", execute }, not a plain ObjectStore (object-store-s3 0.1.0-rc.18 or later)',
            );
          this.add(
            { kind: "object-store", id: "object-store", transport: "s3", uri: !!provider.uri },
            [
              [
                "object-store",
                async (args, signal) => {
                  if (args.length !== 1) return refuseStore();
                  const request = storageRequest(args[0]);
                  const op = storageOperation(request.operation);
                  if (op.method === "uri") {
                    if (!provider.uri) return refuseStore();
                    return provider.uri(op.key);
                  }
                  return storageHandle(
                    await provider.execute(
                      op,
                      async (action) =>
                        storageProgress(
                          await broker(
                            "objectStore",
                            "step",
                            [request.handle, storageStep(action)],
                            signal,
                          ),
                        ),
                      signal,
                    ),
                  );
                },
              ],
            ],
          );
          return;
        }
        if (point === "channel@1") {
          const provider = impl as Channel;
          const broker = this.invocationBroker;
          if (
            !broker ||
            !provider?.connectionSchema ||
            !!provider.features.files !== (typeof provider.sendFile === "function") ||
            (provider.webhook !== undefined && typeof provider.webhook.handle !== "function") ||
            [provider.verify, provider.connect, provider.send, provider.update].some(
              (fn) => typeof fn !== "function",
            )
          )
            throw new Error("Invalid channel");
          const descriptor = {
            kind: "channel" as const,
            id: "channel" as const,
            schema: configJsonSchema(provider.connectionSchema),
            features: provider.features,
            webhook: !!provider.webhook,
            sendFile: !!provider.sendFile,
          };
          this.add(
            descriptor,
            channelMethods(descriptor).map((method) => [
              `channel.${method}`,
              ([value], signal) => runChannel(provider, method, value, signal, broker),
            ]),
          );
          return;
        }
        if (point === "directory@1") {
          const provider = impl as Directory;
          if (typeof provider?.listMembers !== "function")
            throw new Error("Invalid directory provider");
          const handlers = this.configured("directory", provider);
          handlers.push([
            "directory.listMembers",
            async ([value], signal) => {
              const { cursor, credentialPresent, ...call } = directoryRequest(value);
              return checkControlReply(
                directoryReply(
                  await provider.listMembers({
                    ...call,
                    ...(cursor !== undefined && { cursor }),
                    ...(credentialPresent && { credentialPresent }),
                    signal,
                  }),
                ),
              );
            },
          ]);
          this.add(
            { kind: "directory", id: "directory", configured: handlers.length === 2 },
            handlers,
          );
          return;
        }
        if (point === "web-search@1") {
          const provider = impl as WebSearchProvider;
          if (typeof provider?.search !== "function")
            throw new Error("Invalid web search provider");
          const handlers = this.configured("web-search", provider);
          handlers.push([
            "web-search.search",
            ([value], signal) => {
              const call = searchRequest(value);
              return runSearch(call, () => provider.search({ ...call, signal }));
            },
          ]);
          this.add(
            { kind: "web-search", id: "web-search", configured: handlers.length === 2 },
            handlers,
          );
          return;
        }
        if (point === "web-fetch@1") {
          const provider = impl as WebFetchProvider;
          if (typeof provider?.fetch !== "function") throw new Error("Invalid web fetch provider");
          const broker = this.invocationBroker;
          const handlers = this.configured("web-fetch", provider);
          handlers.push([
            "web-fetch.fetch",
            ([value], signal) => {
              const call = fetchRequest(value);
              if (!broker) throw new Error("The isolated fetch result sink is unavailable");
              return runFetch(
                call,
                () =>
                  provider.fetch({
                    url: call.url,
                    orgId: call.orgId,
                    config: call.config,
                    ...(call.credentialPresent && { credentialPresent: call.credentialPresent }),
                    signal,
                  }),
                async (chunk) => {
                  await broker("codec", "write", [], signal, chunk);
                },
              );
            },
          ]);
          this.add(
            { kind: "web-fetch", id: "web-fetch", configured: handlers.length === 2 },
            handlers,
          );
          return;
        }
        if (point === "file-preview@1") {
          const provider = impl as FilePreviewProvider;
          if (!Array.isArray(provider?.previewers) || !provider.previewers.length)
            throw new Error("Invalid file preview provider");
          const handlers: [string, Handler][] = [];
          const previewers = provider.previewers.map((previewer) => {
            const { id, title, accepts, maxBytes, embed } = previewer;
            const render = previewer.render?.bind(previewer);
            const renderId = render && `file-preview.render:${id}`;
            const descriptor = previewMetadata.parse({
              id,
              title,
              accepts,
              maxBytes,
              renderId,
              embed,
            });
            if (renderId && render)
              handlers.push([
                renderId,
                async ([value], signal, config) => {
                  const { handle, ...meta } = previewRequest(value);
                  let read: Promise<Uint8Array> | undefined;
                  const readPreview = this.readPreview;
                  if (!readPreview || meta.file.size > maxBytes)
                    throw new Error("Invalid file preview read grant");
                  return previewReply(
                    await render({
                      ...meta,
                      config,
                      signal,
                      read: () => {
                        signal.throwIfAborted();
                        read ??= readPreview(handle, meta.file.size);
                        return read;
                      },
                    } as FilePreviewArgs),
                  );
                },
              ]);
            return descriptor;
          });
          this.add({ kind: "file-preview", id: "file-preview", previewers }, handlers);
          return;
        }
        if (point === "identity-source@1") {
          const provider = impl as IdentitySource;
          if (
            typeof provider?.authorizeUrl !== "function" ||
            typeof provider?.callback !== "function"
          )
            throw new Error("Invalid identity source");
          this.add(
            {
              kind: "identity-source",
              id: "identity-source.authorizeUrl",
              callbackId: "identity-source.callback",
            },
            [
              [
                "identity-source.authorizeUrl",
                async ([value], signal) =>
                  provider.authorizeUrl({ ...identityAuthorizeRequest(value), signal }),
              ],
              [
                "identity-source.callback",
                async ([value], signal) => {
                  const data = identityCallbackRequest(value);
                  let reply: unknown;
                  try {
                    reply = await provider.callback({
                      config: data.config,
                      exchange: data.exchange as IdentityExchangeReference,
                      redirectUri: data.redirectUri,
                      nonce: data.nonce,
                      query: {},
                      signal,
                    });
                  } catch (error) {
                    // a deliberate refusal crosses as the one closed code, never its message
                    if (isIdentitySourceRefused(error)) return IDENTITY_REFUSED_REPLY;
                    throw error;
                  }
                  return identityCallbackReply(reply);
                },
              ],
            ],
          );
          return;
        }
        if (point === "context@1") {
          const provider = impl as ContextProvider;
          if (typeof provider?.provide !== "function") throw new Error("Invalid context provider");
          this.add({ kind: "context", id: "context.provide" }, [
            [
              "context.provide",
              async ([value], signal, config) =>
                contextReply(await provider.provide({ ...contextRequest(value), config, signal })),
            ],
          ]);
          return;
        }
        if (point === "counter@1") {
          const provider = impl as CounterProvider;
          if (provider === null || typeof provider !== "object")
            throw new Error("Invalid counter provider");
          // only the SDK's methods cross the boundary: a custom method is refused, by name
          const custom = functionKeys(provider).find(
            (key) => !(COUNTER_PROVIDER_METHODS as readonly string[]).includes(key),
          );
          if (custom !== undefined) {
            throw new IsolatedContractRefusal(
              `An isolated counter@1 provider may offer only ${COUNTER_PROVIDER_METHODS.join(", ")} (custom method: ${custom})`,
            );
          }
          const report = provider.report?.bind(provider);
          const read = provider.readUsageCounters?.bind(provider);
          if (!report && !read) throw new Error("Invalid counter provider");
          const handlers = this.configured("counter", provider);
          const configured = handlers.length === 1;
          if (report)
            handlers.push([
              "counter.report",
              async ([value], signal, config) => {
                await report(counterRequest(value), signal, { config });
                return null;
              },
            ]);
          if (read)
            handlers.push([
              "counter.readUsageCounters",
              async ([value], signal, config) =>
                checkControlReply(await read({ ...counterReadRequest(value), config, signal })),
            ]);
          this.add(
            {
              kind: "counter",
              id: "counter",
              ...(report && { reportId: "counter.report" as const }),
              ...(read && { readId: "counter.readUsageCounters" as const }),
              configured,
            },
            handlers,
          );
          return;
        }
        if (point === "push-provider@1") {
          const provider = (impl as PushProvider)?.brokered ?? (impl as BrokeredPushProvider);
          const deliver = this.deliverPush;
          if (
            !deliver ||
            typeof provider?.apps !== "function" ||
            typeof provider?.template !== "function" ||
            typeof provider?.classify !== "function"
          ) {
            throw new Error("Invalid brokered push provider");
          }
          this.add(
            {
              kind: "push-provider",
              id: "push-provider",
              appsId: "push-provider.apps",
              sendId: "push-provider.send",
            },
            [
              [
                "push-provider.apps",
                async ([value]) => pushApps(await provider.apps(pushChildAppsRequest(value))),
              ],
              [
                "push-provider.send",
                async ([value], signal) => {
                  const request = pushChildRequest(value);
                  const template = await provider.template({ ...request, signal });
                  const response = await deliver(request.registration.handle, template);
                  signal.throwIfAborted();
                  return [
                    await provider.classify({
                      registration: request.registration,
                      response,
                      signal,
                    }),
                  ];
                },
              ],
            ],
          );
          return;
        }
        if (point !== TRIGGER_SOURCE_EXTENSION_POINT)
          throw new Error("This extension point requires a trusted extension");
        const source = impl as TriggerSource;
        if (typeof source?.events !== "function" || typeof source?.visible !== "function")
          throw new Error("The isolated trigger source declaration is invalid");
        const visibility = "trigger-source.visible" as const;
        const subjectLink = "trigger-source.subjectLink" as const;
        const handlers: [string, Handler][] = [
          [
            visibility,
            ([arg], signal, config) => {
              const { orgId, accountIds, subject } = triggerVisibilityRequest(arg);
              return source.visible({
                orgId,
                accountIds,
                subject: subject as Parameters<TriggerSource["visible"]>[0]["subject"],
                config,
                signal,
              });
            },
          ],
        ];
        if (typeof source.subjectLink === "function") {
          const link = source.subjectLink.bind(source);
          handlers.push([
            subjectLink,
            ([arg]) =>
              link(
                triggerLinkRequest(arg) as Parameters<NonNullable<TriggerSource["subjectLink"]>>[0],
              ),
          ]);
        }
        this.add(
          {
            kind: "trigger-source",
            id: "trigger-source",
            events: source.events(),
            visibleId: visibility,
            ...(handlers.length > 1 && { subjectLinkId: subjectLink }),
          },
          handlers,
        );
      },
    };
  }

  ui<K extends "view" | "action" | "query">(
    key: K,
    target: string,
    handler: (arg: unknown) => unknown,
  ) {
    const kind = `ui.${key}` as const;
    const id = `${kind}:${target}`;
    this.add({ kind, id, target }, [
      [
        id,
        ([arg], signal, config) => handler(ChildRegistrationLedger.withCall(arg, signal, config)),
      ],
    ]);
  }

  /**
   * `ctx.deviceAccess.onServiceEvent` (5.1e PR 4e): during setup only, one handler per service.
   * The host registers it with the revision's own `ctx.deviceAccess`, which keeps the declaration
   * check and the host key's gate; each event arrives with its mirror reference.
   */
  serviceEvent(service: string, handler: Parameters<DeviceAccessCtx["onServiceEvent"]>[1]) {
    const target = this.target;
    if (typeof service !== "string" || typeof handler !== "function" || !target)
      throw new Error("onServiceEvent needs a host service name and a handler function");
    const id = `service.event:${service}`;
    this.add({ kind: "service.event", id, service }, [
      [id, ([value], signal) => target.service(handler, value, signal)],
    ]);
  }

  queue(name: string, handler: (data: unknown) => Promise<void>, concurrency?: number) {
    const id = `queue:${name}`;
    this.add({ kind: "queue", id, name, ...(concurrency !== undefined && { concurrency }) }, [
      [id, ([data]) => handler(data)],
    ]);
  }

  bus(topic: string, handler: (data: unknown) => void): string {
    if (this.sealed)
      throw new Error(
        "ctx.bus.subscribe works in setup or inside a call (an HTTP route handler, a tool, a view); outside both it is unavailable to isolated extensions",
      );
    const id = `bus:${topic}:${this.nextOrdinal++}`;
    this.add({ kind: "bus", id, topic }, [[id, ([data]) => handler(data)]]);
    return id;
  }

  unsubscribe(id: string): void {
    if (this.sealed) {
      this.handlers.set(id, async () => undefined);
      return;
    }
    this.handlers.delete(id);
    const at = this.callbacks.findIndex((callback) => callback.id === id);
    if (at >= 0) this.callbacks.splice(at, 1);
  }
}

/**
 * A provider registration that offers a method its extension point does not define (a custom
 * method). Setup fails with the closed code `contract_refused`: the method's name stays in the
 * child, as every string the extension chose does.
 */
export class IsolatedContractRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IsolatedContractRefusal";
  }
}

/** The function-valued properties of a provider, own and inherited (not Object.prototype's). */
function functionKeys(value: object): string[] {
  const keys = new Set<string>();
  for (
    let o: object | null = value;
    o !== null && o !== Object.prototype;
    o = Object.getPrototypeOf(o) as object | null
  ) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (key === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(o, key);
      if (descriptor && typeof descriptor.value === "function") keys.add(key);
    }
  }
  return [...keys];
}
