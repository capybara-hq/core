import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { localCallbacks } from "../../dial-in/control-callback.js";
import {
  type CallbackConnection,
  refreshConnectionReport,
} from "../../dial-in/isolated-connections.js";
import { IsolatedGrantUncertain, type IsolatedInvocationGrant } from "./authorization.js";
import {
  parseDeviceCall,
  type parseDeviceDescriptor,
  parseDeviceOutcome,
} from "./codecs/device-provider.js";
import type { CodecSinkBudget } from "./codecs/index.js";
import type { IsolatedExtensionQuota } from "./lanes.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/** The gateway supplies the socket. All other authority comes from the registered revision. */
export async function connectDevice(
  socket: CallbackConnection,
  {
    ctx,
    provider,
    revision,
    codecSinkBudget,
    authorize,
    snapshot,
    quota,
    invoke,
  }: {
    ctx: KernelExtensionContext;
    provider: string;
    revision: string;
    codecSinkBudget: CodecSinkBudget | undefined;
    authorize: (orgId: string) => Promise<IsolatedInvocationGrant | undefined>;
    snapshot: ReturnType<typeof parseDeviceDescriptor>;
    quota: IsolatedExtensionQuota;
    invoke: (
      method: "report" | "dialIn.onHello" | "dialIn.onFrame" | "dialIn.onClose",
      payload: unknown,
      signal: AbortSignal | undefined,
      confirm: () => Promise<boolean>,
      deadline?: number,
      pull?: (handle: string) => Promise<unknown>,
    ) => Promise<unknown>;
  },
) {
  if (!codecSinkBudget || !ctx.devices || !ctx.dialIn) throw new IsolatedRpcError("refused");
  const { orgId, connection, signal } = socket;
  const live = await authorize(orgId);
  if (!live) throw new IsolatedRpcError("refused");
  // Keep an idle connection among the grants rechecked on epoch advances. An
  // unrelated change that validates the grant does not disconnect the machine.
  const fence = () => socket.fence(live.signal.reason instanceof IsolatedGrantUncertain);
  const release = () => {
    signal.removeEventListener("abort", release);
    live.signal.removeEventListener("abort", fence);
    ctx.signal.removeEventListener("abort", fence);
    live.release();
  };
  try {
    signal.throwIfAborted();
    ctx.signal.throwIfAborted();
    live.signal.throwIfAborted();
    signal.addEventListener("abort", release, { once: true });
    live.signal.addEventListener("abort", fence, { once: true });
    ctx.signal.addEventListener("abort", fence, { once: true });
    const confirm = async () =>
      !ctx.signal.aborted &&
      !signal.aborted &&
      (await socket.current()) &&
      (await live.confirm?.()) === true &&
      !ctx.signal.aborted &&
      !signal.aborted;
    const handler = localCallbacks({
      protocol: socket.protocol,
      scope: {
        mode: "org",
        orgId,
        role: "gateway",
        revision,
        lane: connection.connectionId,
      },
      binding: {
        deviceId: socket.deviceId,
        provider: provider,
        generation: connection.leaseGeneration,
        maxFrameBytes: socket.maxFrameBytes,
        connection,
        check: confirm,
        budget: codecSinkBudget,
      },
      signal,
      released: socket.released,
      devices: {
        serviceEvent: ctx.devices.serviceEvent.bind(ctx.devices),
        reportChanged: async (deviceId, callbackSignal) => {
          if (
            !ctx.refreshConnectionReport ||
            deviceId !== socket.deviceId ||
            provider !== "device-local"
          )
            return refuse();
          await refreshConnectionReport(ctx.refreshConnectionReport, {
            socket,
            callbackSignal,
            revision,
            provider,
            method: "report",
            confirm,
            async read(device, signal) {
              if (device.orgId !== orgId || device.deviceId !== deviceId || !(await confirm()))
                return refuse();
              const call = parseDeviceCall(
                { method: "report", args: { device } },
                { descriptor: snapshot, maxWriteBytes: 0 },
              );
              const raw = await invoke("report", call, signal, confirm);
              const answer = parseDeviceOutcome(call, raw);
              if (!answer.ok || answer.method !== "report" || !(await confirm())) return refuse();
              return answer.value;
            },
          });
        },
      },
      acknowledge: ctx.dialIn.request.bind(ctx.dialIn),
      scheduler: {
        admit: (principal, signals, deadline) =>
          quota.servingCallback(principal, signals, deadline, { permit: false }),
      },
      peer: (controls) => ({
        call: async (_, payload, options) => {
          if (
            !payload ||
            typeof payload !== "object" ||
            !("kind" in payload) ||
            !["hello", "frame", "close"].includes(String(payload.kind))
          )
            return refuse();
          const method =
            payload.kind === "hello"
              ? "dialIn.onHello"
              : payload.kind === "frame"
                ? "dialIn.onFrame"
                : "dialIn.onClose";
          if (!snapshot.methods.includes(method)) return refuse();
          return invoke(
            method,
            payload,
            options?.signal,
            () => controls.authorized().then(() => true),
            controls.invocation.deadline,
            (handle) =>
              controls.dispatch(controls.invocation.laneScope(), { kind: "pull", handle }),
          );
        },
      }),
    });
    return { handler, confirm };
  } catch (error) {
    release();
    throw error;
  }
}
