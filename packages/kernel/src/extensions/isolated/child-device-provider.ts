import type { DeviceProvider, DeviceRef } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { declaredProvider } from "../../ctx/device-provider-check.js";
import type { InvokeBroker } from "./child-streams.js";
import {
  type DeviceMethod,
  type DeviceOutcome,
  describeDeviceProvider,
  parseDeviceCall,
} from "./codecs/device-provider.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

// Only the host knows the reviewed manifest. It validates this snapshot again
// before binding and compares every serving lane with the registration lane.
export function childDeviceProvider(value: DeviceProvider, broker: InvokeBroker) {
  const descriptor = describeDeviceProvider(
    "fixture",
    value,
    value.dialIn ? { protocol: DEVICE_DIAL_IN_PROTOCOL } : undefined,
  );
  const provider = declaredProvider(value);
  async function invoke(method: DeviceMethod, args: unknown[], signal: AbortSignal) {
    if (method === "report" && args.length === 1) {
      const call = parseDeviceCall(args[0], { descriptor });
      if (call.method !== "report") return refuse();
      return {
        method,
        ok: true,
        value: await provider.report(call.args.device as DeviceRef, signal),
      };
    }
    if (
      method !== "lowerCeiling" ||
      !provider.lowerCeiling ||
      args.length !== 3 ||
      typeof args[0] !== "string"
    )
      return refuse();
    const call = parseDeviceCall(args[2], { descriptor });
    if (call.method !== method) return refuse();
    const reply = await broker<{ ok: true; value: DeviceOutcome } | { ok: false }>(
      "device",
      "step",
      [args[0], args[1]],
      signal,
    );
    if (!reply?.ok || reply.value.method !== method) return refuse();
    if (!reply.value.ok) return reply.value;
    signal.throwIfAborted();
    const ack = await provider.lowerCeiling(call.args.device as DeviceRef, call.args.lower, signal);
    // The host accepts only an exact match to the independent machine receipt.
    return { method, ok: true, value: ack };
  }
  return {
    descriptor: { declarations: descriptor.declarations, methods: descriptor.methods },
    invoke,
  };
}
