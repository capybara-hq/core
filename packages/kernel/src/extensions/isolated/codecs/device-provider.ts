import { isDeepStrictEqual } from "node:util";
import * as sdk from "@capybara-hq/plugin-sdk";
import { parseDeviceServiceRules, parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import { checkDeviceProvider, E2B_DEVICE_METHODS } from "../../../ctx/device-provider-check.js";
import {
  DOCKER_TRANSPORT_DECLARATIONS,
  DOCKER_TRANSPORT_METHODS,
} from "../../../sandbox/provider-transports/docker.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { deviceJson } from "./device-controls.js";
import {
  checkDeviceFailure,
  type DeviceFailure,
  deviceDiagnostic,
  deviceErrorText,
  parseDeviceError,
} from "./device-provider-errors.js";
import { envName, plain, relative } from "./device-service-spec.js";
import { type CodecMethod, codecValue, type ExtensionCodec } from "./index.js";

type Callback = keyof NonNullable<sdk.DeviceProvider["dialIn"]>;
export type DeviceMethod =
  | Exclude<keyof sdk.DeviceProvider, "declarations" | "dialIn">
  | `dialIn.${Callback}`;
const unary = { maxTimeoutMs: 60_000 };
const brief = { maxTimeoutMs: 10_000 };
const leased = { maxTimeoutMs: 24 * 60 * 60 * 1000, lease: true } as const;
const methods = {
  report: brief,
  lowerCeiling: unary,
  stopTree: unary,
  createFileSystem: unary,
  destroyFileSystem: unary,
  destroyFileSystemByName: unary,
  create: unary,
  resume: unary,
  suspend: unary,
  destroy: unary,
  destroyByName: unary,
  exec: leased,
  startBackground: unary,
  backgroundStatus: unary,
  backgroundTail: unary,
  kill: unary,
  readFile: leased,
  writeFile: leased,
  stat: unary,
  list: unary,
  scan: unary,
  ensureService: unary,
  serviceStatus: unary,
  stopService: unary,
  stopHostService: unary,
  serviceRequest: unary,
  syncServiceNetwork: unary,
  openStream: leased,
  "dialIn.onHello": brief,
  "dialIn.onFrame": unary,
  "dialIn.onClose": unary,
} satisfies Record<DeviceMethod, CodecMethod>;

// Lease selection is private to the scheduler. A variant is never an advertised provider method.
export const deviceProviderCodec = {
  point: sdk.DEVICE_PROVIDER_EXTENSION_POINT,
  methods: {
    ...methods,
    "createFileSystem.leased": leased,
    "destroyFileSystem.leased": leased,
    "destroyFileSystemByName.leased": leased,
    "create.leased": leased,
    "resume.leased": leased,
    "suspend.leased": leased,
    "destroy.leased": leased,
    "destroyByName.leased": leased,
    "ensureService.leased": leased,
    "serviceRequest.leased": leased,
    "startBackground.leased": leased,
  },
} as const satisfies ExtensionCodec;
/** Only the host can select a leased variant. The advertised method stays unchanged. */
export function scheduledDeviceMethod(method: DeviceMethod, localBudgetMs: number | undefined) {
  if (
    method === "ensureService" &&
    localBudgetMs !== undefined &&
    localBudgetMs > unary.maxTimeoutMs
  )
    return "ensureService.leased";
  return method === "serviceRequest" &&
    localBudgetMs !== undefined &&
    localBudgetMs > unary.maxTimeoutMs
    ? "serviceRequest.leased"
    : method;
}
const methodNames = Object.keys(methods) as DeviceMethod[];
const method = z.enum(methodNames);
function invalid(): never {
  throw new IsolatedRpcError("invalid");
}
function checked<T>(fn: () => T): T {
  try {
    return fn();
  } catch {
    return invalid();
  }
}

// Local validation is lost on serialization. Each receiver checks the descriptor against
// its own manifest before using it for dispatch.
const validated = Symbol("validated device provider");
const descriptor = z.strictObject({
  declarations: z.unknown(),
  methods: z.array(method).max(methodNames.length),
  transport: z.literal("e2b").optional(),
});
// The kernel owns device-e2b's tables and identity (spec §2): its isolated revision registers
// only the brokered transport, and only device-e2b may.
const E2B_PLUGIN = "device-e2b";
export function parseDeviceDescriptor(
  plugin: string,
  value: unknown,
  dialIn?: { protocol: string },
) {
  const raw = codecValue(descriptor, value);
  const declarations = transportDeclarations(
    plugin,
    sdk.assertDeviceProviderDeclarations(raw.declarations),
  );
  if (new Set(raw.methods).size !== raw.methods.length) invalid();
  // device-docker gets the transport's methods only (its declarations above, likewise).
  const supported = new Set(
    plugin === "device-docker"
      ? raw.methods.filter((m) => DOCKER_TRANSPORT_METHODS.has(m))
      : raw.methods,
  );
  const e2b = raw.transport === "e2b";
  if (e2b !== (plugin === E2B_PLUGIN)) invalid();
  if (
    e2b &&
    (supported.size !== E2B_DEVICE_METHODS.length ||
      !E2B_DEVICE_METHODS.every((key) => supported.has(key)))
  )
    invalid();
  const impl: Record<string, unknown> = { declarations };
  const callbacks: Record<string, unknown> = {};
  for (const key of supported) {
    if (key.startsWith("dialIn.")) callbacks[key.slice(7)] = invalid;
    else impl[key] = invalid;
  }
  if (Object.keys(callbacks).length) impl.dialIn = callbacks;
  checkDeviceProvider(plugin, impl, dialIn);
  const snapshot = {
    [validated]: true as const,
    local: plugin === "device-local",
    docker: plugin === "device-docker",
    declarations,
    methods: Object.freeze(methodNames.filter((key) => supported.has(key))),
    ...(e2b && { transport: "e2b" as const }),
  };
  Object.defineProperty(snapshot, validated, { enumerable: false });
  Object.defineProperty(snapshot, "local", { enumerable: false });
  Object.defineProperty(snapshot, "docker", { enumerable: false });
  return Object.freeze(snapshot);
}

/**
 * device-docker's work is served by the kernel's `dockerTransport` in both placements, so its
 * declarations are the transport's, not the child's (spec 2026-12-19 docker production transport
 * §2.1, Must fix 8): a revision that claims a capability the transport does not enforce is
 * refused, and one that claims less is given the transport's set.
 */
function transportDeclarations(plugin: string, declared: sdk.DeviceProviderDeclarations) {
  if (plugin !== "device-docker") return declared;
  for (const key of Object.keys(declared) as (keyof sdk.DeviceProviderDeclarations)[])
    if (declared[key] && !DOCKER_TRANSPORT_DECLARATIONS[key]) invalid();
  return { ...DOCKER_TRANSPORT_DECLARATIONS };
}

export function describeDeviceProvider(
  plugin: string,
  value: unknown,
  dialIn?: { protocol: string },
) {
  if (!value || typeof value !== "object") invalid();
  const supported: DeviceMethod[] = [];
  const collect = (target: object, prefix: string) => {
    for (const key of Object.keys(target)) {
      if (!prefix && (key === "declarations" || key === "dialIn")) continue;
      if (key.includes(".") || !Object.hasOwn(methods, prefix + key)) invalid();
    }
    for (const key of methodNames) {
      if (key.startsWith("dialIn.") !== Boolean(prefix)) continue;
      const fn = Reflect.get(target, key.slice(prefix.length));
      if (fn === undefined) continue;
      if (typeof fn !== "function") invalid();
      supported.push(key);
    }
  };
  collect(value, "");
  const callbacks = Reflect.get(value, "dialIn");
  if (callbacks !== undefined) {
    if (!callbacks || typeof callbacks !== "object" || typeof callbacks.onHello !== "function")
      invalid();
    collect(callbacks, "dialIn.");
  }
  return parseDeviceDescriptor(
    plugin,
    { declarations: Reflect.get(value, "declarations"), methods: supported },
    dialIn,
  );
}

const object = z.strictObject;
const size = z.int().nonnegative();
const positive = z.int().positive();
const id = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v));
const service = z.string().regex(sdk.DEVICE_SERVICE_ID_RE);
const path = z
  .string()
  .refine((v) => !sdk.validateSandboxPathShape(v).length && !v.split("/").includes("."));
const root = path.refine((v) => !v.endsWith("/"));
const roots = object({ workspace: root, skills: root, tmp: root });
const fence = object({ token: size });
const fileSystem = object({ id });
const instance = object({ id, roots: roots.optional() });
const stored = instance.extend({
  generation: z
    .string()
    .regex(/^[0-9]{1,16}$/)
    .optional(),
});
const h = stored.extend({ networkFence: fence.optional() });
const device = object({ deviceId: id, orgId: id, handle: stored.nullable() });
const name = z.string().regex(/^cap-device-[a-zA-Z0-9_-]+$/);
const limits = object({
  cpu: z.number().positive(),
  memoryMb: positive,
  diskMb: positive,
  maxCommandSeconds: positive,
});
const rules = z
  .unknown()
  .transform(sdk.parseOperationRules)
  .refine((v) => !v.outsideSandbox);
const baseline = rules.refine(
  (v) => v.privateHosts.length === 0 && (v.writeRoots === "instance" || v.writeRoots.length === 0),
);
const tag = z.string().refine((v) => sdk.deviceExecTagTime(v) !== null);
const tags = z
  .array(tag)
  .max(1000)
  .refine((v) => new Set(v).size === v.length);
const req = z.unknown().transform(sdk.parseExecRequest);
const bytes = z.instanceof(Uint8Array).transform((v) => Uint8Array.from(v));
const body = bytes.refine((v) => v.byteLength <= sdk.DEVICE_SERVICE_MAX_MESSAGE);
const connection = object({ orgId: id, machineId: id, connectionId: id }).readonly();
const callback = { deviceId: id, connection };
const spec = object({
  name: service,
  runtime: z.literal("node"),
  entry: plain,
  args: z.array(plain),
  files: z.record(relative, bytes),
  env: z.record(envName, plain).optional(),
  host: z.literal(true).optional(),
});
const placement = object({ placementId: id, generation: positive });
const args = {
  report: object({ device }),
  lowerCeiling: object({ device, lower: z.unknown().transform(sdk.parseLowerCeiling) }),
  createFileSystem: object({ name, limits }),
  destroyFileSystem: object({ fileSystem }),
  destroyFileSystemByName: object({ name }),
  create: object({ name, image: id.optional(), limits, fileSystem, rules: baseline, fence }),
  resume: object({ h, rules: baseline }),
  suspend: object({ h }),
  destroy: object({ h, fence: fence.nullable() }),
  destroyByName: object({ name, fence: fence.nullable() }),
  exec: object({ h, req: req.refine((r) => !r.background) }),
  startBackground: object({ h, req: req.refine((r) => !!r.background) }),
  backgroundStatus: object({ h, tag }),
  backgroundTail: object({
    h,
    tag,
    fromByte: size,
    maxBytes: positive
      .min(sdk.DEVICE_BACKGROUND_TAIL_MIN_BYTES)
      .max(sdk.DEVICE_BACKGROUND_TAIL_MAX_BYTES),
  }),
  kill: object({ h, tags: tags.min(1) }),
  readFile: object({ h, path, maxBytes: size, rules }),
  stat: object({ h, path, rules }),
  writeFile: object({ h, path, bytes, rules }).refine(
    (v) =>
      v.rules.writeRoots === "instance" ||
      v.rules.writeRoots.some((p) => v.path === p || v.path.startsWith(`${p}/`)),
  ),
  list: object({ h, path, limit: positive.max(sdk.MAX_DEVICE_LIST_ENTRIES) }),
  scan: object({ h, base: path }),
  ensureService: object({
    h,
    spec,
    rules: baseline,
    ifRunning: z.boolean().optional(),
    placement: placement.optional(),
  }).refine((v) => {
    const s = v.spec;
    sdk.parseServicePlacement(v.placement, { host: s.host, ifRunning: v.ifRunning });
    if (v.rules.writeRoots !== "instance") parseDeviceServiceRules(v.rules);
    if (v.ifRunning)
      return !s.host && !s.env && !s.entry && !s.args.length && !Object.keys(s.files).length;
    return Object.hasOwn(s.files, s.entry) && (!s.host || !s.env);
  }),
  stopService: object({ h, name: service }),
  serviceStatus: object({ h, name: service }),
  serviceRequest: object({
    h,
    name: service,
    body,
    timeoutMs: positive,
    admission: z.unknown().transform(sdk.parseServiceAdmission).optional(),
    route: z.unknown().transform(sdk.parseServiceNetworkRoute).optional(),
  }).refine((v) => !v.admission || (!v.route && v.admission.service === v.name)),
  openStream: object({ h, target: object({ service }) }),
  syncServiceNetwork: object({
    h,
    snapshot: z.unknown().transform(sdk.parseServiceNetworkSnapshot),
  }),
  stopTree: object({ h, tree: z.unknown().transform((v) => sdk.parseTreeStop(v)) }),
  stopHostService: object({ h, stop: z.unknown().transform((v) => sdk.parseHostServiceStop(v)) }),
  "dialIn.onHello": object({ ...callback, hello: z.unknown() }),
  "dialIn.onFrame": object({ ...callback, frame: z.unknown() }),
  "dialIn.onClose": object({
    ...callback,
    reason: z.enum(["offline", "replaced", "revoked", "deleted"]),
  }),
} satisfies Record<DeviceMethod, z.ZodType>;

export type DeviceCall = {
  [K in DeviceMethod]: { method: K; args: z.infer<(typeof args)[K]> };
}[DeviceMethod];
const request = object({ method, args: z.unknown() });
type Bounds = {
  maxWriteBytes?: number;
  maxFrameBytes?: number;
  descriptor: ReturnType<typeof parseDeviceDescriptor>;
};

// After reassembly, binary leaves are the only exception to the plain JSON data contract.
// Avoid reading accessors or accepting fields that JSON or the schema would silently omit.
function checkData(value: unknown, depth = 0): void {
  if (depth > 64) invalid();
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (typeof value !== "object") invalid();
  if (value instanceof Uint8Array) return;
  const proto = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  const keys = Reflect.ownKeys(value);
  if (array) {
    if (proto !== Array.prototype || keys.length !== value.length + 1) invalid();
  } else if (proto !== Object.prototype && proto !== null) invalid();
  for (const key of keys) {
    if (array && key === "length") continue;
    if (typeof key !== "string" || key === "__proto__" || (array && !/^(0|[1-9][0-9]*)$/.test(key)))
      invalid();
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !("value" in field)) invalid();
    checkData(field.value, depth + 1);
  }
}

function extractCallHandle(a: DeviceCall["args"]) {
  if ("h" in a) return a.h;
  if ("device" in a) return a.device.handle;
  return null;
}

function extractCallPolicy(a: DeviceCall["args"]) {
  if ("req" in a) return a.req.rules;
  if ("rules" in a) return a.rules;
  return undefined;
}

function checkDeclaredCall(call: DeviceCall, descriptor: ReturnType<typeof parseDeviceDescriptor>) {
  if (!descriptor.methods.includes(call.method)) invalid();
  const d = descriptor.declarations;
  if (
    (((call.method === "list" || call.method === "scan") && !descriptor.docker) ||
      call.method === "lowerCeiling") &&
    !d.owner
  )
    invalid();
  if (call.method === "ensureService" && call.args.spec.host && !d.hostServices) invalid();
  const a = call.args;
  // Full-access device-local persists its own binding generation. After a placement
  // change the broker fences by instance creation time and connection instead.
  // Remove only this validated field from the parsed copy before sending the call.
  const handle = extractCallHandle(a);
  if (handle?.generation !== undefined) {
    if (!descriptor.local || !handle.roots) invalid();
    Reflect.deleteProperty(handle, "generation");
  }
  if ("req" in a && (a.req.authoritySource !== undefined) !== d.owner) invalid();
  const policy = extractCallPolicy(a);
  if (!policy) return;
  if (
    (policy.writeRoots === "instance") === d.owner ||
    (policy.outsideSandbox && !d.outsideSandbox) ||
    (policy.privateHosts.length && !d.privateHosts) ||
    (policy.publicNetwork !== "open" && !d.egressAllowlist)
  )
    invalid();
  if (d.egressAllowlist && "h" in a && !a.h.networkFence) invalid();
}

// Logical, reassembled values only. The exchange owns credit, allocation and framing.
export function parseDeviceCall(value: unknown, bounds: Bounds): DeviceCall {
  return checked(() => {
    if (!bounds?.descriptor?.[validated]) invalid();
    checkData(value);
    const envelope = codecValue(request, value);
    const schema: z.ZodType = args[envelope.method];
    const call = { method: envelope.method, args: codecValue(schema, envelope.args) } as DeviceCall;
    checkDeclaredCall(call, bounds.descriptor);
    switch (call.method) {
      case "writeFile":
        if (call.args.bytes.byteLength > codecValue(size, bounds.maxWriteBytes)) invalid();
        break;
      case "dialIn.onHello":
      case "dialIn.onFrame": {
        const payload = call.method === "dialIn.onHello" ? call.args.hello : call.args.frame;
        const copy: unknown = JSON.parse(
          deviceJson(payload, codecValue(positive, bounds.maxFrameBytes)),
        );
        if (call.method === "dialIn.onHello") call.args.hello = copy;
        else call.args.frame = copy;
        break;
      }
    }
    return call;
  });
}

type ProviderResult<K extends DeviceMethod> = K extends `dialIn.${infer C extends Callback}`
  ? Awaited<ReturnType<NonNullable<NonNullable<sdk.DeviceProvider["dialIn"]>[C]>>>
  : K extends keyof sdk.DeviceProvider
    ? Awaited<ReturnType<Extract<sdk.DeviceProvider[K], (...args: never[]) => unknown>>>
    : never;
type DeviceValue<K extends DeviceMethod> = K extends "openStream"
  ? { ready: true }
  : ProviderResult<K> extends void
    ? null
    : ProviderResult<K>;
export type DeviceOutcome =
  | { [K in DeviceMethod]: { method: K; ok: true; value: DeviceValue<K> } }[DeviceMethod]
  | { method: DeviceMethod; ok: false; error: DeviceFailure };

const success = object({ method, ok: z.literal(true), value: z.unknown() });
const failure = object({ method, ok: z.literal(false), error: z.unknown() });
const response = z.discriminatedUnion("ok", [success, failure]);
const iso = z.iso.datetime({ offset: true });
const status = object({
  name: service,
  state: z.enum(["running", "stopped"]),
  startedAt: iso.nullable(),
  stateDir: path,
  codeDir: path.optional(),
  filesDigest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
});
const hello = z.discriminatedUnion("ok", [
  object({ ok: z.literal(true) }),
  object({ ok: z.literal(false), code: deviceErrorText, message: deviceErrorText }),
]);
const listing = object({
  entries: z
    .array(
      object({
        name: z
          .string()
          .min(1)
          .refine(
            (v) => !v.includes("/") && v !== "." && !sdk.validateSandboxPathShape(`/${v}`).length,
          ),
        isDir: z.boolean(),
      }),
    )
    .max(sdk.MAX_DEVICE_LIST_ENTRIES),
  truncated: z.boolean(),
}).nullable();
const scan = z
  .array(object({ path, suggestedName: z.string().refine(sdk.isDeviceProjectName) }))
  .max(sdk.MAX_DEVICE_SCAN_RESULTS);

// The SDK's display parser clips malformed merge data. Reject it on the wire before clipping.
const paths = z.array(path).max(sdk.EXEC_DROPPED_MAX);
const count = size.max(sdk.EXEC_MERGE_COUNT_MAX);
const merge = z.looseObject({
  dropped: paths.optional(),
  droppedCount: count.optional(),
  conflicts: paths.optional(),
  conflictCount: count.optional(),
  mergeError: deviceDiagnostic.max(sdk.EXEC_MERGE_ERROR_MAX).optional(),
});
function checkMerge(value: unknown, method: "exec" | "backgroundStatus") {
  const v = codecValue(merge, value);
  const exited = method === "exec" || v.state === "exited";
  for (const [list, total] of [
    [v.dropped, v.droppedCount],
    [v.conflicts, v.conflictCount],
  ] as const) {
    if (total !== undefined && total < (list?.length ?? 0)) invalid();
    if (!exited && (list !== undefined || total !== undefined || v.mergeError !== undefined))
      invalid();
  }
}

// Invalid input bytes can each expand to U+FFFD. Never use decoded length as a cursor.
function checkOutput(result: { stdout: string; stderr: string }, limit: number) {
  let min = 0;
  for (const text of [result.stdout, result.stderr]) {
    const length = Buffer.byteLength(text);
    if (length > 3 * limit || Buffer.from(text).toString() !== text) invalid();
    min += length - 2 * (text.match(/�/g)?.length ?? 0);
  }
  if (min > limit) invalid();
}

function parseListResult(limit: number, value: unknown) {
  const result = codecValue(listing, value);
  if (!result) return null;
  const { entries, truncated } = result;
  if (entries.length > limit || (truncated && entries.length !== limit)) invalid();
  let prev = "";
  for (const entry of entries) {
    if (entry.name <= prev) invalid();
    prev = entry.name;
  }
  return result;
}

function parseScanResult(rawBase: string, value: unknown) {
  const items = codecValue(scan, value);
  const base = rawBase.replace(/\/$/, "");
  let prev = "";
  for (const item of items) {
    if (item.path <= prev || item.suggestedName !== item.path.split("/").at(-1)) invalid();
    if (item.path !== base) {
      if (!item.path.startsWith(`${base}/`)) invalid();
      const parts = item.path.slice(base.length + 1).split("/");
      if (
        parts.length > sdk.MAX_DEVICE_SCAN_DEPTH ||
        parts.some(
          (part, i) =>
            part.startsWith(".") ||
            sdk.DEVICE_SCAN_SKIPPED_DIRS.includes(part) ||
            (!i && sdk.DEVICE_SCAN_SKIPPED_BASE_DIRS.includes(part)),
        )
      )
        invalid();
    }
    prev = item.path;
  }
  return items;
}

function parseServiceStatusResult(
  call: Extract<DeviceCall, { method: "ensureService" | "serviceStatus" }>,
  value: unknown,
) {
  const result = codecValue(status, value);
  const expected = call.method === "ensureService" ? call.args.spec.name : call.args.name;
  if (
    result.name !== expected ||
    (result.state === "running") !== (result.startedAt !== null) ||
    (result.state === "stopped" && result.filesDigest)
  )
    invalid();
  if (call.method === "ensureService" && !call.args.ifRunning) {
    if (
      result.state !== "running" ||
      (result.filesDigest &&
        result.filesDigest !== sdk.deviceServiceFilesDigest(call.args.spec.files))
    )
      invalid();
  }
  return result;
}

function parseLowerCeilingResult(
  lower: Extract<DeviceCall, { method: "lowerCeiling" }>["args"]["lower"],
  value: unknown,
  ceiling?: sdk.MachineConsent,
) {
  if (
    !ceiling ||
    lower.epoch !== ceiling.epoch ||
    lower.revision !== ceiling.revision ||
    (lower.hostServices === false && ceiling.hostServices) ||
    (lower.outsideSandbox === false && ceiling.outsideSandbox)
  )
    invalid();
  return sdk.parseLowerCeilingAck(value, ceiling);
}

function parseBackgroundTailResult(
  args: Extract<DeviceCall, { method: "backgroundTail" }>["args"],
  value: unknown,
) {
  const result = parseOpResult("backgroundTail", value);
  const delta = result.nextByte - args.fromByte;
  if (
    delta < 0 ||
    delta > args.maxBytes ||
    (!result.stdout && !result.stderr && (delta || result.truncated))
  )
    invalid();
  checkOutput(result, delta);
  return result;
}

function resultFor(call: DeviceCall, value: unknown, ceiling?: sdk.MachineConsent) {
  switch (call.method) {
    case "report":
      // Reports are display data under SDK shape and field limits. Only diagnostics
      // use the error text policy. Command output and binary payloads have byte budgets.
      return sdk.parseDeviceReport(value);
    case "lowerCeiling":
      return parseLowerCeilingResult(call.args.lower, value, ceiling);
    case "stopTree":
      return sdk.parseTreeStop(value, call.args.tree);
    case "stopHostService":
      return sdk.parseHostServiceStop(value, call.args.stop);
    case "syncServiceNetwork":
      return sdk.parseServiceNetworkAck(value, call.args.snapshot);
    case "createFileSystem":
      return codecValue(fileSystem, value);
    case "create":
      return codecValue(instance, value);
    case "resume":
      return codecValue(z.enum(["resumed", "gone"]), value);
    case "destroy":
    case "destroyByName":
    case "destroyFileSystem":
    case "destroyFileSystemByName":
    case "suspend":
    case "stopService":
    case "writeFile":
    case "dialIn.onFrame":
    case "dialIn.onClose":
      if (value !== null) invalid();
      return null;
    case "exec": {
      checkMerge(value, call.method);
      const result = sdk.parseExecResult(value);
      if (result.timedOut && result.exitCode !== null) invalid();
      checkOutput(result, call.args.req.maxOutputBytes);
      return result;
    }
    case "startBackground":
      return codecValue(object({ startedAt: iso }), value);
    case "backgroundStatus": {
      checkMerge(value, call.method);
      const result = parseOpResult("backgroundStatus", value);
      if (result.state === "exited" && result.exitCode === undefined) invalid();
      return result;
    }
    case "backgroundTail":
      return parseBackgroundTailResult(call.args, value);
    case "kill": {
      const receipt = codecValue(object({ killed: tags, stopped: tags }), value);
      const issued = new Set(call.args.tags);
      for (const t of [...receipt.killed, ...receipt.stopped]) if (!issued.has(t)) invalid();
      return receipt;
    }
    case "readFile": {
      const result = codecValue(object({ data: bytes, truncated: z.boolean() }).nullable(), value);
      if (
        result &&
        (result.data.length > call.args.maxBytes ||
          (result.truncated && result.data.length !== call.args.maxBytes))
      )
        invalid();
      return result;
    }
    case "stat":
      return parseOpResult("stat", value);
    case "list":
      return parseListResult(call.args.limit, value);
    case "scan":
      return parseScanResult(call.args.base, value);
    case "ensureService":
    case "serviceStatus":
      return parseServiceStatusResult(call, value);
    case "serviceRequest":
      return codecValue(body, value);
    case "openStream":
      return codecValue(object({ ready: z.literal(true) }), value);
    case "dialIn.onHello":
      deviceJson(value, 8192);
      return codecValue(hello, value);
    default:
      return call satisfies never;
  }
}

/** Private to the invocation. The broker records the exact admitted call and its observed reply,
 * independently of the child. The expected reduction comes from the kernel's pending head. */
export interface DeviceEvidence {
  readonly call: DeviceCall;
  readonly outcome: unknown;
  readonly ceiling?: sdk.MachineConsent;
}

/** A display report and gateway callbacks originate in the provider. All effects and consequential failures require independent evidence. */
export function parseDeviceOutcome(
  call: DeviceCall,
  value: unknown,
  evidence?: DeviceEvidence,
): DeviceOutcome {
  return checked(() => {
    checkData(value);
    const envelope = codecValue(response, value);
    if (envelope.method !== call.method) invalid();
    const error = envelope.ok ? undefined : parseDeviceError(envelope.error);
    if (
      error?.kind !== "ordinary" &&
      !(envelope.ok && (call.method === "report" || call.method.startsWith("dialIn."))) &&
      (!evidence ||
        !isDeepStrictEqual(call, evidence.call) ||
        !isDeepStrictEqual(value, evidence.outcome))
    )
      invalid();
    if (error) {
      checkDeviceFailure(call, error);
      return { method: call.method, ok: false, error };
    }
    if (!envelope.ok) invalid();
    return {
      method: call.method,
      ok: true,
      value: resultFor(call, envelope.value, evidence?.ceiling),
    } as DeviceOutcome;
  });
}
