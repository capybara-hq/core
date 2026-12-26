import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as sdk from "@capybara-hq/plugin-sdk";
import {
  DEVICE_DIAL_IN_PROTOCOL,
  type DeviceResponseBody,
  parseDeviceFrame,
  parseOpResult,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import {
  ISOLATED_UNARY_DEADLINE_MS,
  timedBody,
  timedFrame,
  wireFrameOf,
} from "../../dial-in/envelope.js";
import {
  type DeviceControls,
  deviceJson,
  readDeviceBody,
} from "../../extensions/isolated/codecs/device-controls.js";
import {
  type DeviceCall,
  type DeviceOutcome,
  parseDeviceCall,
  parseDeviceOutcome,
} from "../../extensions/isolated/codecs/device-provider.js";
import {
  type DeviceFailure,
  encodeDeviceBrokerError,
} from "../../extensions/isolated/codecs/device-provider-errors.js";
import { codecValue } from "../../extensions/isolated/codecs/index.js";
import { IsolatedRpcError } from "../../extensions/isolated/rpc-frame.js";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import type { BoundDeviceCall } from "../provider-dispatch.js";
import { LOCAL_DEVICE_PROVIDER } from "../providers.js";
import {
  HOST_SERVICE_START_MACHINE_MS,
  SERVICE_REQUEST_MAX_MS,
  SERVICE_START_MACHINE_MS,
  ServiceRequestBudgetError,
} from "../service-request-budget.js";
import type { DeviceMethod, DeviceTransport, ProcessIdentity, StopTransport } from "./contracts.js";

interface Route {
  orgId: string;
  /** The device owner. Only the owner acts on the machine; a worker only stops work. */
  accountId: string;
  deviceId: string;
  instanceId: string;
  generation: string;
  machineId: string;
  epoch: string;
  connectionId: string;
  leaseGeneration: string;
  maxFrameBytes: number;
  processIdentity?: ProcessIdentity;
}

/** Host only. The final hop is the authenticated socket for this exact lease. It must
 * fence synchronously at write and correlate input on that socket, never resolve a new one.
 * The queued and send samples come from the existing gateway timing challenge. */
export interface LocalGateway extends Route {
  /** How long after a command's own timeout its answer may still arrive (relay answer margin). */
  answerMarginMs: number;
  current: () => Promise<Route | null>;
  send: (wire: string, signal: AbortSignal) => Promise<unknown>;
  requestId: () => string;
  queuedAt: number;
  now: () => number;
  /** Long uploads can outlive the first transit clock sample. */
  uploadNow?: () => Promise<number>;
  /** Each inert piece gets a new one-use capture. Only the original capture may start a service. */
  captureUpload?: (remainingMs: number) => Promise<{ gateway: LocalGateway; dispose: () => void }>;
  openStream?: sdk.DialInChannel["openStream"];
}

/** Public preflight error raised only by this host before it has sent anything. */
export class ServiceFrameError extends sdk.DeviceAccessError {
  constructor(message: string) {
    super("invalid_request", message);
  }
}

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

const unsentAnswer = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({
    kind: z.literal("answer_not_sent"),
    message: z.literal("The answer was cancelled before dispatch."),
  }),
});

const consentFailure = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({
    kind: z.literal("consent_needed"),
    key: z.string(),
    digest: z.string(),
    reason: z.enum(sdk.DEVICE_CONSENT_REFUSAL_REASONS),
    message: z.string().max(8192),
  }),
});

function machineFailure(
  c: DeviceCall,
  error:
    | Extract<DeviceResponseBody, { ok: false }>["error"]
    | z.infer<typeof unsentAnswer>["error"]
    | z.infer<typeof consentFailure>["error"],
): DeviceFailure {
  switch (error.kind) {
    case "answer_not_sent":
      if (c.method !== "serviceRequest" || c.args.admission?.action.kind !== "answer") refuse();
      return encodeDeviceBrokerError(new sdk.DeviceRequestNotSentError(error.message));
    case "consent_needed":
      if (
        c.method !== "ensureService" ||
        !c.args.spec.host ||
        c.args.spec.name !== error.key ||
        sdk.deviceServiceFilesDigest(c.args.spec.files) !== error.digest
      )
        refuse();
      return encodeDeviceBrokerError(
        new sdk.DeviceAccessError("host_consent_missing", "", {
          details: { reason: error.reason },
        }),
      );
    case "gone":
      return encodeDeviceBrokerError(new sdk.SandboxGoneError(""));
    case "fs_gone":
      return encodeDeviceBrokerError(new sdk.FileSystemGoneError(""));
    case "denied":
      return encodeDeviceBrokerError(new sdk.SandboxScopeDeniedError(error.message));
    case "unsettled":
      return encodeDeviceBrokerError(new sdk.SandboxWorkUnsettledError(""));
    case "project_refused":
      return encodeDeviceBrokerError(
        new sdk.ProjectPathRefusedError({ en: "Project path was refused" }),
      );
    default:
      return encodeDeviceBrokerError(new sdk.SandboxOperationOutcomeUnknownError(""));
  }
}

// DeviceControls only produces these errors from the trusted gateway call.
function transportFailure(reply: unknown): DeviceFailure | undefined {
  if (!reply || typeof reply !== "object" || !("error" in reply)) return;
  switch (reply.error) {
    case "offline":
      return { kind: "offline" };
    case "elsewhere":
      return { kind: "elsewhere" };
    case "unknownOutcome":
      return { kind: "answerTimeout" };
    case "outcomeUnknown":
      return encodeDeviceBrokerError(new sdk.SandboxOperationOutcomeUnknownError(""));
    case "notSent":
      return encodeDeviceBrokerError(new sdk.DeviceRequestNotSentError(""));
    default:
      return refuse();
  }
}

function pin(source: LocalGateway) {
  const g = {
    ...source,
    ...(source.processIdentity && { processIdentity: { ...source.processIdentity } }),
  };
  if (
    !g.machineId ||
    !z.uuid().safeParse(g.connectionId).success ||
    !g.leaseGeneration ||
    !g.epoch ||
    !g.orgId ||
    !g.accountId ||
    !g.deviceId ||
    !Number.isSafeInteger(g.answerMarginMs) ||
    g.answerMarginMs < 0 ||
    !g.instanceId ||
    !g.generation ||
    !Number.isSafeInteger(g.maxFrameBytes) ||
    g.maxFrameBytes < 1024
  )
    refuse();
  function sameRoute(live: Route | null) {
    if (!live || !isDeepStrictEqual(live.processIdentity, g.processIdentity)) refuse();
    for (const k of [
      "orgId",
      "accountId",
      "deviceId",
      "instanceId",
      "generation",
      "machineId",
      "epoch",
      "connectionId",
      "leaseGeneration",
      "maxFrameBytes",
    ] as const)
      if (live[k] !== g[k]) refuse();
  }
  async function check(signal: AbortSignal) {
    signal.throwIfAborted();
    const live = await g.current();
    signal.throwIfAborted();
    sameRoute(live);
  }
  async function send(frame: sdk.DialInKernelFrame, signal: AbortSignal) {
    const { deviceId, connectionId: expectedConnectionId, maxFrameBytes } = g;
    const validated = sdk.parseDialInKernelFrame(deviceJson(frame, maxFrameBytes), maxFrameBytes);
    signal.throwIfAborted();
    const reply = await g.send(
      JSON.stringify({ deviceId, expectedConnectionId, maxFrameBytes, frame: validated }),
      signal,
    );
    if (frame.type === "stop") {
      if (reply !== null) refuse();
      return null;
    }
    const res = sdk.parseDialInMachineFrame(deviceJson(reply, maxFrameBytes), maxFrameBytes);
    if (frame.type !== "req" || res.type !== "res" || res.id !== frame.id) refuse();
    const cancelled = unsentAnswer.safeParse(res.body);
    if (cancelled.success) return cancelled.data;
    const consent = consentFailure.safeParse(res.body);
    return consent.success ? consent.data : parseDeviceFrame(res.body, "res");
  }
  async function request(body: unknown, timeoutMs: number, signal: AbortSignal) {
    const { machineId, connectionId, maxFrameBytes } = g;
    const item = {
      type: "req",
      id: g.requestId(),
      deadlineMs: timeoutMs,
      body,
      connectionId,
      maxFrameBytes,
      queuedAt: g.queuedAt,
    };
    const decision = wireFrameOf(JSON.stringify(item), { machineId, connectionId, maxFrameBytes });
    if (!("send" in decision) || decision.send.type !== "req") refuse();
    const frame = timedBody(body) ? timedFrame(decision.send, g.queuedAt, g.now()) : decision.send;
    const result = await send(frame, signal);
    if (!result) refuse();
    return result;
  }
  return { g, check, send, request, sameRoute };
}

function match(
  call: BoundDeviceCall,
  controls: DeviceControls,
  g: Route,
  path: "work" | "control",
) {
  const { binding, invocation } = controls;
  const scope = invocation.laneScope();
  if (
    scope.orgId !== call.orgId ||
    scope.revision !== call.revision ||
    (scope.role !== "gateway" &&
      (path !== "work" ||
        call.method === "openStream" ||
        (scope.role !== "worker" && scope.role !== "api"))) ||
    call.provider !== LOCAL_DEVICE_PROVIDER ||
    binding.provider !== call.provider ||
    call.point !== sdk.DEVICE_PROVIDER_EXTENSION_POINT ||
    call.orgId !== g.orgId ||
    !call.holder ||
    call.instanceId !== g.instanceId ||
    call.deviceId !== g.deviceId ||
    call.generation !== g.generation ||
    binding.generation !== g.generation ||
    binding.deviceId !== g.deviceId ||
    binding.maxFrameBytes !== g.maxFrameBytes ||
    !call.connection ||
    !binding.connection
  )
    refuse();
  for (const k of ["machineId", "connectionId", "leaseGeneration"] as const)
    if (g[k] !== call.connection[k] || g[k] !== binding.connection[k]) refuse();
}

interface Options extends ParametersOfCall {
  controls: DeviceControls;
  gateway: LocalGateway;
  protocol: string;
  args: unknown;
  timeoutMs: number;
  ceiling?: sdk.MachineConsent;
  storedDigest?: string;
  /** Resolve only at the authenticated hop, after admission. */
  secretEnv?: () => Readonly<Record<string, string>>;
}
type ParametersOfCall = Parameters<typeof parseDeviceCall>[1];

export const WORKER_METHODS = [
  "suspend",
  "destroy",
  "destroyByName",
  "destroyFileSystem",
  "destroyFileSystemByName",
  "kill",
  "lowerCeiling",
  // Services: a read-only status and the stops. Requests, ensures, network syncs and
  // streams act for the owner and need the owner's principal.
  "serviceStatus",
  "stopService",
  "stopHostService",
  "stopTree",
] as const;

function preflight<T>(plan: () => T): T {
  try {
    return plan();
  } catch (error) {
    if (error instanceof RangeError) throw new ServiceFrameError(error.message);
    throw error;
  }
}

function build(
  call: BoundDeviceCall,
  c: DeviceCall,
  g: Route,
  ceiling: sdk.MachineConsent | undefined,
  timeoutMs: number,
  stage: (chunks: Iterable<sdk.DeviceServiceUploadChunk>) => void,
  storedDigest?: string,
) {
  const { principal } = call;
  const a = c.args;
  if ("h" in a && a.h.id !== call.instanceId) refuse();
  // The acting owner on their own device. A worker principal only narrows, stops or reads a
  // service status: the sweeps suspend and destroy, the reconcile job kills owed commands, a
  // reduction lowers, owed host and tree stops stop, maintenance checks a service's state.
  // A network sync with no scopes is a pure retirement: it only narrows (the machine drops every
  // context of the service), so the worker may send it; any scope needs the owner's principal.
  const retirement = c.method === "syncServiceNetwork" && c.args.snapshot.scopes.length === 0;
  if (
    principal.kind === "account"
      ? principal.accountId !== g.accountId
      : !WORKER_METHODS.some((m) => m === c.method) && !retirement
  )
    refuse();
  function ordinary(op: string, args: unknown) {
    return parseDeviceFrame({ op, args }, "req");
  }
  switch (c.method) {
    case "create": {
      const { limits, rules, name, fileSystem } = c.args;
      if (name !== `cap-device-${call.deviceId}` || fileSystem.id !== call.deviceId) refuse();
      return ordinary("create", { limits, rules });
    }
    case "resume":
      return ordinary("resume", { rules: c.args.rules });
    case "suspend":
    case "destroy":
      return ordinary(c.method, {});
    // A device-local file system is the machine's own disk: its record has no request.
    case "createFileSystem":
    case "destroyFileSystemByName":
      if (c.args.name !== `cap-device-${call.deviceId}`) refuse();
      return null;
    case "destroyFileSystem":
      if (c.args.fileSystem.id !== call.deviceId) refuse();
      return null;
    case "destroyByName":
      if (c.args.name !== `cap-device-${call.deviceId}`) refuse();
      return ordinary("destroy", {});
    case "exec":
    case "startBackground": {
      const { req } = c.args;
      if (
        principal.kind !== "account" ||
        principal.accountId !== req.actor.accountId ||
        principal.conversationId !== req.actor.conversationId
      )
        refuse();
      return ordinary(c.method === "exec" ? "exec" : "backgroundStart", req);
    }
    case "backgroundStatus":
      return ordinary(c.method, { tag: c.args.tag });
    case "backgroundTail": {
      const { tag, fromByte, maxBytes } = c.args;
      return ordinary(c.method, { tag, fromByte, maxBytes });
    }
    case "kill":
      return ordinary(c.method, { tags: c.args.tags });
    case "readFile": {
      const { path, maxBytes, rules } = c.args;
      return ordinary(c.method, { path, maxBytes, rules });
    }
    case "writeFile": {
      const { path, bytes, rules } = c.args;
      return ordinary(c.method, { path, dataB64: Buffer.from(bytes).toString("base64"), rules });
    }
    case "stat":
      return ordinary(c.method, { path: c.args.path, rules: c.args.rules });
    case "list":
      return ordinary(c.method, { path: c.args.path, limit: c.args.limit });
    case "scan":
      return ordinary(c.method, { base: c.args.base });
    case "lowerCeiling": {
      const { device, lower } = c.args;
      if (
        device.orgId !== g.orgId ||
        device.deviceId !== g.deviceId ||
        (device.handle && device.handle.id !== g.instanceId) ||
        !ceiling ||
        lower.epoch !== g.epoch ||
        ceiling.epoch !== lower.epoch ||
        ceiling.revision !== lower.revision ||
        (lower.outsideSandbox === false && ceiling.outsideSandbox) ||
        (lower.hostServices === false && ceiling.hostServices)
      )
        refuse();
      return ordinary(c.method, lower);
    }
    case "stopTree":
      return ordinary(c.method, c.args.tree);
    case "ensureService": {
      const { rules, spec, placement, ifRunning } = c.args;
      const { name, entry, args, files, env, host } = spec;
      const op = "service.ensure";
      if (ifRunning) {
        const probe = { op, rules, spec: { name }, ifRunning: true };
        preflight(() => sdk.assertDeviceServiceFrame(probe, g.maxFrameBytes, timeoutMs));
        return probe;
      }
      const filesDigest = sdk.deviceServiceFilesDigest(files);
      if (
        (storedDigest !== undefined && storedDigest !== filesDigest) ||
        args.length > 256 ||
        entry.length > 512 ||
        args.some((v) => v.length > 65536) ||
        Object.values(env ?? {}).some((v) => v.length > 65536)
      )
        refuse();
      const body = {
        op,
        rules,
        spec: { name, entry, args, ...(env && { env }) },
        filesDigest,
        ...(host && { host: true, placement }),
      };
      if (storedDigest) {
        preflight(() => sdk.assertDeviceServiceFrame(body, g.maxFrameBytes, timeoutMs));
        return body;
      }
      const plan = preflight(() =>
        sdk.planDeviceServiceUpload(body, files, randomUUID(), g.maxFrameBytes, timeoutMs),
      );
      if (plan.upload) {
        stage(plan.chunks);
        return { ...body, upload: plan.upload };
      }
      // Preserve the envelope schema's canonical key order for inline files.
      return { ...body, spec: { name, entry, args, files: plan.inline, ...(env && { env }) } };
    }
    case "serviceStatus":
      return { op: "service.status", name: c.args.name };
    case "stopService":
      return { op: "service.stop", name: c.args.name };
    case "stopHostService": {
      if (c.args.stop.machineId !== g.machineId) refuse();
      return { op: "service.stopHost", ...c.args.stop };
    }
    case "syncServiceNetwork": {
      if (c.args.snapshot.epoch !== g.epoch) refuse();
      return { op: "service.network", ...c.args.snapshot };
    }
    case "serviceRequest": {
      const { name, body, timeoutMs, admission, route } = c.args;
      if (
        timeoutMs > SERVICE_REQUEST_MAX_MS ||
        (route &&
          (principal.kind !== "account" || route.conversationId !== principal.conversationId)) ||
        (admission &&
          (principal.kind !== "account" ||
            admission.orgId !== call.orgId ||
            admission.deviceId !== call.deviceId ||
            admission.accountId !== principal.accountId ||
            admission.conversationId !== principal.conversationId))
      )
        refuse();
      return {
        op: "service.request",
        name,
        body: Buffer.from(body).toString("base64"),
        timeoutMs,
        ...(admission && { admission }),
        ...(route && { route }),
      };
    }
    case "openStream":
      return { service: c.args.target.service };
    // Reports and filesystem records have no machine request. Callbacks originate at the gateway.
    default:
      return refuse();
  }
}

/** How long the machine may work on `c` before it answers; undefined for a bounded quick act. */
function machineWorkMs(c: DeviceCall): number | undefined {
  switch (c.method) {
    case "exec":
      return c.args.req.timeoutMs;
    case "serviceRequest":
      return c.args.timeoutMs;
    case "ensureService":
      if (c.args.ifRunning === true) return undefined;
      return c.args.spec.host ? HOST_SERVICE_START_MACHINE_MS : SERVICE_START_MACHINE_MS;
    default:
      return undefined;
  }
}

/** Refuse before dispatch when the machine's work and its answer cannot both fit. */
function requireBudget(c: DeviceCall, g: { answerMarginMs: number }, budget: number): void {
  const work = machineWorkMs(c);
  if (work === undefined || work + g.answerMarginMs <= budget) return;
  if (c.method === "serviceRequest") throw new ServiceRequestBudgetError();
  refuse();
}

function decoded(text: string) {
  const data = Buffer.from(text, "base64");
  if (data.toString("base64") !== text) refuse();
  deviceJson(data.toString("latin1"), 6 * data.length + 2);
  return Uint8Array.from(data);
}
function projection(c: DeviceCall, result: unknown, instanceId: string) {
  switch (c.method) {
    case "create":
      return { id: instanceId, ...parseOpResult("create", result) };
    case "resume":
      return parseOpResult("resume", result).state;
    case "readFile": {
      const file = parseOpResult("readFile", result);
      return file && { data: decoded(file.dataB64), truncated: file.truncated };
    }
    case "serviceRequest":
      return decoded(codecValue(z.strictObject({ body: z.string() }), result).body);
    default:
      return result;
  }
}

const stepSchema = z.strictObject({ step: z.string(), localIds: z.array(z.string()).max(1) });
type Step = z.infer<typeof stepSchema>;
const streamTickets = z.strictObject({
  read: z.strictObject({ kind: z.literal("read"), handle: z.string() }),
  send: z.strictObject({ kind: z.literal("send"), handle: z.string() }),
  close: z.strictObject({ kind: z.literal("close"), handle: z.string() }),
});
type Prepared = DeviceTransport<DeviceMethod, Step, DeviceOutcome> & {
  readonly step: Step;
  takeStream(): z.infer<typeof streamTickets>;
};

/** One admitted host operation, one attempt. The child receives only step, never the
 * control ticket, body, final-hop environment or an authenticated connection object. */
export function prepareLocal(call: BoundDeviceCall, options: Options): Prepared {
  const { controls, protocol, timeoutMs, secretEnv } = options;
  const { g, check, request, sameRoute } = pin(options.gateway);
  match(call, controls, g, "work");
  if (
    protocol !== DEVICE_DIAL_IN_PROTOCOL ||
    !options.descriptor.methods.includes("dialIn.onHello") ||
    !options.descriptor.declarations.owner ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  )
    refuse();
  const c = parseDeviceCall({ method: call.method, args: options.args }, options);
  const ceiling = options.ceiling && sdk.parseMachineConsent(options.ceiling);
  let upload: Iterable<sdk.DeviceServiceUploadChunk> = [];
  const body = build(
    call,
    c,
    g,
    ceiling,
    timeoutMs,
    (chunks) => {
      upload = chunks;
    },
    options.storedDigest,
  );
  // The whole request, answer included, must fit the budget: refuse a command, a service
  // request or a service start that could still be running when the host gives up, before any
  // frame leaves.
  requireBudget(c, g, timeoutMs);
  if (secretEnv && c.method !== "exec" && c.method !== "startBackground") refuse();
  const localIds = c.method === "create" ? [] : [randomBytes(16).toString("hex")];
  const step = { step: c.method, localIds: [...localIds] };
  let used = false;
  function active() {
    match(call, controls, g, "work");
    call.signal.throwIfAborted();
    if (!Number.isFinite(call.parentDeadline) || performance.now() >= call.parentDeadline) refuse();
    controls.invocation.remainingMs();
  }
  async function verify(signal: AbortSignal) {
    active();
    await call.check();
    active();
    await check(signal);
    active();
  }
  let stream: z.infer<typeof streamTickets> | undefined;
  return {
    step,
    takeStream() {
      active();
      if (!stream) refuse();
      const tickets = stream;
      stream = undefined;
      return tickets;
    },
    async dispatch(bound, raw) {
      if (used || bound !== call) refuse();
      deviceJson(raw, 1024);
      const input = codecValue(stepSchema, raw);
      if (
        Reflect.ownKeys(raw).length !== 2 ||
        Reflect.ownKeys(raw.localIds).length !== localIds.length + 1 ||
        input.step !== c.method ||
        !isDeepStrictEqual(input.localIds, localIds)
      )
        refuse();
      used = true;
      const scope = controls.invocation.laneScope();
      const run = (ticket: unknown) => controls.dispatch(scope, ticket);
      let value: unknown;
      let error: DeviceFailure | undefined;
      let openedTickets: z.infer<typeof streamTickets> | undefined;
      if (body === null) {
        // No machine request: the outcome is the kernel's own file system record.
        await verify(call.signal);
        value = c.method === "createFileSystem" ? { id: call.deviceId } : null;
      } else if (c.method === "openStream") {
        const open = g.openStream;
        if (!open) refuse();
        const ticket = controls.openStream(body, async (id, target, opts) => {
          await verify(opts.signal);
          const stream = await open(id, target, opts);
          try {
            await verify(opts.signal);
            return stream;
          } catch (e) {
            stream.close("connection changed");
            throw e;
          }
        });
        const opened = await run(ticket);
        error = transportFailure(opened);
        if (!error) openedTickets = codecValue(streamTickets, opened);
        value = { ready: true };
      } else {
        const ticket = controls.request(body, timeoutMs, async (_id, frame, opts) => {
          const signal = opts.signal;
          if (!signal || opts.expectedConnectionId !== g.connectionId) refuse();
          await verify(signal);
          let final = frame;
          if (secretEnv) {
            if (c.method !== "exec" && c.method !== "startBackground") refuse();
            const extra = secretEnv();
            for (const k of Object.keys(extra))
              if (Object.hasOwn(c.args.req.env ?? {}, k)) refuse();
            final = parseDeviceFrame(
              {
                op: c.method === "exec" ? "exec" : "backgroundStart",
                args: { ...c.args.req, env: { ...c.args.req.env, ...extra } },
              },
              "req",
            );
          }
          // Relay deadlines start at capture, so the final request must retain its
          // pre-upload duration. Admission still needs the actual residual time.
          const launchStart = performance.now();
          const admitted = Math.min(
            opts.timeoutMs,
            controls.invocation.remainingMs(),
            Math.floor(call.parentDeadline - launchStart),
          );
          const remaining = () =>
            Math.min(
              Math.floor(launchStart + admitted - performance.now()),
              controls.invocation.remainingMs(),
              Math.floor(call.parentDeadline - performance.now()),
            );
          let staged = false;
          for (const piece of upload) {
            staged = true;
            await verify(signal);
            const ms = remaining();
            if (!g.captureUpload || ms < 1) refuse();
            requireBudget(c, g, ms);
            // A chunk has no readiness wait and keeps its own unary cap.
            const capture = await g.captureUpload(Math.min(ms, ISOLATED_UNARY_DEADLINE_MS));
            try {
              const sub = pin(capture.gateway);
              sameRoute(sub.g);
              await sub.check(signal);
              await verify(signal);
              const left = remaining();
              if (left < 1) refuse();
              const reply = await sub.request(
                piece,
                Math.min(left, ISOLATED_UNARY_DEADLINE_MS),
                signal,
              );
              if (!reply.ok) refuse();
              sdk.assertDeviceServiceUploadAck(piece, reply.result);
              await sub.check(signal);
              await verify(signal);
            } finally {
              capture.dispose();
            }
          }
          let budget = admitted;
          if (staged) {
            // The relay expires this item at queuedAt + admitted, even when
            // preparing the original ticket took time before staging began.
            const now = g.uploadNow ? await g.uploadNow() : g.now();
            active();
            signal.throwIfAborted();
            const elapsed = now - g.queuedAt;
            if (!Number.isSafeInteger(elapsed) || elapsed < 0) refuse();
            budget = Math.min(remaining(), admitted - elapsed);
          }
          if (budget < 1) refuse();
          // The send budget can be shorter than the admitted one near the parent deadline:
          // the command and its answer must still fit, before any frame leaves.
          requireBudget(c, g, budget);
          const reply = await request(final, admitted, signal);
          await verify(signal);
          if (!reply.ok) error = machineFailure(c, reply.error);
          else value = projection(c, reply.result, call.instanceId);
          return null;
        });
        const reference = await run(ticket);
        const failure = transportFailure(reference);
        if (failure) error = failure;
        else await readDeviceBody(reference, g.maxFrameBytes, run);
      }
      try {
        await controls.invocation.run(verify);
      } catch (e) {
        if (openedTickets) controls.invocation.close();
        throw e;
      }
      const outcome = error
        ? { method: c.method, ok: false, error }
        : { method: c.method, ok: true, value };
      const result = parseDeviceOutcome(c, outcome, {
        call: c,
        outcome,
        ...(ceiling && { ceiling }),
      });
      stream = openedTickets;
      return result;
    },
  };
}

/** Connection controls are selected by the gateway itself. A provider step never
 * selects a connection stop or turns a lifecycle operation into one. */
export async function localControl(
  call: BoundDeviceCall,
  controls: DeviceControls,
  gateway: LocalGateway,
  kind: "online" | "capacity" | "drain" | "stop",
) {
  const { g, check, send } = pin(gateway);
  match(call, controls, g, "control");
  const { invocation } = controls;
  async function verify() {
    await call.check();
    await check(invocation.signal);
    call.signal.throwIfAborted();
    invocation.remainingMs();
    if (!(performance.now() < call.parentDeadline)) refuse();
  }
  async function query(target: "online" | "capacity", deviceId: string) {
    await verify();
    return g.send(JSON.stringify({ target, deviceId }), invocation.signal);
  }
  const ticket =
    kind === "capacity" || kind === "online"
      ? controls.control(kind, {
          online: async (id) => codecValue(z.boolean(), await query("online", id)),
          capacity: async (id) =>
            codecValue(
              z.strictObject({ maxFrameBytes: z.literal(g.maxFrameBytes) }).nullable(),
              await query("capacity", id),
            ),
        })
      : controls.stop(codecValue(z.enum(["drain", "stop"]), kind), async () => {
          await verify();
          await send({ type: "stop", reason: kind }, invocation.signal);
        });
  const result = await controls.dispatch(invocation.laneScope(), ticket);
  await invocation.run(verify);
  return result;
}

/** No lane, provider descriptor or grant. The caller owns the durable stop clock and
 * supplies its abort signal. A connection stop cannot prove an instance shutdown. */
export function localStopTransport(gateway: LocalGateway): StopTransport {
  const { g, check, request } = pin(gateway);
  const attempt: StopTransport["stop"] = async (target, signal) => {
    const start = performance.now();
    const { transport: t, obligation } = target;
    const debt = { ...obligation };
    if (
      t.kind !== "local" ||
      target.provider !== LOCAL_DEVICE_PROVIDER ||
      target.orgId !== g.orgId ||
      target.deviceId !== g.deviceId ||
      target.instanceId !== g.instanceId ||
      target.generation !== g.generation ||
      t.machineId !== g.machineId ||
      t.epoch !== g.epoch ||
      t.connectionId !== g.connectionId ||
      !g.processIdentity ||
      !isDeepStrictEqual(t.processIdentity, g.processIdentity)
    )
      refuse();
    const process = g.processIdentity;
    if (
      process.kind === "boot"
        ? !z.uuidv4().safeParse(process.bootId).success
        : process.kind !== "pid" ||
          !Number.isSafeInteger(process.pid) ||
          process.pid <= 0 ||
          !/^\d+$/.test(process.startTime)
    )
      refuse();
    let body: unknown;
    switch (debt.kind) {
      case "kill":
        if (!debt.operationId || !debt.executionId) refuse();
        body = parseDeviceFrame({ op: "kill", args: { tags: [debt.tag] } }, "req");
        break;
      case "stopTree": {
        const { service, placementId, treeId } = debt;
        body = parseDeviceFrame({ op: "stopTree", args: { service, placementId, treeId } }, "req");
        break;
      }
      case "stopHostService": {
        const { service, placementId, machineId } = debt;
        if (machineId !== g.machineId) refuse();
        body = {
          op: "service.stopHost",
          ...sdk.parseHostServiceStop({ service, placementId, machineId }),
        };
        break;
      }
      case "stopService":
        if (!sdk.DEVICE_SERVICE_ID_RE.test(debt.service)) refuse();
        body = { op: "service.stop", name: debt.service };
        break;
      default:
        return refuse();
    }
    const original = structuredClone(t);
    const valid = () =>
      target.orgId === g.orgId &&
      target.provider === LOCAL_DEVICE_PROVIDER &&
      target.deviceId === g.deviceId &&
      target.instanceId === g.instanceId &&
      target.generation === g.generation;
    async function verify() {
      signal.throwIfAborted();
      await target.check();
      await check(signal);
      if (
        !valid() ||
        !isDeepStrictEqual(target.obligation, debt) ||
        !isDeepStrictEqual(target.transport, original) ||
        performance.now() - start >= 10000
      )
        refuse();
    }
    await verify();
    const reply = await request(
      body,
      Math.max(1, Math.floor(10000 - (performance.now() - start))),
      signal,
    );
    await verify();
    if (!reply.ok) refuse();
    switch (debt.kind) {
      case "kill": {
        const { killed, stopped } = parseOpResult("kill", reply.result);
        if (
          stopped.length !== 1 ||
          stopped[0] !== debt.tag ||
          killed.length > 1 ||
          killed.some((tag) => tag !== debt.tag)
        )
          refuse();
        break;
      }
      case "stopTree":
        sdk.parseTreeStop(reply.result, debt);
        break;
      case "stopHostService":
        sdk.parseHostServiceStop(reply.result, debt);
        break;
      case "stopService":
        if (reply.result !== null) refuse();
        break;
    }
    return { target, descendantsExited: true, admissionFenced: true };
  };
  return {
    async stop(target, parent, track) {
      const linked = linkSignals([parent]);
      linked.deadline(10_000);
      try {
        const pending = attempt(target, linked.signal);
        track?.(pending);
        return await untilAborted(pending, linked.signal);
      } finally {
        linked.dispose();
      }
    },
  };
}
