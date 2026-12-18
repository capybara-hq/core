import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { deviceControlFor } from "../child-protocol.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import type { DeviceCall } from "./device-provider.js";

/** Provider methods the host routes through the device broker: one prepared step each.
 * report runs in the child without a step and dial-in callbacks have their own path. An
 * openStream step only opens: the host then holds the stream (device-provider-stream.ts). */
export const DEVICE_WORK_METHODS = [
  "lowerCeiling",
  "stopTree",
  "createFileSystem",
  "destroyFileSystem",
  "destroyFileSystemByName",
  "create",
  "resume",
  "suspend",
  "destroy",
  "destroyByName",
  "exec",
  "startBackground",
  "backgroundStatus",
  "backgroundTail",
  "kill",
  "readFile",
  "writeFile",
  "stat",
  "list",
  "scan",
  "ensureService",
  "serviceStatus",
  "stopService",
  "stopHostService",
  "serviceRequest",
  "syncServiceNetwork",
  "openStream",
] as const satisfies readonly DeviceCall["method"][];
export type DeviceWorkMethod = (typeof DEVICE_WORK_METHODS)[number];
export type DeviceWorkCall = Extract<DeviceCall, { method: DeviceWorkMethod }>;
export type DeviceHostMethod = "report" | DeviceWorkMethod;

export function isDeviceWorkMethod(method: string): method is DeviceWorkMethod {
  return (DEVICE_WORK_METHODS as readonly string[]).includes(method);
}

/** Stops travel on the reserved control path; the host refuses any other pairing. */
export function deviceBrokerMethod(method: DeviceWorkMethod): "step" | "control" {
  return deviceControlFor(`device-provider.${method}`) ? "control" : "step";
}

// Only these methods name the device's sandbox or file system. A service method's name is a
// service ID, bound through its handle instead.
const SANDBOX_NAMED: readonly DeviceHostMethod[] = [
  "createFileSystem",
  "create",
  "destroyByName",
  "destroyFileSystemByName",
];

/** The sandbox name a call carries, which must be the bound device's own. */
export function sandboxNameOf(call: { method: string; args: unknown }): unknown {
  if (!SANDBOX_NAMED.some((m) => m === call.method)) return undefined;
  return (call.args as { name?: unknown }).name;
}

function refused(): never {
  throw new IsolatedRpcError("refused");
}

function signalOf(value: unknown): AbortSignal {
  if (!(value instanceof AbortSignal)) refused();
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) refused();
  return value as Record<string, unknown>;
}

/** The SDK's positional arguments as the codec's named arguments, plus the caller's signal.
 * Read only the named fields: an extra property on an options object never reaches the codec. */
export function deviceCallArgs(
  method: DeviceHostMethod,
  a: readonly unknown[],
): { args: unknown; signal: AbortSignal } {
  switch (method) {
    case "report":
      return { args: { device: a[0] }, signal: signalOf(a[1]) };
    case "lowerCeiling":
      return { args: { device: a[0], lower: a[1] }, signal: signalOf(a[2]) };
    case "createFileSystem": {
      const o = record(a[0]);
      return { args: { name: o.name, limits: o.limits }, signal: signalOf(o.signal) };
    }
    case "destroyFileSystem":
      return { args: { fileSystem: a[0] }, signal: signalOf(a[1]) };
    case "destroyFileSystemByName":
      return { args: { name: a[0] }, signal: signalOf(a[1]) };
    case "create": {
      const o = record(a[0]);
      return {
        args: {
          name: o.name,
          ...(o.image !== undefined && { image: o.image }),
          limits: o.limits,
          fileSystem: o.fileSystem,
          rules: o.rules,
          fence: o.fence,
        },
        signal: signalOf(o.signal),
      };
    }
    case "resume":
      return { args: { h: a[0], rules: record(a[1]).rules }, signal: signalOf(a[2]) };
    case "suspend":
      return { args: { h: a[0] }, signal: signalOf(a[1]) };
    case "destroy":
      return { args: { h: a[0], fence: a[2] }, signal: signalOf(a[1]) };
    case "destroyByName":
      return { args: { name: a[0], fence: a[2] }, signal: signalOf(a[1]) };
    case "exec":
    case "startBackground":
      return { args: { h: a[0], req: a[1] }, signal: signalOf(a[2]) };
    case "backgroundStatus":
      return { args: { h: a[0], tag: record(a[1]).tag }, signal: signalOf(a[2]) };
    case "backgroundTail": {
      const o = record(a[1]);
      return {
        args: { h: a[0], tag: o.tag, fromByte: o.fromByte, maxBytes: o.maxBytes },
        signal: signalOf(a[2]),
      };
    }
    case "kill":
      return { args: { h: a[0], tags: record(a[1]).tags }, signal: signalOf(a[2]) };
    case "readFile": {
      const o = record(a[1]);
      return {
        args: { h: a[0], path: o.path, maxBytes: o.maxBytes, rules: o.rules },
        signal: signalOf(a[2]),
      };
    }
    case "writeFile": {
      const o = record(a[1]);
      return {
        args: { h: a[0], path: o.path, bytes: o.bytes, rules: o.rules },
        signal: signalOf(a[2]),
      };
    }
    case "stat": {
      const o = record(a[1]);
      return { args: { h: a[0], path: o.path, rules: o.rules }, signal: signalOf(a[2]) };
    }
    case "list": {
      const o = record(a[2]);
      return { args: { h: a[0], path: a[1], limit: o.limit }, signal: signalOf(o.signal) };
    }
    case "scan":
      return { args: { h: a[0], base: a[1] }, signal: signalOf(record(a[2]).signal) };
    case "stopTree":
      return { args: { h: a[0], tree: a[1] }, signal: signalOf(a[2]) };
    case "ensureService": {
      const s = record(a[1]);
      const o = record(a[2]);
      return {
        args: {
          h: a[0],
          spec: {
            name: s.name,
            runtime: s.runtime,
            entry: s.entry,
            args: s.args,
            files: s.files,
            ...(s.env !== undefined && { env: s.env }),
            ...(s.host !== undefined && { host: s.host }),
          },
          rules: o.rules,
          ...(o.ifRunning !== undefined && { ifRunning: o.ifRunning }),
          ...(o.placement !== undefined && { placement: o.placement }),
        },
        signal: signalOf(a[3]),
      };
    }
    case "serviceStatus":
    case "stopService":
      return { args: { h: a[0], name: a[1] }, signal: signalOf(a[2]) };
    case "stopHostService":
      return { args: { h: a[0], stop: a[1] }, signal: signalOf(a[2]) };
    case "syncServiceNetwork":
      return { args: { h: a[0], snapshot: a[1] }, signal: signalOf(a[2]) };
    case "openStream":
      return {
        args: { h: a[0], target: { service: record(a[1]).service } },
        signal: signalOf(a[2]),
      };
    case "serviceRequest": {
      const o = record(a[3]);
      return {
        args: {
          h: a[0],
          name: a[1],
          body: a[2],
          timeoutMs: o.timeoutMs,
          ...(o.admission !== undefined && { admission: o.admission }),
          ...(o.route !== undefined && { route: o.route }),
        },
        signal: signalOf(o.signal),
      };
    }
  }
}

type Invoke = (...args: unknown[]) => Promise<unknown>;

/** Call the provider method with the SDK's positional arguments for a parsed call. */
export async function invokeDeviceMethod(
  point: DeviceProvider,
  call: Extract<DeviceCall, { method: DeviceHostMethod }>,
  signal: AbortSignal,
): Promise<unknown> {
  const method = (point as unknown as Record<string, Invoke | undefined>)[call.method];
  if (typeof method !== "function") refused();
  const run = (...args: unknown[]) => method.apply(point, args);
  switch (call.method) {
    case "report":
      return run(call.args.device, signal);
    case "lowerCeiling":
      return run(call.args.device, call.args.lower, signal);
    case "createFileSystem":
      return run({ ...call.args, signal });
    case "destroyFileSystem":
      return run(call.args.fileSystem, signal);
    case "destroyFileSystemByName":
      return run(call.args.name, signal);
    case "create":
      return run({ ...call.args, signal });
    case "resume":
      return run(call.args.h, { rules: call.args.rules }, signal);
    case "suspend":
      return run(call.args.h, signal);
    case "destroy":
      return run(call.args.h, signal, call.args.fence);
    case "destroyByName":
      return run(call.args.name, signal, call.args.fence);
    case "exec":
    case "startBackground":
      return run(call.args.h, call.args.req, signal);
    case "backgroundStatus":
      return run(call.args.h, { tag: call.args.tag }, signal);
    case "backgroundTail": {
      const { h, ...rest } = call.args;
      return run(h, rest, signal);
    }
    case "kill":
      return run(call.args.h, { tags: call.args.tags }, signal);
    case "readFile":
    case "writeFile":
    case "stat": {
      const { h, ...rest } = call.args;
      return run(h, rest, signal);
    }
    case "list":
      return run(call.args.h, call.args.path, { limit: call.args.limit, signal });
    case "scan":
      return run(call.args.h, call.args.base, { signal });
    case "stopTree":
      return run(call.args.h, call.args.tree, signal);
    case "ensureService": {
      const { h, spec, ...opts } = call.args;
      return run(h, spec, opts, signal);
    }
    case "serviceStatus":
    case "stopService":
      return run(call.args.h, call.args.name, signal);
    case "stopHostService":
      return run(call.args.h, call.args.stop, signal);
    case "syncServiceNetwork":
      return run(call.args.h, call.args.snapshot, signal);
    case "openStream":
      return run(call.args.h, { service: call.args.target.service }, signal);
    case "serviceRequest": {
      const { h, name, body, ...opts } = call.args;
      return run(h, name, body, { ...opts, signal });
    }
  }
}
