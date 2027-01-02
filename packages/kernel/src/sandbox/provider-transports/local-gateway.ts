import { isDeepStrictEqual } from "node:util";
import * as sdk from "@capybara-hq/plugin-sdk";
import { type DeviceResponseBody, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import { timedBody, timedFrame, wireFrameOf } from "../../dial-in/envelope.js";
import {
  type DeviceControls,
  deviceJson,
} from "../../extensions/isolated/codecs/device-controls.js";
import type { DeviceCall } from "../../extensions/isolated/codecs/device-provider.js";
import {
  type DeviceFailure,
  encodeDeviceBrokerError,
} from "../../extensions/isolated/codecs/device-provider-errors.js";
import { IsolatedRpcError } from "../../extensions/isolated/rpc-frame.js";
import { LOCAL_DEVICE_PROVIDER } from "../local-device-provider.js";
import type { BoundDeviceCall } from "../provider-dispatch.js";
import type { ProcessIdentity } from "./contracts.js";

export interface LocalRoute {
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
export interface LocalGateway extends LocalRoute {
  /** How long after a command's own timeout its answer may still arrive (relay answer margin). */
  answerMarginMs: number;
  current: () => Promise<LocalRoute | null>;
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

export function refuseLocal(): never {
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

export function machineFailure(
  c: DeviceCall,
  error:
    | Extract<DeviceResponseBody, { ok: false }>["error"]
    | z.infer<typeof unsentAnswer>["error"]
    | z.infer<typeof consentFailure>["error"],
): DeviceFailure {
  switch (error.kind) {
    case "answer_not_sent":
      if (c.method !== "serviceRequest" || c.args.admission?.action.kind !== "answer")
        refuseLocal();
      return encodeDeviceBrokerError(new sdk.DeviceRequestNotSentError(error.message));
    case "consent_needed":
      if (
        c.method !== "ensureService" ||
        !c.args.spec.host ||
        c.args.spec.name !== error.key ||
        sdk.deviceServiceFilesDigest(c.args.spec.files) !== error.digest
      )
        refuseLocal();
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
      // Only the outer device refusal precedes exchangeMessage. A daemon
      // failure inside a successful response cannot prove non-delivery.
      if (c.method === "serviceRequest" && c.args.admission?.action.kind === "answer")
        return encodeDeviceBrokerError(new sdk.DeviceRequestNotSentError(error.message));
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
export function transportFailure(reply: unknown): DeviceFailure | undefined {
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
      return refuseLocal();
  }
}

export function pinLocalGateway(source: LocalGateway) {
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
    refuseLocal();
  function sameRoute(live: LocalRoute | null) {
    if (!live || !isDeepStrictEqual(live.processIdentity, g.processIdentity)) refuseLocal();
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
      if (live[k] !== g[k]) refuseLocal();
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
      if (reply !== null) refuseLocal();
      return null;
    }
    const res = sdk.parseDialInMachineFrame(deviceJson(reply, maxFrameBytes), maxFrameBytes);
    if (frame.type !== "req" || res.type !== "res" || res.id !== frame.id) refuseLocal();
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
    if (!("send" in decision) || decision.send.type !== "req") refuseLocal();
    const frame = timedBody(body) ? timedFrame(decision.send, g.queuedAt, g.now()) : decision.send;
    const result = await send(frame, signal);
    if (!result) refuseLocal();
    return result;
  }
  return { g, check, send, request, sameRoute };
}

export function matchLocalCall(
  call: BoundDeviceCall,
  controls: DeviceControls,
  g: LocalRoute,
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
    refuseLocal();
  for (const k of ["machineId", "connectionId", "leaseGeneration"] as const)
    if (g[k] !== call.connection[k] || g[k] !== binding.connection[k]) refuseLocal();
}
