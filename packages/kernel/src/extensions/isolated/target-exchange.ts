import type { DevicePersonHandle } from "@capybara-hq/plugin-sdk";
import { type ConversationsCtx, CtxReadError } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { personOf } from "../../device-access/person-handles.js";
import {
  issueServiceMirror,
  issueTargetHandles,
  resolveTargetPerson,
  runTargetMirror,
  type TargetDispatch,
} from "./codecs/conversation-target.js";
import { CODEC_CREDIT_BYTES } from "./codecs/framing.js";
import {
  type CodecInvocation,
  type CodecScope,
  CodecSink,
  type CodecSinkBudget,
  codecValue,
} from "./codecs/index.js";
import { inlineLimit, parseBytes, targetFields, transferLimit } from "./codecs/target-wire.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc-frame.js";

const writeMethod = z.enum(["appendExternal", "setExternalState", "streamExternalText"]);
const chunkHeader = z.strictObject({
  transfer: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  total: z.number().int().min(1).max(transferLimit),
});
class Input {
  offset = 0;
  constructor(readonly bytes: Buffer) {}
}
function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * A host service event delivered to a conversation target provider (5.1e PR 4e): the kernel's
 * stored event, its device's org and owner. Its mirror writes reach only that owner's
 * conversations on that device.
 */
export interface ServiceEventDispatch {
  method: "service";
  args: {
    orgId: string;
    accountId: string;
    deviceId: string;
    seq: number;
    body: Uint8Array;
  };
}

/** One broker endpoint per dispatch. Only the kernel selects the method and the dispatch owner. */
export class TargetExchange {
  private cachedRequest?: ReturnType<TargetExchange["buildRequest"]>;
  private upload?: { key: string; offset: number; sink: CodecSink } | undefined;
  constructor(
    private readonly codec: CodecInvocation<unknown, unknown>,
    private readonly dispatch: TargetDispatch | ServiceEventDispatch,
    private readonly extension: string,
    private readonly signal: AbortSignal,
    private readonly budget: CodecSinkBudget | undefined,
  ) {
    codec.signal.addEventListener("abort", () => this.discardUpload(), { once: true });
  }

  private discardUpload() {
    const upload = this.upload;
    this.upload = undefined;
    upload?.sink.close();
  }

  request() {
    this.codec.remainingMs();
    this.signal.throwIfAborted();
    this.cachedRequest ??= this.buildRequest();
    return this.cachedRequest;
  }

  private buildRequest() {
    const { codec, dispatch, signal, extension } = this;
    const authority = { extension, signal, check: () => signal.throwIfAborted() };
    if (dispatch.method === "service") {
      const { orgId, accountId, deviceId, seq, body } = dispatch.args;
      const mirror = issueServiceMirror(codec, authority, { orgId, accountId, deviceId });
      const fields = {
        orgId,
        accountId,
        deviceId,
        seq,
        body: Buffer.from(body).toString("base64"),
      };
      return { mirror, input: this.input(fields) };
    }
    const handles = issueTargetHandles(codec, authority, dispatch);
    const fields = targetFields(dispatch.method, dispatch.args);
    return { ...handles, input: this.input(fields) };
  }

  /** The request's fields inline, or behind a pull handle above the inline budget. */
  private input(fields: Record<string, unknown>) {
    const { codec } = this;
    const bytes = Buffer.from(JSON.stringify(fields));
    if (bytes.length > transferLimit) refuse();
    return bytes.length > inlineLimit
      ? { pull: codec.issueHandle(new Input(bytes)), size: bytes.length }
      : { fields };
  }

  /**
   * The kernel's own person handle behind a reference this dispatch issued, for a host service
   * call to `deviceId` (5.1e PR 4p): only from the dispatch's own lane scope, while it is live, and
   * only to the device the dispatch was restricted to, if any.
   */
  person(requester: CodecScope, id: string, deviceId: string): DevicePersonHandle {
    this.signal.throwIfAborted();
    // a service event carries no person: its handler makes no host service calls
    if (this.dispatch.method === "service") refuse();
    return resolveTargetPerson(
      this.codec,
      requester,
      this.extension,
      this.dispatch.method,
      id,
      deviceId,
    );
  }

  /** The org and account this dispatch runs for, while its person handle is live. */
  owner(requester: CodecScope): { orgId: string; accountId: string } {
    this.codec.remainingMs();
    this.signal.throwIfAborted();
    if (!this.codec.accepts(requester) || this.dispatch.method === "service") refuse();
    const owner = personOf(this.dispatch.args.person);
    if (!owner) refuse();
    return { orgId: owner.orgId, accountId: owner.accountId };
  }

  async callback(
    name: string,
    args: unknown[],
    requester: CodecScope,
    ctx: ConversationsCtx,
    signal: AbortSignal,
  ) {
    try {
      return await this.receive(name, args, requester, ctx, signal);
    } catch (error) {
      this.discardUpload();
      throw error;
    }
  }

  private async receive(
    name: string,
    args: unknown[],
    requester: CodecScope,
    ctx: ConversationsCtx,
    signal: AbortSignal,
  ) {
    const { codec, extension, dispatch } = this;
    this.signal.throwIfAborted();
    signal.throwIfAborted();
    const [id, operation, value, chunk] = args;
    if (typeof id !== "string") refuse();
    if (name === "target.read" && args.length === 2) {
      const input = codec.resolveHandle(id, requester);
      if (!(input instanceof Input) || operation !== input.offset) refuse();
      const part = input.bytes.subarray(input.offset, input.offset + CODEC_CREDIT_BYTES);
      input.offset += part.length;
      if (input.offset === input.bytes.length) codec.releaseHandle(id, requester);
      return new RpcByteChunk({}, part);
    }
    if (dispatch.method === "targets" || dispatch.method === "deleted") refuse();
    const method = codecValue(writeMethod, operation);
    return runTargetMirror(codec, requester, extension, dispatch.method, id, async (scoped) => {
      let body = value;
      if (name === "target.chunk" && args.length === 4 && chunk instanceof Uint8Array) {
        const { transfer, offset, total } = codecValue(chunkHeader, value);
        const key = JSON.stringify([id, method, transfer, total]);
        if (!this.upload && offset === 0)
          this.upload = { key, offset: 0, sink: new CodecSink(total, this.budget) };
        const upload = this.upload;
        if (
          !upload ||
          upload.key !== key ||
          offset !== upload.offset ||
          chunk.length !== Math.min(CODEC_CREDIT_BYTES, total - offset)
        )
          refuse();
        upload.sink.write(chunk);
        upload.offset += chunk.length;
        if (upload.offset < total) return null;
        try {
          body = parseBytes(upload.sink.take());
        } finally {
          this.discardUpload();
        }
      } else {
        if (name !== "target.write" || args.length !== 3) refuse();
        // Writes are serialized by the child. A complete inline write abandons any partial body.
        this.discardUpload();
      }
      try {
        // These are the instance's gated ctx methods. They recheck the live row and the
        // provides lease after queueing and inside the durable transactions.
        await scoped((body as { conversationId?: unknown } | null)?.conversationId, () =>
          ctx[method](body as never),
        );
        return null;
      } catch (error) {
        if (
          error instanceof CtxReadError &&
          (error.code === "org_disabled" ||
            error.code === "invalid_args" ||
            error.code === "external_event_limit")
        )
          return error.code;
        throw error;
      }
    });
  }
}
