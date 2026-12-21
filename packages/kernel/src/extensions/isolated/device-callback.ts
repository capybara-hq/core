import type { DialInHandler } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { checkControlReply, readBoundedBytes } from "./codecs/framing.js";
import { codecValue } from "./codecs/index.js";
import { IsolatedRpcError } from "./rpc-frame.js";

const id = z.string().min(1).max(128);
export const callback = z.string().regex(/^[a-f0-9]{32}$/);
const fields = {
  callback,
  deviceId: id,
  connection: z.strictObject({ orgId: id, machineId: id, connectionId: id }),
};
export const reason = z.enum(["offline", "replaced", "revoked", "deleted"]);
export const envelope = z.discriminatedUnion("kind", [
  z.strictObject({ ...fields, kind: z.literal("close"), reason }),
  z.strictObject({
    ...fields,
    kind: z.enum(["hello", "frame"]),
    maxFrameBytes: z.number().int().positive(),
    body: z.strictObject({ handle: callback, size: z.number().int().positive() }),
  }),
]);
/** Child half of the callback. A successful acknowledgement follows the awaited handler. */
export async function receiveDeviceCallback(
  raw: unknown,
  signal: AbortSignal,
  handler: DialInHandler,
  pull: (ticket: { kind: "pull"; handle: string }) => Promise<unknown>,
  method?: string,
): Promise<unknown> {
  const event = codecValue(envelope, raw);
  const { callback, deviceId, connection } = event;
  if (
    method &&
    method !==
      ({ hello: "dialIn.onHello", frame: "dialIn.onFrame", close: "dialIn.onClose" } as const)[
        event.kind
      ]
  )
    throw new IsolatedRpcError("refused");
  signal.throwIfAborted();
  if (event.kind === "close") {
    await handler.onClose?.(deviceId, event.reason, connection);
  } else {
    if (event.body.size > event.maxFrameBytes) throw new IsolatedRpcError("invalid");
    const bytes = await readBoundedBytes(event.body.size, () =>
      pull({ kind: "pull", handle: event.body.handle }),
    );
    const body: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
    signal.throwIfAborted();
    if (event.kind === "hello") {
      const result = await handler.onHello(deviceId, body, signal, connection);
      signal.throwIfAborted();
      return checkControlReply({ callback, answer: result });
    }
    await handler.onFrame?.(deviceId, body, connection);
  }
  signal.throwIfAborted();
  return { callback, done: true };
}
