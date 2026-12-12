import { z } from "zod";
import { IsolatedRpcError, jsonBytes, RpcByteChunk } from "../rpc-frame.js";
import { CODEC_CREDIT_BYTES, readBoundedBytes } from "./framing.js";
import {
  CODEC_SINK_MAX_BYTES,
  type CodecInvocation,
  type CodecScope,
  type CodecSinkBudget,
  codecValue,
} from "./index.js";

export const POLICY_INLINE_BYTES = 16 * 1024;
const deny = z.strictObject({ deny: z.string() });
const verdict = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("allow") }),
  z.strictObject({ kind: z.literal("deny"), reason: z.string() }),
]);

/** Only the handler's successful void return can produce an allow. */
export function policyVerdict(value: unknown) {
  const result =
    value === undefined
      ? ({ kind: "allow" } as const)
      : ({ kind: "deny", reason: codecValue(deny, value).deny } as const);
  return boundedVerdict(result);
}

function boundedVerdict(value: unknown) {
  if (jsonBytes(value, POLICY_INLINE_BYTES) > POLICY_INLINE_BYTES)
    throw new IsolatedRpcError("invalid");
  return codecValue(verdict, value);
}

export function policyDecision(value: unknown) {
  const reply = boundedVerdict(value);
  return reply.kind === "deny" ? { deny: reply.reason } : undefined;
}

const request = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inline"), event: z.record(z.string(), z.unknown()) }),
  z.strictObject({
    kind: z.literal("read"),
    handle: z.string().length(32),
    size: z.number().int().gt(POLICY_INLINE_BYTES).max(CODEC_SINK_MAX_BYTES),
  }),
]);

/** Each read grants one chunk. A decision before the final read is incomplete. */
class PolicyInput {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  pull() {
    if (this.offset === this.bytes.length) return { done: true };
    const bytes = this.bytes.subarray(this.offset, this.offset + CODEC_CREDIT_BYTES);
    this.offset += bytes.length;
    return new RpcByteChunk({ done: false }, bytes);
  }
}

export function policyRequest(
  event: unknown,
  codec: CodecInvocation<unknown, unknown>,
  budget: CodecSinkBudget | undefined,
) {
  const size = jsonBytes(event, CODEC_SINK_MAX_BYTES);
  if (size <= POLICY_INLINE_BYTES) return { kind: "inline", event } as const;
  if (size > CODEC_SINK_MAX_BYTES) throw new IsolatedRpcError("invalid");
  codec.remainingMs();
  if (!budget?.reserve(size)) throw new IsolatedRpcError("overloaded");
  try {
    const bytes = Buffer.from(JSON.stringify(event));
    if (bytes.length !== size) throw new IsolatedRpcError("invalid");
    const handle = codec.issueHandle(new PolicyInput(bytes));
    // Completion, cancellation and expiry all clear handles and abort this signal.
    codec.signal.addEventListener("abort", () => budget.release(size), { once: true });
    return { kind: "read", handle, size } as const;
  } catch (error) {
    budget.release(size);
    throw error;
  }
}

export function pullPolicy(
  id: unknown,
  codec: CodecInvocation<unknown, unknown> | undefined,
  requester: CodecScope | undefined,
) {
  const input = typeof id === "string" && requester && codec?.resolveHandle(id, requester);
  if (!(input instanceof PolicyInput)) throw new IsolatedRpcError("refused");
  const chunk = input.pull();
  if (!(chunk instanceof RpcByteChunk) && requester && typeof id === "string")
    codec?.releaseHandle(id, requester);
  return chunk;
}

export async function readPolicy(value: unknown, pull: (id: string) => Promise<unknown>) {
  const input = codecValue(request, value);
  if (input.kind === "inline") {
    if (jsonBytes(input.event, POLICY_INLINE_BYTES) > POLICY_INLINE_BYTES)
      throw new IsolatedRpcError("invalid");
    return input.event;
  }
  const bytes = await readBoundedBytes(input.size, () => pull(input.handle));
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}
