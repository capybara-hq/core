import type { IdentityExchangeReference, IdentitySource } from "@capybara-hq/plugin-sdk";
import {
  type BrokeredPushProvider,
  CONNECTOR_EXTENSION_POINT,
  COUNTER_PROVIDER_METHODS,
  type ContextProvider,
  type CounterProvider,
  type FilePreviewArgs,
  type FilePreviewProvider,
  isIdentitySourceRefused,
  type PushProvider,
  TRIGGER_SOURCE_EXTENSION_POINT,
  type TriggerSource,
} from "@capybara-hq/plugin-sdk";
import { contextReply, contextRequest } from "../codecs/context.js";
import { counterReadRequest, counterRequest } from "../codecs/counter.js";
import { previewMetadata, previewReply, previewRequest } from "../codecs/file-preview.js";
import { checkControlReply } from "../codecs/framing.js";
import {
  IDENTITY_REFUSED_REPLY,
  identityAuthorizeRequest,
  identityCallbackReply,
  identityCallbackRequest,
} from "../codecs/identity-wire.js";
import { pushApps, pushChildAppsRequest, pushChildRequest } from "../codecs/push-provider.js";
import { triggerLinkRequest, triggerVisibilityRequest } from "../codecs/trigger-source.js";
import {
  registerChannel,
  registerConnector,
  registerConversationTarget,
  registerDeviceProvider,
  registerDirectory,
  registerObjectStore,
  registerWebFetch,
  registerWebSearch,
} from "./infra-providers.js";
import {
  configuredHandler,
  functionKeys,
  type Handler,
  IsolatedContractRefusal,
  type RegistrationSink,
  type Runners,
} from "./types.js";

function registerFilePreview(sink: RegistrationSink, impl: unknown): void {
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
          const readPreview = sink.readPreview;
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
  sink.add({ kind: "file-preview", id: "file-preview", previewers }, handlers);
}

function registerIdentitySource(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as IdentitySource;
  if (typeof provider?.authorizeUrl !== "function" || typeof provider?.callback !== "function")
    throw new Error("Invalid identity source");
  sink.add(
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
}

function registerContext(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as ContextProvider;
  if (typeof provider?.provide !== "function") throw new Error("Invalid context provider");
  sink.add({ kind: "context", id: "context.provide" }, [
    [
      "context.provide",
      async ([value], signal, config) =>
        contextReply(await provider.provide({ ...contextRequest(value), config, signal })),
    ],
  ]);
}

function registerCounter(sink: RegistrationSink, impl: unknown): void {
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
  const handlers = configuredHandler("counter", provider);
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
  sink.add(
    {
      kind: "counter",
      id: "counter",
      ...(report && { reportId: "counter.report" as const }),
      ...(read && { readId: "counter.readUsageCounters" as const }),
      configured,
    },
    handlers,
  );
}

function registerPushProvider(sink: RegistrationSink, impl: unknown): void {
  const provider = (impl as PushProvider)?.brokered ?? (impl as BrokeredPushProvider);
  const deliver = sink.deliverPush;
  if (
    !deliver ||
    typeof provider?.apps !== "function" ||
    typeof provider?.template !== "function" ||
    typeof provider?.classify !== "function"
  ) {
    throw new Error("Invalid brokered push provider");
  }
  sink.add(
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
}

function registerTriggerSource(sink: RegistrationSink, impl: unknown): void {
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
        link(triggerLinkRequest(arg) as Parameters<NonNullable<TriggerSource["subjectLink"]>>[0]),
    ]);
  }
  sink.add(
    {
      kind: "trigger-source",
      id: "trigger-source",
      events: source.events(),
      visibleId: visibility,
      ...(handlers.length > 1 && { subjectLinkId: subjectLink }),
    },
    handlers,
  );
}

const PROVIDERS = new Map<string, (sink: RegistrationSink, impl: unknown) => void>([
  ["device-provider@2", registerDeviceProvider],
  ["conversation-target@1", registerConversationTarget],
  [CONNECTOR_EXTENSION_POINT, registerConnector],
  ["object-store@1", registerObjectStore],
  ["channel@1", registerChannel],
  ["directory@1", registerDirectory],
  ["web-search@1", registerWebSearch],
  ["web-fetch@1", registerWebFetch],
  ["file-preview@1", registerFilePreview],
  ["identity-source@1", registerIdentitySource],
  ["context@1", registerContext],
  ["counter@1", registerCounter],
  ["push-provider@1", registerPushProvider],
  [TRIGGER_SOURCE_EXTENSION_POINT, registerTriggerSource],
]);

export function provideRunner(sink: RegistrationSink): Runners["provide"] {
  return (point, impl) => {
    const register = PROVIDERS.get(point);
    if (!register) throw new Error("This extension point requires a trusted extension");
    register(sink, impl);
  };
}
