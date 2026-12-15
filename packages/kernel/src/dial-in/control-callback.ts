import { randomUUID } from "node:crypto";
import {
  DEVICE_SERVICE_ID_RE,
  DEVICE_SERVICE_MAX_MESSAGE,
  type DevicesCtx,
  type DialInChannel,
  type DialInConnectionInfo,
  type DialInHandler,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import type { CallbackScheduler } from "../extensions/isolated/callback-scheduler.js";
import {
  type DeviceBinding,
  DeviceControls,
  deviceJson,
  readDeviceBody,
} from "../extensions/isolated/codecs/device-controls.js";
import { deviceErrorText } from "../extensions/isolated/codecs/device-provider-errors.js";
import { CODEC_CONTROL_BYTES, checkControlReply } from "../extensions/isolated/codecs/framing.js";
import {
  CODEC_RPC_CEILING_MS,
  CodecInvocation,
  type CodecScope,
  codecValue,
} from "../extensions/isolated/codecs/index.js";
import { IsolatedRpcError, type IsolatedRpcPeer } from "../extensions/isolated/rpc.js";
import { linkSignals } from "../linked-signal.js";
import { HELLO_TIMEOUT_MS, MAX_EVENTS_IN_FLIGHT } from "./gateway.js";
import { DEVICES_STOP_MS } from "./stop-budget.js";

const id = z.string().min(1).max(128);
const callback = z.string().regex(/^[a-f0-9]{32}$/);
const fields = {
  callback,
  deviceId: id,
  connection: z.strictObject({ orgId: id, machineId: id, connectionId: id }),
};
const reason = z.enum(["offline", "replaced", "revoked", "deleted"]);
const envelope = z.discriminatedUnion("kind", [
  z.strictObject({ ...fields, kind: z.literal("close"), reason }),
  z.strictObject({
    ...fields,
    kind: z.enum(["hello", "frame"]),
    maxFrameBytes: z.number().int().positive(),
    body: z.strictObject({ handle: callback, size: z.number().int().positive() }),
  }),
]);
const hello = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), code: deviceErrorText, message: deviceErrorText }),
]);
const answer = z.strictObject({ callback, answer: hello });
const ack = z.strictObject({ callback, done: z.literal(true) });
type Event =
  | { kind: "hello" | "frame"; body: unknown }
  | { kind: "close"; reason: z.infer<typeof reason> };

/**
 * One fresh invocation on the authenticated socket's org lane. The caller supplies the
 * connection lifetime for hello/frame and an independent drain lifetime for terminal close.
 * No provider point registration. The serving lane owns the effective org config.
 */
export async function dispatchDeviceCallback(
  controls: DeviceControls,
  event: Event,
  scheduler: CallbackScheduler,
  peer: Pick<IsolatedRpcPeer, "call">,
  hooks?: { before(): Promise<void>; after(): Promise<void> },
) {
  const { invocation, binding } = controls;
  try {
    return await invocation.run(async (signal) => {
      const scope = invocation.laneScope();
      const { connection, deviceId, maxFrameBytes } = binding;
      if (scope.role !== "gateway" || !scope.orgId || !connection?.leaseGeneration)
        throw new IsolatedRpcError("refused");
      if (event.kind === "close") controls.beginClose();
      const admission = await scheduler.admit(scope.orgId, [signal], invocation.deadline);
      signal.addEventListener("abort", admission.release, { once: true });
      try {
        signal.throwIfAborted();
        await controls.authorized();
        if (hooks) {
          await hooks.before();
          await controls.authorized();
        }
        const token = invocation.issueCallback(event.kind);
        const identity = {
          callback: token,
          deviceId,
          connection: {
            orgId: scope.orgId,
            machineId: connection.machineId,
            connectionId: connection.connectionId,
          },
        };
        const request = codecValue(
          envelope,
          event.kind === "close"
            ? { ...identity, kind: "close", reason: event.reason }
            : { ...identity, kind: event.kind, body: controls.body(event.body), maxFrameBytes },
        );
        deviceJson(request, CODEC_CONTROL_BYTES);
        const timeoutMs = Math.min(
          invocation.remainingMs(),
          event.kind === "hello"
            ? HELLO_TIMEOUT_MS
            : event.kind === "close"
              ? DEVICES_STOP_MS
              : CODEC_RPC_CEILING_MS,
        );
        const reply = await peer.call("device.callback", request, { signal, timeoutMs });
        await controls.authorized();
        checkControlReply(reply);
        const result = event.kind === "hello" ? codecValue(answer, reply) : codecValue(ack, reply);
        if (
          result.callback !== token ||
          !invocation.releaseCallback(token, scope) ||
          (request.kind !== "close" &&
            invocation.resolveHandle(request.body.handle, scope) !== undefined)
        )
          throw new IsolatedRpcError("refused");
        if (hooks) {
          await hooks.after();
          await controls.authorized();
        }
        if ("answer" in result) return result.answer;
      } finally {
        signal.removeEventListener("abort", admission.release);
        admission.release();
      }
    });
  } finally {
    invocation.complete();
  }
}

/** Child half of the callback. A successful acknowledgement follows the awaited handler. */
export async function receiveDeviceCallback(
  raw: unknown,
  signal: AbortSignal,
  handler: DialInHandler,
  pull: Parameters<typeof readDeviceBody>[2],
): Promise<unknown> {
  const event = codecValue(envelope, raw);
  const { callback, deviceId, connection } = event;
  signal.throwIfAborted();
  if (event.kind === "close") {
    await handler.onClose?.(deviceId, event.reason, connection);
  } else {
    const body = await readDeviceBody(event.body, event.maxFrameBytes, pull);
    signal.throwIfAborted();
    if (event.kind === "hello") {
      const result = await handler.onHello(deviceId, body, signal, connection);
      signal.throwIfAborted();
      return checkControlReply({ callback, answer: codecValue(hello, result) });
    }
    await handler.onFrame?.(deviceId, body, connection);
  }
  signal.throwIfAborted();
  return { callback, done: true };
}

interface LocalCallbacks {
  protocol: string | undefined;
  scope: Omit<CodecScope, "invocation">;
  binding: DeviceBinding;
  signal: AbortSignal;
  /** Check the grant and completed hand-back of this original lease, never the new socket. */
  released: DeviceBinding["check"];
  scheduler: CallbackScheduler;
  devices: DevicesCtx;
  acknowledge: DialInChannel["request"];
  peer: (controls: DeviceControls) => Pick<IsolatedRpcPeer, "call">;
}

const serviceEvent = z.strictObject({
  op: z.literal("service.event"),
  name: z.string().regex(DEVICE_SERVICE_ID_RE),
  seq: z.int().positive(),
  body: z.string(),
});
function refuse(): never {
  throw new IsolatedRpcError("refused");
}

function frameHooks(
  controls: DeviceControls,
  body: unknown,
  devices: DevicesCtx,
  acknowledge: DialInChannel["request"],
) {
  const scope = controls.invocation.laneScope();
  const run = (ticket: unknown) => controls.dispatch(scope, ticket);
  const recorded = z.strictObject({ done: z.literal(true) });
  const event = serviceEvent.safeParse(body);
  if (!event.success) {
    if (parseDeviceFrame(body, "event").type !== "consent") refuse();
    return {
      async before() {
        codecValue(
          recorded,
          await run(controls.reportChanged(devices.reportChanged.bind(devices))),
        );
      },
      async after() {},
    };
  }
  const { name, seq } = event.data;
  const bytes = Buffer.from(event.data.body, "base64");
  if (bytes.length > DEVICE_SERVICE_MAX_MESSAGE || bytes.toString("base64") !== event.data.body)
    refuse();
  deviceJson(bytes.toString("latin1"), 6 * bytes.length + 2);
  return {
    async before() {
      codecValue(
        recorded,
        await run(
          controls.serviceEvent(
            { service: name, seq, body: bytes },
            devices.serviceEvent.bind(devices),
          ),
        ),
      );
    },
    async after() {
      const ticket = controls.request(
        { op: "service.event.ack", name, seq },
        controls.invocation.remainingMs(),
        acknowledge,
      );
      const reply = parseDeviceFrame(
        await readDeviceBody(await run(ticket), controls.binding.maxFrameBytes, run),
        "res",
      );
      if (!reply.ok || reply.result !== null) refuse();
    },
  };
}

/** Per authenticated connection. Gateway settlement and security-event mirroring happen
 * upstream. Only protocol bodies reach the child, never the program or debt envelope. */
export function localCallbacks(host: LocalCallbacks): Required<DialInHandler> {
  const { scheduler, peer, signal, released, devices, acknowledge } = host;
  const scope = { ...host.scope };
  const connection = { ...host.binding.connection };
  if (
    host.protocol !== DEVICE_DIAL_IN_PROTOCOL ||
    scope.role !== "gateway" ||
    !scope.orgId ||
    host.binding.provider !== "device-local" ||
    !host.binding.connection?.leaseGeneration
  )
    refuse();
  const binding = { ...host.binding, connection: { ...host.binding.connection } };
  const { deviceId, maxFrameBytes } = binding;
  let state: "new" | "hello" | "active" | "closed" = "new";
  let queue = Promise.resolve();
  let pending = 0;
  function identity(id: string, info: DialInConnectionInfo) {
    if (
      id !== deviceId ||
      info.orgId !== scope.orgId ||
      info.machineId !== connection.machineId ||
      info.connectionId !== connection.connectionId
    )
      refuse();
  }
  async function invoke(event: Event, parent?: AbortSignal) {
    const terminal = event.kind === "close";
    const maxTimeoutMs = terminal
      ? DEVICES_STOP_MS
      : event.kind === "hello"
        ? HELLO_TIMEOUT_MS
        : CODEC_RPC_CEILING_MS;
    const invocation = new CodecInvocation<unknown, unknown>(
      { ...scope, invocation: randomUUID() },
      {
        parentDeadline: performance.now() + maxTimeoutMs,
        maxTimeoutMs,
        maxReferences: 16,
        ...(parent && { signal: parent }),
      },
    );
    try {
      const controls = new DeviceControls(
        invocation,
        terminal ? { ...binding, check: released } : binding,
      );
      const hooks =
        event.kind === "frame" ? frameHooks(controls, event.body, devices, acknowledge) : undefined;
      return await dispatchDeviceCallback(controls, event, scheduler, peer(controls), hooks);
    } finally {
      if (!invocation.signal.aborted) invocation.close();
    }
  }
  return {
    async onHello(id, body, parent, info) {
      identity(id, info);
      if (state !== "new") refuse();
      deviceJson(body, maxFrameBytes);
      const parsed = parseDeviceFrame(body, "hello");
      state = "hello";
      const linked = linkSignals([signal, parent]);
      try {
        const result = await invoke({ kind: "hello", body: parsed }, linked.signal);
        if (!result) refuse();
        state = result.ok ? "active" : "closed";
        return result;
      } finally {
        linked.dispose();
      }
    },
    async onFrame(id, body, info) {
      identity(id, info);
      if (state !== "active" || pending >= MAX_EVENTS_IN_FLIGHT) refuse();
      const snapshot: unknown = JSON.parse(deviceJson(body, maxFrameBytes));
      pending++;
      const task = queue
        .then(async () => {
          if (state !== "active") refuse();
          await invoke({ kind: "frame", body: snapshot }, signal);
        })
        .finally(() => {
          pending--;
        });
      queue = task.catch(() => {});
      await task;
    },
    async onClose(id, reason, info) {
      identity(id, info);
      if (state !== "active" || !signal.aborted) refuse();
      state = "closed";
      await invoke({ kind: "close", reason });
    },
  };
}
