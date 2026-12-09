import {
  FILE_PREVIEW_EXTENSION_POINT,
  FILE_PREVIEW_MAX_BYTES,
  type FilePreviewArgs,
  type FilePreviewReadReference,
  type UiView,
  validateFilePreviewProvider,
  validateUiView,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { IsolatedRpcError, RpcByteChunk } from "../rpc-frame.js";
import { CODEC_CREDIT_BYTES, CodecCreditWindow, checkControlReply } from "./framing.js";
import { type CodecInvocation, type CodecScope, codecValue, type ExtensionCodec } from "./index.js";

export const FILE_PREVIEW_TIMEOUT_MS = 10_000;
export const filePreviewCodec = {
  point: FILE_PREVIEW_EXTENSION_POINT,
  methods: { render: { maxTimeoutMs: FILE_PREVIEW_TIMEOUT_MS } },
} as const satisfies ExtensionCodec;

const base = z.strictObject({
  orgId: z.string(),
  file: z.strictObject({
    id: z.string(),
    name: z.string(),
    contentType: z.string(),
    size: z.number().int().min(0).max(FILE_PREVIEW_MAX_BYTES),
  }),
  locale: z.enum(["en", "zh"]),
  handle: z.string().regex(/^[a-f0-9]{32}$/),
});
const request = z.discriminatedUnion("source", [
  base.extend({
    source: z.literal("conversation"),
    accountId: z.string(),
    conversationId: z.string().optional(),
  }),
  base.extend({ source: z.literal("share"), shareId: z.string() }),
  base.extend({
    source: z.literal("skill"),
    accountId: z.string(),
    skillId: z.string(),
    version: z.number().int(),
    path: z.string(),
  }),
]);

export const previewMetadata = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/),
    title: z.strictObject({ en: z.string(), zh: z.string() }),
    accepts: z.strictObject({
      mimeTypes: z.array(z.string()).optional(),
      extensions: z.array(z.string()).optional(),
    }),
    maxBytes: z.number().int().min(1).max(FILE_PREVIEW_MAX_BYTES),
    renderId: z.string().optional(),
    embed: z.string().optional(),
  })
  .superRefine(({ renderId, ...previewer }, ctx) => {
    if (
      (renderId !== undefined && renderId !== `file-preview.render:${previewer.id}`) ||
      validateFilePreviewProvider({
        previewers: [{ ...previewer, ...(renderId && { render: () => {} }) }],
      }).length > 0
    )
      ctx.addIssue({ code: "custom" });
  });

export const previewRequest = (value: unknown) => codecValue(request, value);

export function previewReply(value: unknown): UiView {
  if (validateUiView(value).length) throw new IsolatedRpcError("invalid");
  return checkControlReply(value as UiView);
}

type Open = (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;

/** Kernel-private attachment made by the render entry point after authorizing the file. */
export const previewSources = new WeakMap<FilePreviewArgs, { open: Open; deadline: number }>();

export function previewInvocationRequest(
  args: FilePreviewArgs,
  maxBytes: number,
  invocation: CodecInvocation<unknown, unknown>,
): ReturnType<typeof previewRequest> & FilePreviewReadReference {
  const source = previewSources.get(args);
  if (!source || args.file.size > maxBytes || args.orgId !== invocation.laneScope().orgId)
    throw new IsolatedRpcError("refused");
  const { config: _config, read: _read, signal: _signal, ...meta } = args;
  const handle = invocation.issueHandle(
    new PreviewRead(source.open, args.file.size, invocation.signal),
  );
  return { ...previewRequest({ ...meta, handle }), handle };
}

export function pullPreview(
  id: unknown,
  invocation: CodecInvocation<unknown, unknown> | undefined,
  requester: CodecScope | undefined,
  signal: AbortSignal,
) {
  const source = typeof id === "string" && requester && invocation?.resolveHandle(id, requester);
  if (!(source instanceof PreviewRead)) throw new IsolatedRpcError("refused");
  return source.pull(signal);
}

class PreviewRead {
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array = new Uint8Array(0);
  private reading = false;
  private closed = false;
  private seen = 0;
  private readonly credit: CodecCreditWindow;

  constructor(
    private readonly open: Open,
    private readonly size: number,
    private readonly lifetime: AbortSignal,
  ) {
    this.credit = new CodecCreditWindow(size);
    lifetime.addEventListener("abort", this.close, { once: true });
  }

  async pull(signal: AbortSignal) {
    if (this.reading || this.closed || signal.aborted || this.lifetime.aborted)
      throw new IsolatedRpcError("refused");
    this.reading = true;
    const abortPull = () => this.close();
    signal.addEventListener("abort", abortPull, { once: true });
    try {
      if (!this.reader) {
        // abort-any(short): roots are this codec invocation's signal and the pull's signal
        const stream = await this.open(AbortSignal.any([this.lifetime, signal]));
        if (this.closed) {
          void stream.cancel().catch(() => {});
          throw new IsolatedRpcError("cancelled");
        }
        this.reader = stream.getReader();
      }
      while (this.pending.byteLength === 0) {
        const { done, value } = await this.reader.read();
        if (this.closed) throw new IsolatedRpcError("cancelled");
        if (done) {
          this.close();
          if (this.seen !== this.size) throw new IsolatedRpcError("invalid");
          return { done: true };
        }
        this.seen += value.byteLength;
        if (this.seen > this.size) throw new IsolatedRpcError("invalid");
        this.pending = value;
      }
      const bytes = this.pending.subarray(0, CODEC_CREDIT_BYTES);
      this.pending = this.pending.subarray(bytes.byteLength);
      this.credit.grant(bytes.byteLength);
      this.credit.consume(bytes.byteLength);
      return new RpcByteChunk({ done: false }, bytes);
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.reading = false;
      signal.removeEventListener("abort", abortPull);
    }
  }

  private readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.removeEventListener("abort", this.close);
    this.pending = new Uint8Array(0);
    const reader = this.reader;
    if (reader) {
      void reader
        .cancel()
        .catch(() => {})
        .finally(() => reader.releaseLock());
    }
  };
}

export async function readPreview(size: number, pull: () => Promise<unknown>): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let offset = 0;
  for (;;) {
    const chunk = await pull();
    if (!(chunk instanceof RpcByteChunk)) {
      if (
        typeof chunk === "object" &&
        chunk !== null &&
        "done" in chunk &&
        chunk.done === true &&
        offset === size
      )
        return out;
      throw new IsolatedRpcError("invalid");
    }
    if (
      !chunk.bytes.byteLength ||
      chunk.bytes.byteLength > CODEC_CREDIT_BYTES ||
      offset + chunk.bytes.byteLength > size
    )
      throw new IsolatedRpcError("invalid");
    out.set(chunk.bytes, offset);
    offset += chunk.bytes.byteLength;
  }
}
