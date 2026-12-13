import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ISOLATED_MODEL_UPLOAD_BYTES } from "../child-protocol.js";
import { IsolatedRpcError, jsonBytes, RpcByteChunk, validateDecoded } from "../rpc-frame.js";
import { CODEC_CONTROL_BYTES, CODEC_CREDIT_BYTES, readBoundedBytes } from "./framing.js";
import type { CodecSinkBudget } from "./index.js";
import { checkModelCancellation } from "./model-cancellation.js";
import { modelError } from "./model-events.js";

const inline = z.strictObject({ inline: z.unknown() });
const end = z.strictObject({ done: z.literal(true) });
const ticket = z.uuid();
const manifest = z.strictObject({
  ticket,
  bytes: z.number().int().positive().max(ISOLATED_MODEL_UPLOAD_BYTES),
});
type Input = { inline: unknown } | z.infer<typeof manifest>;
const pull = z.strictObject({ ticket, offset: z.number().int().nonnegative() });

function invalid(): never {
  throw new IsolatedRpcError("invalid");
}

/** Per peer. A ticket grants exactly one sequential read, never a lookup by file or model id.
 * The next credit is only available in the previous reply. Share the byte budget across peers. */
export class ModelInputs {
  private readonly readers = new Map<string, (offset: number) => unknown>();
  constructor(private readonly budget: CodecSinkBudget) {}

  read(payload: unknown) {
    const request = pull.safeParse(payload);
    if (!request.success) invalid();
    const reader = this.readers.get(request.data.ticket);
    if (!reader) throw new IsolatedRpcError("refused");
    return reader(request.data.offset);
  }

  async dispatch<T>(
    value: unknown,
    signal: AbortSignal,
    deadline: number,
    send: (input: Input) => Promise<T>,
    requireHandle = false,
  ): Promise<T> {
    const check = () => {
      checkModelCancellation(signal);
      if (!Number.isFinite(deadline) || performance.now() >= deadline) throw modelError("timeout");
    };
    check();
    let size: number;
    try {
      size = jsonBytes(value, ISOLATED_MODEL_UPLOAD_BYTES);
    } catch {
      throw modelError("invalid_request");
    }
    if (size > ISOLATED_MODEL_UPLOAD_BYTES || value === undefined)
      throw modelError("invalid_request");
    // Leave room for the method, lease and invocation envelope.
    if (!requireHandle && size <= CODEC_CONTROL_BYTES / 2) {
      check();
      const result = await send({ inline: value });
      check();
      return result;
    }
    let key = randomUUID();
    let offset = 0;
    let done = false;
    const close = () => {
      this.readers.delete(key);
    };
    if (!this.budget.reserve(size)) throw modelError("overloaded");
    try {
      const bytes = Buffer.from(JSON.stringify(value));
      if (bytes.length !== size) throw modelError("invalid_request");
      const read = (at: number) => {
        check();
        if (at !== offset) invalid();
        close();
        if (offset === size) {
          done = true;
          return { done: true };
        }
        const chunk = bytes.subarray(offset, offset + CODEC_CREDIT_BYTES);
        offset += chunk.length;
        key = randomUUID();
        this.readers.set(key, read);
        return new RpcByteChunk(key, chunk);
      };
      check();
      this.readers.set(key, read);
      signal.addEventListener("abort", close, { once: true });
      const result = await send({ ticket: key, bytes: size });
      check();
      if (!done) invalid();
      return result;
    } finally {
      signal.removeEventListener("abort", close);
      close();
      this.budget.release(size);
    }
  }
}

/** Child only. Decode the selected SDK input after exact length and EOF, before provider entry. */
export async function readModelInput(
  input: unknown,
  read: (payload: unknown) => Promise<unknown>,
): Promise<unknown> {
  const small = inline.safeParse(input);
  if (small.success) {
    if (
      small.data.inline === undefined ||
      jsonBytes(small.data.inline, CODEC_CONTROL_BYTES) > CODEC_CONTROL_BYTES / 2
    )
      invalid();
    return small.data.inline;
  }
  const parsed = manifest.safeParse(input);
  if (!parsed.success) invalid();
  let key = parsed.data.ticket;
  let offset = 0;
  const bytes = await readBoundedBytes(parsed.data.bytes, async () => {
    const part = await read({ ticket: key, offset });
    if (part instanceof RpcByteChunk) {
      if (!ticket.safeParse(part.metadata).success || part.metadata === key) invalid();
      key = part.metadata;
      offset += part.bytes.length;
    } else if (!end.safeParse(part).success) invalid();
    return part;
  });
  try {
    const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    validateDecoded(result);
    return result;
  } catch {
    invalid();
  }
}
