import { setTimeout as delay } from "node:timers/promises";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { localCallbacks } from "../../dial-in/control-callback.js";
import {
  type CallbackConnection,
  refreshConnectionReport,
} from "../../dial-in/isolated-connections.js";
import { FENCE_DEADLINE_MS } from "../grant-epoch.js";
import { IsolatedGrantUncertain, type IsolatedInvocationGrant } from "./authorization.js";
import {
  parseDeviceCall,
  type parseDeviceDescriptor,
  parseDeviceOutcome,
} from "./codecs/device-provider.js";
import { CODEC_RPC_CEILING_MS, type CodecSinkBudget } from "./codecs/index.js";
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
  const initial = await authorize(orgId);
  if (!initial) return refuse();
  const held = holdGrant(socket, ctx.signal, initial, () => authorize(orgId));
  try {
    const confirm = async () =>
      !signal.aborted &&
      !ctx.signal.aborted &&
      (await socket.current()) &&
      (await held.confirm()) &&
      !signal.aborted &&
      !ctx.signal.aborted;
    const reportChanged = async (deviceId: string, callbackSignal: AbortSignal) => {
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
        canCommit: async () => {
          if (
            !(await socket.ownsLease()) ||
            callbackSignal.aborted ||
            signal.aborted ||
            ctx.signal.aborted
          )
            return false;
          return held.valid() || "reconfirm";
        },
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
    };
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
        reportChanged,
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
          let method: "dialIn.onHello" | "dialIn.onFrame" | "dialIn.onClose";
          if (payload.kind === "hello") method = "dialIn.onHello";
          else if (payload.kind === "frame") method = "dialIn.onFrame";
          else method = "dialIn.onClose";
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
    return {
      handler,
      confirm,
      async refreshReport() {
        const admission = await quota.servingCallback(
          orgId,
          [signal, ctx.signal],
          performance.now() + CODEC_RPC_CEILING_MS,
          { permit: false },
        );
        try {
          await reportChanged(socket.deviceId, signal);
        } finally {
          admission.release();
        }
      },
      pauseGeneration: held.pauseGeneration,
      paused: held.paused,
      resume: held.resume,
    };
  } catch (error) {
    held.release();
    throw error;
  }
}

/** Only renew authority. Never replay a provider call or let a paused socket do work. */
export function holdGrant(
  socket: Pick<CallbackConnection, "signal" | "fence">,
  instance: AbortSignal,
  initial: IsolatedInvocationGrant,
  authorize: () => Promise<IsolatedInvocationGrant | undefined>,
) {
  let live = initial;
  let generation = 0;
  const stop = new AbortController();
  const { signal } = stop;
  let waiting: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  let unwatch: (() => void) | undefined;
  let deadline: NodeJS.Timeout | undefined;
  function clear() {
    unwatch?.();
    unwatch = undefined;
    clearTimeout(deadline);
    wake?.();
    wake = undefined;
    waiting = undefined;
  }
  function release() {
    if (signal.aborted) return;
    stop.abort();
    clear();
    instance.removeEventListener("abort", retire);
    socket.signal.removeEventListener("abort", release);
    live.signal.removeEventListener("abort", lost);
    live.release();
  }
  function fence(uncertain: boolean) {
    if (signal.aborted) return;
    release();
    socket.fence(uncertain);
  }
  function retire() {
    fence(false);
  }
  async function recover() {
    let backoff = 25;
    while (!signal.aborted) {
      try {
        const next = await authorize();
        if (signal.aborted) {
          next?.release();
          return;
        }
        if (!next) return retire();
        live = next;
        clear();
        listen();
        return;
      } catch (error) {
        if (
          !(error instanceof IsolatedGrantUncertain) ||
          error.reason === "recheck_deadline" ||
          error.reason === "epoch_expired"
        )
          return fence(true);
      }
      await delay(backoff, undefined, { signal });
      backoff = Math.min(250, backoff * 2);
    }
  }
  function lost() {
    const reason = live.signal.reason;
    if (!(reason instanceof IsolatedGrantUncertain)) return retire();
    if (reason.reason !== "recheck_failed" || !live.watchFence) return fence(true);
    generation++;
    unwatch = live.watchFence(fence);
    // Also bound a periodic recheck with no epoch change pending.
    deadline = setTimeout(() => fence(true), FENCE_DEADLINE_MS);
    live.release();
    waiting = new Promise<void>((resolve) => {
      wake = resolve;
    });
    void Promise.resolve()
      .then(recover)
      .catch(() => fence(true));
  }
  function listen() {
    if (live.signal.aborted) lost();
    else live.signal.addEventListener("abort", lost, { once: true });
  }
  socket.signal.addEventListener("abort", release, { once: true });
  instance.addEventListener("abort", retire, { once: true });
  if (instance.aborted || socket.signal.aborted) {
    release();
    return refuse();
  }
  listen();
  async function resume() {
    while (waiting) await waiting;
  }
  return {
    release,
    resume,
    pauseGeneration: () => generation,
    paused: () => !!waiting,
    valid: () => !signal.aborted && !waiting && live.validNow?.() === true,
    async confirm() {
      while (!signal.aborted) {
        if (waiting) await resume();
        if (signal.aborted) return false;
        const current = live;
        const ok = await current.confirm?.();
        if (current === live && !waiting) return ok === true;
      }
      return false;
    },
  };
}
