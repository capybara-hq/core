import type { BrokeredObjectStore, DeviceProvider } from "@capybara-hq/plugin-sdk";
import {
  type Channel,
  type Connector,
  type ConversationTarget,
  configJsonSchema,
  type Directory,
  type WebFetchProvider,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import { runChannel } from "../child-channel.js";
import { childDeviceProvider, childE2bProvider } from "../child-device-provider.js";
import { methods as channelMethods } from "../codecs/channel.js";
import { directoryReply, directoryRequest } from "../codecs/directory.js";
import { checkControlReply } from "../codecs/framing.js";
import { supportsReadInput } from "../codecs/local-read.js";
import {
  refuseStore,
  storageHandle,
  storageOperation,
  storageProgress,
  storageRequest,
  storageStep,
} from "../codecs/object-store.js";
import { targetMethods } from "../codecs/target-wire.js";
import { fetchRequest, runFetch } from "../codecs/web-fetch.js";
import { runSearch, searchRequest } from "../codecs/web-search.js";
import { configuredHandler, type RegistrationSink } from "./types.js";

export function registerDeviceProvider(sink: RegistrationSink, impl: unknown): void {
  if (!sink.invocationBroker) throw new Error("Device broker unavailable");
  // device-e2b registers the brokered transport; the host binds it to that name.
  const { descriptor, invoke } =
    Reflect.get(Object(impl), "transport") === "e2b"
      ? childE2bProvider(impl, sink.invocationBroker)
      : childDeviceProvider(impl as DeviceProvider, sink.invocationBroker);
  sink.add(
    { kind: "device-provider", id: "device-provider", descriptor },
    descriptor.methods.map((method) => [
      `device-provider.${method}`,
      (args, signal) => invoke(method, args, signal),
    ]),
  );
}

export function registerConversationTarget(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as ConversationTarget;
  const target = sink.target;
  if (!target || !targetMethods.every((method) => typeof provider?.[method] === "function"))
    throw new Error("Invalid conversation target");
  const readers = {
    readLocalCommands: Object.getOwnPropertyDescriptor(provider, "readLocalCommands")?.value,
    readLocalGoal: Object.getOwnPropertyDescriptor(provider, "readLocalGoal")?.value,
  };
  const reads = (["readLocalCommands", "readLocalGoal"] as const).filter((method) => {
    const reader = readers[method];
    if (reader === undefined) return false;
    if (typeof reader !== "function") throw new Error("Invalid local reader");
    return supportsReadInput(provider, method);
  });
  sink.add(
    {
      kind: "conversation-target",
      id: "conversation-target",
      ...(reads.length > 0 && {
        localReadInputV1: {
          ...(reads.includes("readLocalCommands") && { readLocalCommands: true }),
          ...(reads.includes("readLocalGoal") && { readLocalGoal: true }),
        },
      }),
    },
    [...targetMethods, ...reads].map((method) => [
      `conversation-target.${method}`,
      (args, signal, config) => {
        if (method === "readLocalCommands" || method === "readLocalGoal")
          return target.localRead(provider, method, readers[method], args, signal, config);
        return target.invoke(provider, method, args[0], signal, config);
      },
    ]),
  );
}

export function registerConnector(sink: RegistrationSink, impl: unknown): void {
  if (!sink.connectors) throw new Error("Invalid connector");
  // one connector per extension: its handler IDs are fixed
  const { descriptor, handlers } = sink.connectors.register(impl as Connector);
  sink.add(descriptor, handlers);
}

export function registerObjectStore(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as BrokeredObjectStore;
  const broker = sink.invocationBroker;
  if (
    !broker ||
    provider?.transport !== "s3" ||
    typeof provider.execute !== "function" ||
    (provider.uri !== undefined && typeof provider.uri !== "function")
  )
    throw new Error(
      'Invalid brokered object store: on the isolated tier object-store@1 must provide { transport: "s3", execute }, not a plain ObjectStore (object-store-s3 0.1.0-rc.18 or later)',
    );
  sink.add({ kind: "object-store", id: "object-store", transport: "s3", uri: !!provider.uri }, [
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
                await broker("objectStore", "step", [request.handle, storageStep(action)], signal),
              ),
            signal,
          ),
        );
      },
    ],
  ]);
}

export function registerChannel(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as Channel;
  const broker = sink.invocationBroker;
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
  sink.add(
    descriptor,
    channelMethods(descriptor).map((method) => [
      `channel.${method}`,
      ([value], signal) => runChannel(provider, method, value, signal, broker),
    ]),
  );
}

export function registerDirectory(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as Directory;
  if (typeof provider?.listMembers !== "function") throw new Error("Invalid directory provider");
  const handlers = configuredHandler("directory", provider);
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
  sink.add({ kind: "directory", id: "directory", configured: handlers.length === 2 }, handlers);
}

export function registerWebSearch(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as WebSearchProvider;
  if (typeof provider?.search !== "function") throw new Error("Invalid web search provider");
  const handlers = configuredHandler("web-search", provider);
  handlers.push([
    "web-search.search",
    ([value], signal) => {
      const call = searchRequest(value);
      return runSearch(call, () => provider.search({ ...call, signal }));
    },
  ]);
  sink.add({ kind: "web-search", id: "web-search", configured: handlers.length === 2 }, handlers);
}

export function registerWebFetch(sink: RegistrationSink, impl: unknown): void {
  const provider = impl as WebFetchProvider;
  if (typeof provider?.fetch !== "function") throw new Error("Invalid web fetch provider");
  const broker = sink.invocationBroker;
  const handlers = configuredHandler("web-fetch", provider);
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
  sink.add({ kind: "web-fetch", id: "web-fetch", configured: handlers.length === 2 }, handlers);
}
