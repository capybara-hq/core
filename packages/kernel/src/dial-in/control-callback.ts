import type { DialInHandler } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { CallbackScheduler } from "../extensions/isolated/callback-scheduler.js";
import {
  type DeviceControls,
  deviceJson,
  readDeviceBody,
} from "../extensions/isolated/codecs/device-controls.js";
import { CODEC_CONTROL_BYTES, checkControlReply } from "../extensions/isolated/codecs/framing.js";
import { CODEC_RPC_CEILING_MS, codecValue } from "../extensions/isolated/codecs/index.js";
import { IsolatedRpcError, type IsolatedRpcPeer } from "../extensions/isolated/rpc.js";
import { HELLO_TIMEOUT_MS } from "./gateway.js";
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
  z.strictObject({ ok: z.literal(false), code: z.string(), message: z.string() }),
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
      try {
        await controls.authorized();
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
        if ("answer" in result) return result.answer;
      } finally {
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
