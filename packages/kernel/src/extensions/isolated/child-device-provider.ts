import type { DeviceProvider, DeviceRef } from "@capybara-hq/plugin-sdk";
import { declaredProvider } from "../../ctx/device-provider-check.js";
import type { InvokeBroker } from "./child-streams.js";
import { deviceBrokerMethod, isDeviceWorkMethod } from "./codecs/device-arguments.js";
import type { DeviceCall, DeviceOutcome } from "./codecs/device-provider.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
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
    if (method === "report" && args.length === 1) {
      const call = args[0] as DeviceCall;
      if (call.method !== "report") return refuse();
      return {
        method,
        ok: true,
        value: await provider.report(call.args.device as DeviceRef, signal),
      };
    }
    if (
      !isDeviceWorkMethod(method) ||
      !methods.includes(method) ||
      args.length !== 3 ||
      typeof args[0] !== "string"
    )
      return refuse();
    const call = args[2] as DeviceCall;
    if (call.method !== method) return refuse();
    const reply = await broker<{ ok: true; value: DeviceOutcome } | { ok: false }>(
      "device",
      deviceBrokerMethod(method),
      [args[0], args[1]],
      signal,
    );
    if (!reply?.ok || reply.value.method !== method) return refuse();
    if (!reply.value.ok || method !== "lowerCeiling" || !provider.lowerCeiling)
      // The host built and sent this request and holds the observed outcome. The child
      // relays the projection unchanged; any other value fails the host's exact match.
      return reply.value;
    signal.throwIfAborted();
    const lower = call as Extract<DeviceCall, { method: "lowerCeiling" }>;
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
