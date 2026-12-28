import { validateSandboxPathShape } from "../device-provider.js";
import { parseServiceNetworkAccess } from "../service-network-access.js";
import { parseArgs } from "./args.js";
import { consent, freeze, keys, obj, parseRoots, string, wire } from "./guards.js";
import {
  DEVICE_FEATURES,
  DEVICE_OPS,
  type DeviceBodies,
  type DeviceHello,
  type DeviceOp,
  type DeviceProjectRefusal,
  DeviceProtocolError,
  type DeviceRequestBody,
  type DeviceResponseBody,
} from "./types.js";

function requestBody(value: unknown): DeviceRequestBody {
  const o = obj(value, "request body");
  keys(o, ["op", "args"]);
  const op = string(o.op);
  if (!(DEVICE_OPS as readonly string[]).includes(op))
    throw new DeviceProtocolError(`Unknown operation ${op}`);
  const args = parseArgs(op as DeviceOp, obj(o.args, 'field "args"'));
  return freeze({ op: op as DeviceOp, args });
}

const RESPONSE_KINDS: readonly string[] = [
  "gone",
  "fs_gone",
  "policy",
  "error",
  "denied",
  "unsettled",
  "unknown",
  "invalid",
  "project_refused",
];
const PROJECT_REFUSALS: readonly string[] = ["other-connection", "denied"];

function helloBody(value: unknown): DeviceHello {
  const o = obj(value, "hello body");
  keys(o, ["roots", "sessionIsolation", "features", "home", "consent"]);
  if (typeof o.sessionIsolation !== "boolean")
    throw new DeviceProtocolError('field "sessionIsolation" must be a boolean');
  // optional fields: malformed values are dropped, unknown features ignored
  const features = Array.isArray(o.features)
    ? DEVICE_FEATURES.filter((f) => (o.features as unknown[]).includes(f))
    : undefined;
  const home =
    typeof o.home === "string" && validateSandboxPathShape(o.home).length === 0
      ? o.home
      : undefined;
  return freeze({
    roots: parseRoots(o.roots),
    sessionIsolation: o.sessionIsolation,
    ...(features && { features }),
    ...(home !== undefined && { home }),
    consent: consent(o.consent),
  });
}

function responseBody(value: unknown): DeviceResponseBody {
  const o = obj(value, "response body");
  if (o.ok === true) {
    keys(o, ["ok", "result"]);
    if (!("result" in o)) throw new DeviceProtocolError("A successful response needs a result");
    return freeze({ ok: true, result: o.result });
  }
  if (o.ok !== false) throw new DeviceProtocolError('field "ok" must be a boolean');
  keys(o, ["ok", "error"]);
  const e = obj(o.error, 'field "error"');
  keys(e, e.kind === "project_refused" ? ["kind", "message", "refusal"] : ["kind", "message"]);
  if (typeof e.kind !== "string" || !RESPONSE_KINDS.includes(e.kind))
    throw new DeviceProtocolError("Unknown outcome kind");
  let refusal: DeviceProjectRefusal | undefined;
  if (e.kind === "project_refused") {
    if (typeof e.refusal !== "string" || !PROJECT_REFUSALS.includes(e.refusal))
      throw new DeviceProtocolError("A project_refused outcome needs a known refusal");
    refusal = e.refusal as DeviceProjectRefusal;
  }
  return freeze({
    ok: false,
    error: {
      kind: e.kind as Extract<DeviceResponseBody, { ok: false }>["error"]["kind"],
      message: string(e.message, 8192),
      ...(refusal && { refusal }),
    },
  });
}

function eventBody(value: unknown): DeviceBodies["event"] {
  const o = obj(value, "event body");
  if (o.type === "service.network.access") return wire(() => parseServiceNetworkAccess(o));
  if (o.type === "containment") {
    keys(o, ["type", "containment"]);
    if (o.containment !== "process-group")
      throw new DeviceProtocolError("Invalid containment downgrade");
    return freeze({ type: "containment", containment: "process-group" });
  }
  if (o.type !== "consent") throw new DeviceProtocolError("Unknown event type");
  keys(o, ["type", "consent"]);
  return freeze({ type: "consent", consent: consent(o.consent) });
}

/**
 * Strictly parses one protocol 10 body, as carried by the dial-in envelope frame of type `kind`
 * (`hello`, `event` and `res` from the device, `req` from the kernel), and returns a frozen copy;
 * throws {@link DeviceProtocolError}. The envelope (its ids, deadline and size bound) is checked
 * before: `parseDialInMachineFrame` on the kernel, `parseDialInKernelFrame` on the machine. A
 * device service body ({@link isDeviceServiceOp}) is not a `req` body here.
 */
export function parseDeviceFrame<K extends keyof DeviceBodies>(
  body: unknown,
  kind: K,
): DeviceBodies[K];
export function parseDeviceFrame(
  body: unknown,
  kind: keyof DeviceBodies,
): DeviceBodies[keyof DeviceBodies] {
  // a JSON snapshot: plain data only (no accessor runs twice, no prototype), never aliasing the
  // caller's objects, which the parsed copy freezes
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(body));
  } catch {
    throw new DeviceProtocolError("Body is not JSON data");
  }
  switch (kind) {
    case "hello":
      return helloBody(copy);
    case "req":
      return requestBody(copy);
    case "res":
      return responseBody(copy);
    case "event":
      return eventBody(copy);
    default:
      throw new DeviceProtocolError(`Unknown body kind ${String(kind)}`);
  }
}
