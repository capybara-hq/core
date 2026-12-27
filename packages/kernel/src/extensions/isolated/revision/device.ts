import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import type { z } from "zod";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import { checkDeviceProvider } from "../../../ctx/device-provider-check.js";
import { isolatedConnections } from "../../../dial-in/isolated-connections.js";
import { isNetworkRepublishRequired } from "../../../sandbox/network-republish.js";
import type { BoundDeviceCall } from "../../../sandbox/provider-dispatch.js";
import {
  dockerServiceMethods,
  isDockerFrameRefusal,
} from "../../../sandbox/provider-transports/docker.js";
import { servesDialIn } from "../../../sandbox/providers.js";
import { BOUND_STREAM_MARKER_MARGIN_MS, isStreamBinding } from "../../../sandbox/stream-binding.js";
import type { IsolatedInvocationGrant } from "../authorization.js";
import type { ChildCallback } from "../child-protocol.js";
import {
  type DeviceHostMethod,
  deviceCallArgs,
  isDeviceWorkMethod,
} from "../codecs/device-arguments.js";
import {
  type DeviceCall,
  deviceProviderCodec,
  parseDeviceCall,
  parseDeviceDescriptor,
  parseDeviceOutcome,
  scheduledDeviceMethod,
} from "../codecs/device-provider.js";
import { decodeDeviceError, encodeDeviceBrokerError } from "../codecs/device-provider-errors.js";
import type { CodecInvocation, CodecSinkBudget } from "../codecs/index.js";
import { markIsolatedPoint } from "../cold-start.js";
import { connectDevice } from "../connected-device.js";
import {
  type DockerRowDeps,
  deviceEngineRows,
  dockerServiceDispatch,
  hasDockerRow,
} from "../device-docker-host.js";
import type { E2bRowDeps } from "../device-e2b-host.js";
import { type DeviceEngine, runDeviceBroker } from "../device-provider-broker.js";
import {
  DEVICE_STREAM_MAX_LIFETIME_MS,
  reserveLaneStream,
  reserveOrgStream,
} from "../device-provider-stream.js";
import { reviewedE2bConfig } from "../e2b-config.js";
import { e2bDispatch } from "../e2b-work.js";
import type { Invocation, IsolatedExtensionQuota, IsolatedLanes, ServingRole } from "../lanes.js";
import { IsolatedRpcError } from "../rpc.js";
import {
  type Authorize,
  type BindDeps,
  type DeviceDispatch,
  type FixtureIO,
  fixtureCalls,
  type RevisionOptions,
  type SendFn,
} from "./types.js";

export function deviceWriteLimit(provider: string, io?: FixtureIO) {
  if (provider === "device-docker") return 6 * 1024 * 1024;
  if (provider === "device-e2b") return 8 * 1024 * 1024;
  return io ? Math.floor((io.gateway.maxFrameBytes * 3) / 4) : 0;
}

// A reviewed dial-in implementation and a kernel-captured relay connection authorize
// unary work away from the socket holder. The plugin name grants no role.
export function deviceProviderRoles(
  bound: BoundDeviceCall,
  io: FixtureIO | undefined,
  dialIn: boolean,
): readonly ServingRole[] {
  return bound.method === "report" ||
    hasDockerRow(bound) ||
    (dialIn && bound.connection && io && bound.method !== "openStream")
    ? ["worker", "api", "gateway"]
    : ["gateway"];
}

function buildDeviceEffective(
  call: DeviceDispatch["call"],
  device: DeviceDispatch,
  docker: DockerRowDeps | undefined,
  e2b: E2bRowDeps | undefined,
  codecSinkBudget: CodecSinkBudget,
  deploymentSchema: z.core.$ZodType | undefined,
  config: unknown,
  onCloseDocker: (close: () => void) => void,
) {
  const { io } = device;
  return async (active: BoundDeviceCall) => {
    if (docker && dockerServiceMethods.has(call.method))
      return {
        engine: {
          kind: "device-docker",
          call,
          budget: codecSinkBudget,
          dispatch: (owner: BoundDeviceCall, attempt: () => void) =>
            dockerServiceDispatch(docker, owner, call, attempt),
        } as DeviceEngine,
      };
    const resolved = await deviceEngineRows<{ engine: DeviceEngine }>(
      active,
      call,
      docker,
      async () => {
        if (!io) throw new IsolatedRpcError("refused");
        return {
          engine: {
            kind: "device-local" as const,
            protocol: DEVICE_DIAL_IN_PROTOCOL,
            budget: codecSinkBudget,
            descriptor: device.descriptor,
            args: call.args,
            maxWriteBytes: Math.floor((io.gateway.maxFrameBytes * 3) / 4),
            gateway: io.gateway,
            ...(io.ceiling && { ceiling: io.ceiling }),
            timeoutMs: io.timeoutMs,
          },
        };
      },
      async () => {
        if (!e2b) throw new IsolatedRpcError("refused");
        const reviewed = reviewedE2bConfig(deploymentSchema, config);
        return {
          engine: {
            kind: "device-e2b",
            call,
            budget: codecSinkBudget,
            dispatch: (activeCall, attempt, credentials) =>
              e2bDispatch(e2b, activeCall, call, reviewed, attempt, credentials),
          },
        };
      },
    );
    if ("close" in resolved) onCloseDocker(resolved.close);
    return resolved;
  };
}

export interface RunDeviceInvocationParams {
  id: string;
  device: DeviceDispatch;
  codec: CodecInvocation<unknown, unknown> | undefined;
  orgId: string | undefined;
  codecSinkBudget: CodecSinkBudget | undefined;
  signal: AbortSignal;
  grant: IsolatedInvocationGrant;
  lanes: IsolatedLanes;
  scope: Invocation;
  quota: IsolatedExtensionQuota;
  deviceEngines: RevisionOptions["deviceEngines"];
  deploymentSchema: z.core.$ZodType | undefined;
  config: unknown;
}

export async function runDeviceInvocation<T>({
  id,
  device,
  codec,
  orgId,
  codecSinkBudget,
  signal,
  grant,
  lanes,
  scope,
  quota,
  deviceEngines,
  deploymentSchema,
  config,
}: RunDeviceInvocationParams): Promise<T> {
  if (!codec || !orgId || !codecSinkBudget) throw new IsolatedRpcError("refused");
  const { call, bound, io } = device;
  const check = async () => {
    signal.throwIfAborted();
    await bound.check();
    if (!(await grant.confirm?.())) throw new IsolatedRpcError("refused");
    signal.throwIfAborted();
    grant.authoritySignal?.throwIfAborted();
    codec.remainingMs();
  };
  await check();
  if (call.method === "report") {
    const result = await lanes.invoke(id, [call], scope);
    await check();
    return parseDeviceOutcome(call, result) as T;
  }
  // A local device needs its gateway; a cloud engine is reached only from the host.
  if (!io && bound.provider === "device-local") throw new IsolatedRpcError("refused");
  const e2b = bound.provider === "device-e2b" ? deviceEngines?.e2b?.() : undefined;
  const docker = bound.provider === "device-docker" ? deviceEngines?.docker?.(bound) : undefined;
  if (bound.provider === "device-docker" && !docker) throw new IsolatedRpcError("refused");
  let closeDocker: (() => void) | undefined;
  const hold = device.hold;
  // A held stream counts against the lane that opens it. The slot is reserved once the
  // lane is bound, before the child gets the open step, so an over-cap open never
  // reaches the machine; it stays with the stream or is released when the open fails.
  let releaseLane: (() => void) | undefined;
  try {
    const outcome = await runDeviceBroker(
      { ...bound, signal, check, dispose: () => {} },
      {
        codec,
        lanes: {
          invoke: (callback, payload, invocation) =>
            lanes.invoke(
              callback,
              () => {
                if (hold && callback === "device-provider.openStream" && !releaseLane)
                  releaseLane = reserveLaneStream(quota, quota.limits(), codec.laneScope().lane);
                return [
                  ...(typeof payload === "function" ? payload() : payload),
                  // The child relays a prepared step: it gets the method alone, never
                  // the file bytes, command or environment. A reduction keeps its
                  // arguments because the provider computes its own acknowledgement.
                  call.method === "lowerCeiling" ? call : { method: call.method },
                ];
              },
              { ...scope, ...invocation },
            ),
        },
        ...(e2b?.create && { store: e2b.create.store }),
        execInputs: () => device.credentials ?? {},
        ...(docker && { store: docker.store }),
        effective: buildDeviceEffective(
          call,
          device,
          docker,
          e2b,
          codecSinkBudget,
          deploymentSchema,
          config,
          (close) => {
            closeDocker = close;
          },
        ),
        ...(hold && { hold }),
      },
    );
    return outcome as T;
  } finally {
    closeDocker?.();
    if (hold && releaseLane) hold.release(releaseLane);
  }
}

function assertStreamDeadline(bound: BoundDeviceCall, hold: DeviceDispatch["hold"]): void {
  if (!hold) return;
  // A held stream pins the grant, the caller's link and the codec for its whole life. An
  // unbound one lives at most one unary call; a bound one (a minted viewer binding) at most
  // its binding's lifetime and the marker margin.
  const streamBinding = isStreamBinding(bound.stream) ? bound.stream : undefined;
  const exceeded = streamBinding
    ? bound.parentDeadline > streamBinding.expiresAt + BOUND_STREAM_MARKER_MARGIN_MS
    : bound.parentDeadline - performance.now() > DEVICE_STREAM_MAX_LIFETIME_MS;
  if (exceeded) throw new IsolatedRpcError("refused");
}

function createDeviceDispatcher(
  snapshot: ReturnType<typeof parseDeviceDescriptor>,
  send: SendFn,
  quota: IsolatedExtensionQuota,
  manifestName: string,
  revision: string,
  getDialIn: () => boolean,
) {
  return async (method: DeviceHostMethod, positional: unknown[]) => {
    const { args, signal } = deviceCallArgs(method, positional);
    const ticket = fixtureCalls.get(signal);
    fixtureCalls.delete(signal);
    if (!ticket) throw new IsolatedRpcError("refused");
    const { bound, io, hold } = ticket;
    if (bound.provider !== manifestName || bound.method !== method || bound.revision !== revision)
      throw new IsolatedRpcError("refused");
    const parsed = parseDeviceCall(
      { method, args },
      {
        descriptor: snapshot,
        // Only local devices transfer the bytes in a machine socket frame.
        maxWriteBytes: deviceWriteLimit(bound.provider, io),
      },
    );
    if (parsed.method !== "report" && !isDeviceWorkMethod(parsed.method))
      throw new IsolatedRpcError("refused");
    const call = parsed as Extract<DeviceCall, { method: DeviceHostMethod }>;
    const principal = bound.principal;
    if ((method === "openStream") !== !!hold) throw new IsolatedRpcError("refused");
    assertStreamDeadline(bound, hold);
    // Streams that hold no child slot stay within the org's lane capacity (refused first).
    const releaseOrg = hold && reserveOrgStream(quota, quota.limits(), bound.orgId);
    try {
      const result = await send<ReturnType<typeof parseDeviceOutcome>>(
        `device-provider.${method}`,
        [],
        { signal, orgId: bound.orgId },
        {
          orgIngress: true,
          codecCall: {
            point: deviceProviderCodec.point,
            method: scheduledDeviceMethod(
              method,
              bound.provider === "device-local" ? io?.timeoutMs : undefined,
            ),
            roles: deviceProviderRoles(bound, io, getDialIn()),
            deadline: bound.parentDeadline,
            device: {
              bound,
              descriptor: snapshot,
              call,
              io,
              hold,
              credentials: ticket.credentials,
            },
            ...(principal.kind === "account" && {
              admission: {
                accountId: principal.accountId,
                conversationId: principal.conversationId ?? undefined,
              },
            }),
          },
        },
      );
      if (result.ok) {
        if (!hold) return result.value;
        if (!hold.stream) throw new IsolatedRpcError("refused");
        return hold.stream;
      }
      throw decodeDeviceError(result.error, {
        deviceId: bound.deviceId,
        timeoutMs: io?.timeoutMs ?? 0,
      });
    } catch (error) {
      hold?.close("failed");
      if (isDockerFrameRefusal(error) || isNetworkRepublishRequired(error)) throw error;
      throw decodeDeviceError(encodeDeviceBrokerError(error), {
        deviceId: bound.deviceId,
        timeoutMs: io?.timeoutMs ?? 0,
      });
    } finally {
      if (releaseOrg) hold.release(releaseOrg);
    }
  };
}

export function bindDeviceProvider(
  ctx: KernelExtensionContext,
  descriptor: Extract<ChildCallback, { kind: "device-provider" }>,
  send: SendFn,
  authorize: Authorize,
  roles: readonly ServingRole[],
  quota: IsolatedExtensionQuota,
  deps: BindDeps,
): void {
  const { manifest, revision, codecSinkBudget } = deps;
  const snapshot = parseDeviceDescriptor(
    manifest.name,
    descriptor.descriptor,
    manifest.permissions?.dialIn,
  );
  const refuse = async () => {
    throw new IsolatedRpcError("refused");
  };
  const impl: Record<string, unknown> = { declarations: snapshot.declarations };
  const callbacks: Record<string, unknown> = {};
  for (const method of snapshot.methods) {
    if (method.startsWith("dialIn.")) callbacks[method.slice(7)] = refuse;
    else impl[method] = refuse;
  }
  if (Object.keys(callbacks).length) impl.dialIn = callbacks;
  let dialIn = false;
  const dispatch = createDeviceDispatcher(
    snapshot,
    send,
    quota,
    manifest.name,
    revision,
    () => dialIn,
  );
  impl.report = (...args: unknown[]) => dispatch("report", args);
  // Direct callback invocation stays closed. The gateway binds a private adapter below.
  for (const method of snapshot.methods)
    if (isDeviceWorkMethod(method)) impl[method] = (...args: unknown[]) => dispatch(method, args);
  // The manifest protocol was matched to the reviewed section before binding.
  const checked = checkDeviceProvider(manifest.name, impl, manifest.permissions?.dialIn);
  dialIn = servesDialIn({ impl: checked });
  if (checked.dialIn && roles.includes("gateway")) {
    isolatedConnections.set(checked.dialIn, (socket) =>
      connectDevice(socket, {
        ctx,
        provider: manifest.name,
        revision,
        codecSinkBudget,
        authorize,
        snapshot,
        quota,
        invoke: (method, payload, signal, confirm, deadline, pull) =>
          send(
            `device-provider.${method}`,
            [payload],
            { orgId: socket.orgId, signal },
            {
              orgIngress: true,
              codecCall: {
                point: deviceProviderCodec.point,
                method,
                roles: ["gateway"],
                deadline,
              },
              exchange: { connectionCheck: confirm, ...(pull && { dialInPull: pull }) },
            },
          ),
      }),
    );
  }
  ctx.provide(deviceProviderCodec.point, markIsolatedPoint(checked, revision));
}
