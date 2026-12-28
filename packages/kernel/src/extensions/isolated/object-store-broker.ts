import type {
  Logger,
  ObjectHead,
  ObjectStore,
  StorageOperation,
  StorageStep,
} from "@capybara-hq/plugin-sdk";
import { ExtensionPointUnavailableError } from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import type { CleanupReservation } from "../storage-cleanup-policy.js";
import type { CodecInvocation, CodecScope, CodecSinkBudget } from "./codecs/index.js";
import {
  refuseStore,
  storageHandle,
  storageOperation,
  storageStep,
} from "./codecs/object-store.js";
import type { CallLabels, IsolationObserver } from "./metrics.js";
import { MultipartOwner, storageDiagnostics } from "./multipart-owner.js";
import { IsolatedRpcError } from "./rpc-frame.js";
import { type reviewedStorageConfig, type S3Transport, storageFailure } from "./s3-transport.js";
import { PersonalStorageAdmission, releaseReservation } from "./storage-admission.js";
import { MAX_PARTS, MultipartSource, PART_SIZE, storageStream } from "./storage-stream.js";

export { storageDiagnostics };

type Download = { head: ObjectHead; body: ReadableStream<Uint8Array> };
type Transfer = {
  body?: Uint8Array | ReadableStream<Uint8Array>;
  open?: (download: Download) => void;
};
type Telemetry = {
  unavailable?: () => void;
  transient?: () => void;
  log: Pick<Logger, "warn">;
  observer?: Pick<IsolationObserver, "streamOpened" | "streamClosed" | "streamFrame"> | undefined;
};

type Config = ReturnType<typeof reviewedStorageConfig>;
type Invocation = CodecInvocation<unknown, unknown>;
type Confirm = () => Promise<boolean>;

/** The provider selects steps, never a URL, key, credential, policy, deletion page or result. */
export class StorageBinding {
  readonly operation: StorageOperation;
  private readonly lifetime = linkSignals();
  private source: MultipartSource | undefined;
  private reservation: CleanupReservation | undefined;
  private owner?: MultipartOwner;
  private uploadId: string | undefined;
  private readonly parts: { PartNumber: number; ETag: string }[] = [];
  private transfer: ReturnType<typeof storageStream> | undefined;
  private labels: CallLabels | undefined;
  private streaming = false;
  private total = 0;
  private busy = false;
  private failed = false;
  private retry = false;
  get retryable() {
    return this.retry;
  }
  private page: string[] | undefined;
  private previous: string | undefined;
  private deleted = 0;
  private result: unknown;
  private terminal = false;
  private confirm?: Confirm;
  constructor(
    value: StorageOperation,
    private readonly config: Config,
    private readonly transport: S3Transport,
    private readonly current: () => boolean,
    private readonly io: Transfer = {},
    private readonly telemetry?: Telemetry,
    generation?: AbortSignal,
    private readonly budget?: CodecSinkBudget,
    private readonly personal?: PersonalStorageAdmission,
  ) {
    this.operation = storageOperation(value);
    this.lifetime.signal.addEventListener("abort", () => this.owner?.cancel(), { once: true });
    this.lifetime.follow(generation);
  }
  private readonly cancelled = new AbortController();
  private detachCodec?: () => void;
  get cancellation(): AbortSignal {
    return this.cancelled.signal;
  }
  /** Observe only active work. Normal codec disposal after a result is not a withdrawal. */
  watchCancellation(signal: AbortSignal, codec = false) {
    const cancel = () => {
      if (codec && signal.reason instanceof IsolatedRpcError && signal.reason.code === "closed")
        return;
      this.cancelled.abort();
      this.lifetime.abort();
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    return () => signal.removeEventListener("abort", cancel);
  }
  finishedCodec() {
    this.detachCodec?.();
  }
  followInvocation(signal: AbortSignal) {
    this.lifetime.follow(signal);
  }
  request(codec: Invocation, confirm: Confirm) {
    if (this.confirm || codec.laneScope().mode !== "deployment") return refuseStore();
    this.confirm = confirm;
    this.detachCodec = this.watchCancellation(codec.signal, true);
    this.labels = {
      mode: "deployment",
      role: codec.laneScope().role,
      laneClass: "standard",
      orgId: undefined,
    };
    return {
      operation: this.operation,
      handle: codec.issueHandle(this),
      ...(this.operation.method === "uri" && { bucket: this.config.bucket }),
    };
  }
  private async check(codec: Invocation) {
    codec.remainingMs();
    if (!(await this.confirm?.()) || this.failed || !this.current()) return refuseStore();
    this.lifetime.signal.throwIfAborted();
    codec.remainingMs();
  }
  private async reservePersonalMultipart(codec: Invocation, signal: AbortSignal): Promise<void> {
    if (!this.personal) return;
    try {
      const reservation = await PersonalStorageAdmission.reserve(
        this.personal,
        this.config,
        signal,
        codec.remainingMs(),
      );
      if (signal.aborted || this.failed || !this.current()) {
        await releaseReservation(reservation, this.telemetry?.log);
        return refuseStore();
      }
      this.reservation = reservation;
      await this.check(codec);
      signal.throwIfAborted();
    } catch {
      return refuseStore();
    }
  }

  private recordStepFailure(error: unknown, aborted: boolean): void {
    if (error instanceof IsolatedRpcError || (this.owner && aborted)) return;
    const failure = storageFailure(error);
    if (!aborted) {
      const { httpStatus, s3Code } = failure;
      // Do not treat a reflected code on a gateway failure as evidence
      // that the deployment credentials are wrong.
      if (
        httpStatus === 0 ||
        httpStatus >= 500 ||
        httpStatus === 429 ||
        httpStatus === 408 ||
        s3Code === "SlowDown" ||
        s3Code === "RequestTimeout"
      ) {
        this.retry = true;
        this.telemetry?.transient?.();
      } else if (
        [
          "RequestTimeTooSkewed",
          "AccessDenied",
          "InvalidAccessKeyId",
          "SignatureDoesNotMatch",
          "NoSuchBucket",
        ].includes(s3Code)
      ) {
        this.telemetry?.unavailable?.();
      }
    }
    this.telemetry?.log.warn(
      failure.s3Code === "RequestTimeTooSkewed"
        ? "Object storage request failed. Check kernel and storage server clocks and NTP synchronization."
        : "Object storage request failed",
      failure,
    );
  }

  async step(
    codec: Invocation,
    scope: CodecScope,
    id: string,
    action: StorageStep,
    signal: AbortSignal,
  ) {
    if (
      this.busy ||
      this.terminal ||
      this.operation.method === "uri" ||
      codec.resolveHandle(id, scope) !== this
    )
      return refuseStore();
    this.busy = true;
    const active = linkSignals([signal, this.lifetime.signal]);
    const cancel = () => this.lifetime.abort();
    signal.addEventListener("abort", cancel, { once: true });
    let ok = false;
    try {
      await this.check(codec);
      active.signal.throwIfAborted();
      if (
        this.personal &&
        this.operation.method === "put" &&
        this.operation.size === undefined &&
        action === "beginMultipart" &&
        !this.transfer
      ) {
        await this.reservePersonalMultipart(codec, active.signal);
      }
      const count = await this.perform(
        action,
        active.signal,
        () => this.check(codec),
        () => codec.remainingMs(),
      );
      await this.check(codec);
      active.signal.throwIfAborted();
      ok = true;
      if (count !== undefined) return { done: false, count };
      if (!codec.releaseHandle(id, scope)) return refuseStore();
      this.terminal = true;
      return { done: true, instruction: codec.issueHandle(this) };
    } catch (error) {
      this.failed = true;
      this.recordStepFailure(error, active.signal.aborted);
      this.lifetime.abort();
      // Never pass vendor errors, headers, policies or response bodies back through RPC.
      throw error instanceof IsolatedRpcError ? error : new IsolatedRpcError("failed");
    } finally {
      this.busy = false;
      signal.removeEventListener("abort", cancel);
      active.dispose();
      if (storageDiagnostics.hasSubscribers)
        storageDiagnostics.publish({
          action,
          ok,
          ...(this.owner && { uploadSeq: this.owner.uploadSeq }),
        });
    }
  }
  private readonly stopUpload = () => {
    this.lifetime.abort();
    this.cancelled.abort();
  };
  private openStream(
    source: ReadableStream<Uint8Array>,
    size: number | undefined,
    signal: AbortSignal,
  ) {
    if (!this.labels || this.streaming) return refuseStore();
    this.streaming = true;
    const labels = this.labels;
    const kind = this.operation.method === "put" ? "upload" : "storage";
    this.telemetry?.observer?.streamOpened(labels, kind);
    this.transfer = storageStream(
      source,
      signal,
      size,
      size ?? PART_SIZE * MAX_PARTS,
      () => this.telemetry?.observer?.streamFrame(labels, kind),
      () => this.lifetime.abort(),
      this.owner ? this.stopUpload : undefined,
    );
    return this.transfer;
  }

  private attachPersonalOwner(key: string, signal: AbortSignal, remaining: () => number): void {
    const personal = this.personal;
    if (!personal) return;
    const live = () =>
      PersonalStorageAdmission.serving(personal) &&
      this.current() &&
      !this.failed &&
      !signal.aborted &&
      !this.lifetime.signal.aborted;
    if (!this.reservation || !personal.owners || !live()) {
      refuseStore();
    }
    this.owner = new MultipartOwner(
      personal.owners,
      this.reservation,
      remaining(),
      this.transport.net,
      this.config,
      key,
      {
        live,
        stop: this.stopUpload,
      },
      this.telemetry?.log,
    );
    this.reservation = undefined;
  }

  private async startWrite(
    op: Extract<StorageOperation, { method: "put" }>,
    action: StorageStep,
    signal: AbortSignal,
    remaining: () => number,
  ): Promise<number | undefined> {
    const { key, size, contentType } = op;
    const body = this.io.body;
    if (
      !body ||
      (size !== undefined && size > 5 * 1024 ** 3) ||
      (size === undefined ? action !== "beginMultipart" : action !== "put")
    )
      return refuseStore();
    const source =
      body instanceof Uint8Array
        ? new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(body);
              c.close();
            },
          })
        : body;
    if (this.personal && size === undefined) this.attachPersonalOwner(key, signal, remaining);
    const input = this.openStream(source, size, this.lifetime.signal);
    if (size !== undefined) {
      if (size === 0) await input.done;
      this.result = await this.transport.put(key, contentType, size, input.stream, signal);
      await input.done;
      return;
    }
    this.source = new MultipartSource(input.stream);
    if (this.owner) {
      signal.throwIfAborted();
      this.uploadId = await untilAborted(this.owner.create(contentType), signal);
      return 0;
    }
    try {
      this.uploadId = await this.transport.begin(key, contentType, signal);
    } catch (error) {
      // A cancelled Create may have reached the store without returning its ID.
      if (signal.aborted || this.lifetime.signal.aborted)
        this.telemetry?.log.warn("Object storage multipart cleanup failed", storageFailure(error));
      throw error;
    }
    if (this.lifetime.signal.aborted) {
      await this.abortUpload();
      return refuseStore();
    }
    return 0;
  }

  private async uploadNextPart(
    key: string,
    id: string,
    signal: AbortSignal,
    check: () => Promise<void>,
  ): Promise<number> {
    const source = this.source;
    if (!source) return refuseStore();
    // A short final part still holds the entire backing allocation. Keep
    // its reservation until the transport has stopped using the buffer.
    const budget = this.budget;
    if (!budget?.reserve(PART_SIZE)) throw new IsolatedRpcError("overloaded");
    try {
      const data = await source.next();
      if (data.length || !this.parts.length) {
        const PartNumber = this.parts.length + 1;
        if (PartNumber > MAX_PARTS || (!source.ended && data.length !== PART_SIZE))
          return refuseStore();
        await check();
        signal.throwIfAborted();
        const ETag = await this.transport.upload(key, id, PartNumber, data, signal);
        this.parts.push({ PartNumber, ETag });
        this.total += data.length;
      }
      // Zero tells the provider to request completion. It never chooses a part or upload ID.
      return source.ended ? 0 : this.parts.length;
    } finally {
      budget.release(PART_SIZE);
    }
  }

  private async write(
    op: Extract<StorageOperation, { method: "put" }>,
    action: StorageStep,
    signal: AbortSignal,
    check: () => Promise<void>,
    remaining: () => number,
  ) {
    if (!this.transfer) return this.startWrite(op, action, signal, remaining);
    const id = this.uploadId;
    if (!id || !this.source) return refuseStore();
    if (action === "uploadPart" && !this.source.ended) {
      return this.uploadNextPart(op.key, id, signal, check);
    }
    if (action === "abortMultipart") {
      await this.abortUpload();
      return refuseStore();
    }
    if (action !== "completeMultipart" || !this.source.ended || !this.parts.length)
      return refuseStore();
    await this.transfer.done;
    if (this.total !== this.transfer.size) return refuseStore();
    await check();
    signal.throwIfAborted();
    this.owner?.startCompletion();
    const completion = this.transport.complete(op.key, id, this.parts, signal);
    const etag = this.owner ? await untilAborted(completion, signal) : await completion;
    this.uploadId = undefined;
    this.owner?.complete();
    this.result = {
      key: op.key,
      size: this.total,
      contentType: op.contentType,
      ...(etag && { etag }),
    };
  }

  private async abortUpload() {
    if (this.owner) {
      this.owner.cancel();
      return;
    }
    const id = this.uploadId;
    if (id && this.operation.method === "put") {
      this.uploadId = undefined;
      try {
        if (!this.current())
          return this.telemetry?.log.warn(
            "Object storage multipart cleanup failed",
            storageFailure(undefined),
          );
        await this.transport.abort(this.operation.key, id);
      } catch (error) {
        this.telemetry?.log.warn("Object storage multipart cleanup failed", storageFailure(error));
      }
    }
  }
  private async perform(
    action: StorageStep,
    signal: AbortSignal,
    check: () => Promise<void>,
    remaining: () => number,
  ): Promise<number | undefined> {
    const op = this.operation;
    if (op.method === "put") return this.write(op, action, signal, check, remaining);
    if (op.method === "deletePrefix") {
      if (action === "listForDeletion" && !this.page) {
        const { items } = await this.transport.list(op.prefix, 1000, undefined, signal);
        if (!items.length) {
          this.result = this.deleted;
          return;
        }
        if (items[0]?.key === this.previous) return refuseStore();
        this.page = items.map((item) => item.key);
        this.previous = this.page[0];
        return items.length;
      }
      if (action === "deletePage" && this.page) {
        await this.transport.deletePage(this.page, signal);
        this.deleted += this.page.length;
        this.page = undefined;
        return this.deleted;
      }
      return refuseStore();
    }
    if (action !== op.method) return refuseStore();
    switch (op.method) {
      case "head":
        this.result = await this.transport.head(op.key, signal);
        return;
      case "delete":
        await this.transport.delete(op.key, signal);
        return;
      case "list":
        this.result = await this.transport.list(op.prefix, op.limit, op.cursor, signal);
        return;
      case "presignGet":
      case "presignPut":
        return;
      case "get": {
        if (!this.io.open) return refuseStore();
        const result = await this.transport.get(op, signal);
        if (!result) {
          this.result = null;
          return;
        }
        try {
          await check();
          signal.throwIfAborted();
        } catch (error) {
          void result.body.cancel().catch(() => {});
          throw error;
        }
        const download = this.openStream(result.body, result.length, signal);
        this.io.open({ head: result.head, body: download.stream });
        await download.done;
        return;
      }
      default:
        return refuseStore();
    }
  }
  async redeem(codec: Invocation, value: unknown) {
    const op = this.operation;
    await this.check(codec);
    if (op.method === "uri") {
      if (value !== `s3://${this.config.bucket}/${op.key}`) return refuseStore();
      return value;
    }
    const scope = codec.laneScope();
    const id = storageHandle(value);
    if (
      !this.terminal ||
      this.busy ||
      codec.resolveHandle(id, scope) !== this ||
      !codec.releaseHandle(id, scope)
    )
      return refuseStore();
    if (op.method !== "presignGet" && op.method !== "presignPut") return this.result;
    try {
      const signed = await this.transport.sign(op);
      await this.check(codec);
      return signed;
    } catch {
      throw new IsolatedRpcError("failed");
    }
  }
  async close() {
    this.finishedCodec();
    this.failed = true;
    this.lifetime.abort();
    this.transfer?.fail();
    if (this.labels && this.streaming)
      this.telemetry?.observer?.streamClosed(
        this.labels,
        this.operation.method === "put" ? "upload" : "storage",
      );
    this.streaming = false;
    try {
      await this.abortUpload();
    } finally {
      if (this.reservation) await releaseReservation(this.reservation, this.telemetry?.log);
    }
  }
}

export async function dispatchStorageStep(
  codec: Invocation,
  scope: CodecScope,
  args: unknown[],
  signal: AbortSignal,
) {
  if (args.length !== 2 || scope.mode !== "deployment" || scope.orgId !== undefined)
    return refuseStore();
  const id = storageHandle(args[0]);
  const binding = codec.resolveHandle(id, scope);
  if (!(binding instanceof StorageBinding)) return refuseStore();
  return binding.step(codec, scope, id, storageStep(args[1]), signal);
}

/** Public revision call boundary, including teardown after the codec exits. */
export async function storageInvocation<T>(
  storage: StorageBinding,
  signal: AbortSignal | undefined,
  generation: AbortSignal,
  invoke: () => Promise<T>,
): Promise<T> {
  const stop = linkSignals([signal]);
  const internal = linkSignals([generation, storage.cancellation]);
  const refuse = () =>
    stop.abort(signal?.aborted ? signal.reason : new IsolatedRpcError("refused"));
  if (internal.signal.aborted) refuse();
  else internal.signal.addEventListener("abort", refuse, { once: true });
  storage.followInvocation(stop.signal);
  const run = async () => {
    try {
      stop.signal.throwIfAborted();
      return await invoke();
    } catch (error) {
      // Only host-observed backend failures can request a retry.
      if (storage.retryable)
        throw new ExtensionPointUnavailableError(
          "storage.unavailable: temporary object storage failure",
        );
      throw error;
    } finally {
      await storage.close();
    }
  };
  try {
    // Keep observing teardown even when the caller has already left.
    return await untilAborted(run(), stop.signal);
  } finally {
    internal.signal.removeEventListener("abort", refuse);
    internal.dispose();
    stop.dispose();
  }
}

export function storageAdapter(
  hasUri: boolean,
  call: <T>(op: StorageOperation, signal?: AbortSignal, io?: Transfer) => Promise<T>,
): ObjectStore {
  return {
    head: (key) => call({ method: "head", key }),
    delete: (key) => call({ method: "delete", key }),
    list: (prefix, opts) =>
      call({
        method: "list",
        prefix,
        limit: Math.min(1000, opts?.limit ?? 1000),
        ...(opts?.cursor !== undefined && { cursor: opts.cursor }),
      }),
    deletePrefix: (prefix) => call({ method: "deletePrefix", prefix }),
    presignGet: (key, options) => call({ method: "presignGet", key, options }),
    presignPut: (key, options) => call({ method: "presignPut", key, options }),
    ...(hasUri && { uri: (key: string) => call<string>({ method: "uri", key }) }),
    get: (key, opts) =>
      new Promise<Download | null>((resolve, reject) => {
        const link = linkSignals([opts?.signal]);
        const completed = call<null | undefined>(
          { method: "get", key, ...(opts?.range && { range: opts.range }) },
          link.signal,
          {
            open: ({ head, body }) => {
              const reader = body.getReader();
              resolve({
                head,
                body: new ReadableStream<Uint8Array>(
                  {
                    async pull(c) {
                      const chunk = await reader.read();
                      if (chunk.done) {
                        await completed;
                        c.close();
                      } else c.enqueue(chunk.value);
                    },
                    async cancel() {
                      link.abort();
                      await reader.cancel();
                    },
                  },
                  { highWaterMark: 0 },
                ),
              });
            },
          },
        );
        void completed
          .then((result) => {
            if (result === null) resolve(null);
          }, reject)
          .finally(() => link.dispose());
      }),
    put: (key, body, opts) => {
      const size = opts.size ?? (body instanceof Uint8Array ? body.byteLength : undefined);
      return call(
        { method: "put", key, contentType: opts.contentType, ...(size !== undefined && { size }) },
        opts.signal,
        { body },
      );
    },
  };
}
