import type {
  Directory,
  ExtensionContext,
  PushDeliveryResponse,
  PushDeliveryTemplate,
} from "@capybara-hq/plugin-sdk";
import type { ChildConnectorSessions } from "../child-connector.js";
import type { ChildCallback } from "../child-protocol.js";
import type { InvokeBroker } from "../child-streams.js";
import { configuredReply, providerConfig } from "../codecs/provider-config.js";
import type { ChildTarget } from "../codecs/target-wire.js";

export type Handler = (
  args: unknown[],
  signal: AbortSignal,
  config: unknown,
) => unknown | Promise<unknown>;

export type Runners = Pick<ExtensionContext, "hooks" | "http" | "provide" | "setup" | "tools">;

export interface RegistrationSink {
  add(descriptor: ChildCallback, handlers: [string, Handler][]): void;
  nextOrdinal(): number;
  readPreview?: ((handle: string, size: number) => Promise<Uint8Array>) | undefined;
  deliverPush?:
    | ((handle: string, template: PushDeliveryTemplate) => Promise<PushDeliveryResponse>)
    | undefined;
  invocationBroker?: InvokeBroker | undefined;
  connectors?: ChildConnectorSessions | undefined;
  target?: ChildTarget | undefined;
}

export function withCall<T>(value: unknown, signal: AbortSignal, config: unknown): T {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("The isolated call context is invalid");
  return { ...value, config, signal } as T;
}

export function configuredHandler(
  point: string,
  provider: Pick<Directory, "configured">,
): [string, Handler][] {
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
export function functionKeys(value: object): string[] {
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
