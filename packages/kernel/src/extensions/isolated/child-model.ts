import {
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelProvider,
  type ModelRequest,
} from "@capybara-hq/plugin-sdk";
import { writeModelStream } from "./child-streams.js";
import { checkedModelEvents, MODEL_EVENTS } from "./codecs/model-events.js";
import { readModelInput } from "./codecs/model-input.js";
import {
  type ModelResultCall,
  writeInlineEmbedding,
  writeModelResult,
} from "./codecs/model-results.js";
import { providerConfig } from "./codecs/provider-config.js";
import { IsolatedRpcError } from "./rpc-frame.js";
import type { StreamWriter } from "./rpc-stream.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * The child's one model registration (`ctx.provide("model-provider@2", …)`, once, during setup): a
 * plain object with own `listModels` and `stream` functions and optional `embed` and
 * `generateImage`, nothing else. No functions, user-defined names or selected RPC methods cross
 * registration: only the descriptor of which optional methods exist.
 */
export function modelProviderRegistration() {
  let provider:
    | Readonly<{
        listModels: ModelProvider["listModels"];
        stream: ModelProvider["stream"];
        embed?: NonNullable<ModelProvider["embed"]>;
        generateImage?: NonNullable<ModelProvider["generateImage"]>;
      }>
    | undefined;
  let closed = false;
  return {
    provide(point: string, implementation: unknown) {
      if (closed) refuse();
      // A caught contract error must not let setup publish a previous provider.
      closed = true;
      if (
        provider ||
        point !== MODEL_PROVIDER_EXTENSION_POINT_V2 ||
        !implementation ||
        typeof implementation !== "object" ||
        Object.getPrototypeOf(implementation) !== Object.prototype
      )
        refuse();
      const methods = Object.getOwnPropertyDescriptors(implementation);
      for (const key of Reflect.ownKeys(methods)) {
        if (
          typeof key !== "string" ||
          !["listModels", "stream", "embed", "generateImage"].includes(key) ||
          typeof methods[key]?.value !== "function"
        )
          refuse();
      }
      if (!Object.hasOwn(methods, "listModels") || !Object.hasOwn(methods, "stream")) refuse();
      provider = Object.freeze({
        listModels: methods.listModels?.value,
        stream: methods.stream?.value,
        ...(Object.hasOwn(methods, "embed") && { embed: methods.embed?.value }),
        ...(Object.hasOwn(methods, "generateImage") && {
          generateImage: methods.generateImage?.value,
        }),
      });
      closed = false;
    },
    finish() {
      if (closed) refuse();
      closed = true;
      if (!provider) refuse();
      return {
        provider,
        descriptor: {
          point: MODEL_PROVIDER_EXTENSION_POINT_V2,
          listModels: true,
          stream: true,
          embed: Object.hasOwn(provider, "embed"),
          generateImage: Object.hasOwn(provider, "generateImage"),
        },
      };
    },
  };
}

export type RegisteredModel = ReturnType<ReturnType<typeof modelProviderRegistration>["finish"]>;

export async function invokeChildModel(
  { provider }: RegisteredModel,
  callback: string,
  args: unknown[],
  context: { signal: AbortSignal; orgId?: string },
  read: (frame: unknown) => Promise<unknown>,
  transfer?: { method: string; writer: StreamWriter },
  discovery?: import("@capybara-hq/plugin-sdk").ArkDiscovery["listEndpoints"],
) {
  if (
    args.length !== 2 ||
    (!context.orgId && callback !== "model-provider.listModels") ||
    (transfer
      ? callback !== `model-provider.${transfer.method.slice("model.".length)}`
      : callback !== "model-provider.embed")
  )
    refuse();
  const opts = { ...context, ...providerConfig(args[1]) };
  const input = await readModelInput(args[0], read);
  opts.signal.throwIfAborted();
  if (callback === "model-provider.stream" && transfer) {
    return writeModelStream(
      checkedModelEvents(() => provider.stream(input as ModelRequest, opts)),
      transfer.writer,
      opts.signal,
      MODEL_EVENTS,
    );
  }
  const call = input as ModelResultCall;
  if (!call || callback !== `model-provider.${call.method}`) refuse();
  if (!transfer) {
    const embed = provider.embed;
    if (!embed || call.method !== "embed") refuse();
    return writeInlineEmbedding(() => embed(call.request, opts));
  }
  return writeModelResult(
    call,
    async () => {
      switch (call.method) {
        case "listModels":
          if (discovery && Object.hasOwn(opts.credentialPresent, "ark-v1:ListEndpoints")) {
            const { "ark-v1:ListEndpoints": management, ...credentialPresent } =
              opts.credentialPresent;
            return provider.listModels({
              ...opts,
              credentialPresent,
              arkDiscovery: { present: management === true, listEndpoints: discovery },
            });
          }
          return provider.listModels(opts);
        case "embed":
          if (provider.embed) return provider.embed(call.request, opts);
          break;
        case "generateImage":
          if (provider.generateImage) return provider.generateImage(call.request, opts);
          break;
      }
      refuse();
    },
    transfer.writer,
  );
}
