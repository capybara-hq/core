import {
  assertDeviceProviderDeclarations,
  type DeviceProvider,
  type DeviceRef,
} from "@capybara-hq/plugin-sdk";
import { declaredProvider, E2B_DEVICE_METHODS } from "../../ctx/device-provider-check.js";
import type { InvokeBroker } from "./child-streams.js";
import {
  type DeviceWorkMethod,
  deviceBrokerMethod,
  isDeviceWorkMethod,
} from "./codecs/device-arguments.js";
import type { DeviceCall, DeviceOutcome } from "./codecs/device-provider.js";
import { receiveDeviceCallback } from "./device-callback.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/** Relays one host ticket `{ step, localIds }` and returns the host's outcome for that method. */
async function relay(
  broker: InvokeBroker,
  method: DeviceWorkMethod,
  args: unknown[],
  signal: AbortSignal,
): Promise<DeviceOutcome> {
  if (args.length !== 3 || typeof args[0] !== "string") return refuse();
  const call = args[2] as DeviceCall;
  if (call?.method !== method) return refuse();
  type Reply = { ok: true; value: DeviceOutcome } | { ok: false } | { waiting: string };
  let reply = await broker<Reply>("device", deviceBrokerMethod(method), [args[0], args[1]], signal);
  while (reply && "waiting" in reply) {
    signal.throwIfAborted();
    if (typeof reply.waiting !== "string") return refuse();
    reply = await broker<Reply>(
      "device",
      deviceBrokerMethod(method),
      [reply.waiting, null],
      signal,
    );
  }
  if (!reply?.ok || reply.value.method !== method) return refuse();
  // The host built and sent this request and holds the observed outcome. The child
  // relays the projection unchanged; any other value fails the host's exact match.
  return reply.value;
}

/**
 * The brokered E2B provider (spec §2): `{ transport: "e2b", declarations }` and nothing else.
 * The kernel builds and sends every E2B request and serves `report` itself. The child only
 * relays tickets, so commands, bytes, output and the API key never reach it.
 */
export function childE2bProvider(value: unknown, broker: InvokeBroker) {
  if (!value || typeof value !== "object") return refuse();
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== 2 ||
    !keys.includes("transport") ||
    !keys.includes("declarations") ||
    Reflect.get(value, "transport") !== "e2b"
  )
    return refuse();
  const declarations = assertDeviceProviderDeclarations(Reflect.get(value, "declarations"));
  const methods: string[] = [...E2B_DEVICE_METHODS];
  async function invoke(method: string, args: unknown[], signal: AbortSignal) {
    if (!isDeviceWorkMethod(method) || !methods.includes(method)) return refuse();
    return relay(broker, method, args, signal);
  }
  return { descriptor: { transport: "e2b" as const, declarations, methods }, invoke };
}

// The host checks this snapshot against the closed SDK method set and the
// reviewed manifest. Keep the host codec and its protocol dependencies out of
// the child graph. Never turn an arbitrary callback name into a property lookup.
export function childDeviceProvider(value: DeviceProvider, broker: InvokeBroker) {
  const provider = declaredProvider(value);
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(provider, key)) refuse();
  }
  const methods = Object.keys(provider).filter((key) => key !== "declarations" && key !== "dialIn");
  if (provider.dialIn !== undefined) {
    const callbacks = provider.dialIn;
    const names = ["onHello", "onFrame", "onClose"] as const;
    if (
      !callbacks ||
      typeof callbacks.onHello !== "function" ||
      Object.keys(callbacks).some((key) => !names.some((name) => name === key))
    )
      refuse();
    for (const name of names) {
      const handler = callbacks[name];
      if (handler === undefined) continue;
      if (typeof handler !== "function") refuse();
      methods.push(`dialIn.${name}`);
    }
  }
  // revision.ts parses the call with the branded descriptor before sending it.
  // The private host pipe is the only source of these arguments.
  async function invoke(method: string, args: unknown[], signal: AbortSignal) {
    if (
      provider.dialIn &&
      args.length === 1 &&
      methods.includes(method) &&
      (method === "dialIn.onHello" || method === "dialIn.onFrame" || method === "dialIn.onClose")
    ) {
      return receiveDeviceCallback(
        args[0],
        signal,
        provider.dialIn,
        ({ handle }) => broker("dialIn", "pull", [handle], signal),
        method,
      );
    }
    if (method === "report" && args.length === 1) {
      const call = args[0] as DeviceCall;
      if (call.method !== "report") return refuse();
      return {
        method,
        ok: true,
        value: await provider.report(call.args.device as DeviceRef, signal),
      };
    }
    if (!isDeviceWorkMethod(method) || !methods.includes(method)) return refuse();
    const value = await relay(broker, method, args, signal);
    if (!value.ok || method !== "lowerCeiling" || !provider.lowerCeiling) return value;
    signal.throwIfAborted();
    const lower = args[2] as Extract<DeviceCall, { method: "lowerCeiling" }>;
    const ack = await provider.lowerCeiling(
      lower.args.device as DeviceRef,
      lower.args.lower,
      signal,
    );
    // The host accepts only an exact match to the independent machine receipt.
    return { method, ok: true, value: ack };
  }
  return {
    descriptor: { declarations: provider.declarations, methods },
    invoke,
  };
}
