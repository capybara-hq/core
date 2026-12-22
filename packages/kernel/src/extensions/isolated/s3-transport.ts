// AWS SDK v3 (Apache-2.0) owns SigV4 request signing, GET presigning and POST policy signing.
// The kernel constructs each command and guards the sole HTTP handler.
import { Readable } from "node:stream";
import type { ReadableStream as NodeStream } from "node:stream/web";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  ExtensionNet,
  ObjectHead,
  PresignedUpload,
  StorageOperation,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { configFields } from "../../config/fields.js";
import { platformField } from "../org-levels.js";
import { codecValue } from "./codecs/index.js";
import { refuseStore, storageOperation } from "./codecs/object-store.js";
import { s3RequestHandler } from "./s3-request-handler.js";

const endpoint = z.url({ protocol: /^https?$/ }).refine((value) => {
  const u = new URL(value);
  return !u.username && !u.password && !u.search && !u.hash && u.pathname === "/";
});
const schema = z.strictObject({
  bucket: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .refine((v) => !v.includes("..")),
  region: z.string().regex(/^[a-z0-9-]{1,64}$/),
  endpoint: endpoint.optional(),
  publicEndpoint: endpoint.optional(),
  forcePathStyle: z.boolean(),
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
});
type Config = z.infer<typeof schema>;
type Signing = Extract<StorageOperation, { method: "presignPut" | "presignGet" }>;

export function reviewedStorageConfig(
  deployment: z.core.$ZodType | undefined,
  value: unknown,
): Config {
  if (!deployment) return refuseStore();
  const platform = platformField(deployment as z.ZodType);
  const fields = new Map(configFields(deployment).map((f) => [f.path, f]));
  for (const name of Object.keys(schema.shape)) {
    const field = fields.get(name);
    const secret = name === "accessKeyId" || name === "secretAccessKey";
    if (!field || !platform(name) || Boolean(field.meta?.secret) !== secret) return refuseStore();
  }
  return codecValue(schema, value);
}

function disposition(mode = "attachment", name?: string) {
  if (name === undefined) return mode;
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Fixed destinations. An explicit endpoint also prevents ambient SDK endpoint overrides. */
export function storageDestination(config: Config, browser: boolean) {
  const suffix = config.region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  const base = new URL(
    (browser ? config.publicEndpoint : undefined) ??
      config.endpoint ??
      `https://s3.${config.region}.${suffix}`,
  );
  const check = (url: URL) => {
    const pathStyle =
      url.origin === base.origin &&
      (url.pathname === `/${config.bucket}` || url.pathname.startsWith(`/${config.bucket}/`));
    const virtual =
      !config.forcePathStyle &&
      url.protocol === base.protocol &&
      url.host === `${config.bucket}.${base.host}`;
    if (url.username || url.password || url.hash || (!pathStyle && !virtual)) refuseStore();
  };
  return { base, check };
}

/** Constructed for a single admitted operation. The child has no access to the clients. */
export class S3Transport {
  private readonly backend: S3Client;
  private readonly signer: S3Client;
  private readonly checkBrowser: (url: URL) => void;
  private readonly bucket: string;
  constructor(
    config: Config,
    readonly net: Pick<ExtensionNet, "fetch">,
  ) {
    this.bucket = config.bucket;
    const make = (browser: boolean) => {
      const { base, check } = storageDestination(config, browser);
      return new S3Client({
        region: config.region,
        endpoint: base.origin,
        forcePathStyle: config.forcePathStyle,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        requestHandler: s3RequestHandler(net, browser ? refuseStore : check),
        useFipsEndpoint: false,
        useDualstackEndpoint: false,
        useArnRegion: false,
        defaultsMode: "standard",
        retryMode: "standard",
        useAccelerateEndpoint: false,
        disableMultiregionAccessPoints: true,
        maxAttempts: 1,
        followRegionRedirects: false,
        expectContinueHeader: false,
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });
    };
    this.backend = make(false);
    this.signer = make(true);
    this.checkBrowser = storageDestination(config, true).check;
  }
  close() {
    this.backend.destroy();
    this.signer.destroy();
  }

  async sign(op: Signing): Promise<string | PresignedUpload> {
    const Bucket = this.bucket;
    const Key = op.key;
    if (op.method === "presignGet") {
      const opts = op.options;
      const url = await getSignedUrl(
        this.signer,
        new GetObjectCommand({
          Bucket,
          Key,
          ResponseContentDisposition: disposition(opts.disposition, opts.downloadName),
          ...(opts.responseContentType !== undefined && {
            ResponseContentType: opts.responseContentType,
          }),
        }),
        { expiresIn: opts.ttlSeconds },
      );
      const parsed = new URL(url);
      this.checkBrowser(parsed);
      if (
        parsed.searchParams.get("X-Amz-Expires") !== String(opts.ttlSeconds) ||
        !parsed.searchParams.has("X-Amz-Signature") ||
        !decodeURIComponent(parsed.pathname).endsWith(`/${Key}`)
      )
        return refuseStore();
      return url;
    }
    const { maxSize, contentType, ttlSeconds } = op.options;
    const started = Date.now();
    const { url, fields } = await createPresignedPost(this.signer, {
      Bucket,
      Key,
      Expires: ttlSeconds,
      Fields: { "Content-Type": contentType },
      Conditions: [
        { key: Key },
        ["content-length-range", 0, maxSize],
        ["eq", "$Content-Type", contentType],
      ],
    });
    this.checkBrowser(new URL(url));
    if (
      fields.bucket !== Bucket ||
      fields.key !== Key ||
      fields["Content-Type"] !== contentType ||
      !fields.Policy ||
      !fields["X-Amz-Signature"]
    )
      return refuseStore();
    // Validate the actual signed conditions, including equality rather than a key prefix.
    const policy = codecValue(
      z.strictObject({
        expiration: z.string(),
        conditions: z.array(z.unknown()).max(32),
      }),
      JSON.parse(Buffer.from(fields.Policy, "base64").toString("utf8")),
    );
    const expires = Date.parse(policy.expiration);
    const exact = new Set(policy.conditions.map((c) => JSON.stringify(c)));
    if (
      !Number.isFinite(expires) ||
      expires < started + ttlSeconds * 1000 - 1000 ||
      expires > Date.now() + ttlSeconds * 1000 ||
      !exact.has(JSON.stringify({ key: Key })) ||
      !exact.has(JSON.stringify({ bucket: Bucket })) ||
      !exact.has(JSON.stringify(["content-length-range", 0, maxSize])) ||
      !exact.has(JSON.stringify(["eq", "$Content-Type", contentType]))
    )
      return refuseStore();
    return { method: "POST", url, headers: {}, fields };
  }

  async get(op: Extract<StorageOperation, { method: "get" }>, signal: AbortSignal) {
    const { key, range } = op;
    const response = await this.backend
      .send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(range && { Range: `bytes=${range.start}-${range.end ?? ""}` }),
        }),
        { abortSignal: signal },
      )
      .catch((error) => {
        if (
          error instanceof S3ServiceException &&
          error.name === "NoSuchKey" &&
          error.$metadata.httpStatusCode === 404
        )
          return null;
        throw error;
      });
    if (!response) return null;
    const body = response.Body;
    if (!body) return refuseStore();
    try {
      let size = response.ContentLength;
      if (size === undefined || !Number.isSafeInteger(size) || size < 0) return refuseStore();
      const length = size;
      if (range) {
        const match = response.ContentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        if (!match || response.$metadata.httpStatusCode !== 206) return refuseStore();
        size = Number(match[3]);
        const last = Math.min(range.end ?? size - 1, size - 1);
        if (
          !Number.isSafeInteger(size) ||
          size <= range.start ||
          Number(match[1]) !== range.start ||
          Number(match[2]) !== last ||
          length !== last - range.start + 1
        )
          return refuseStore();
      } else if (response.ContentRange || response.$metadata.httpStatusCode !== 200)
        return refuseStore();
      const head = {
        key,
        size,
        contentType: response.ContentType ?? "",
        ...(response.ETag && { etag: response.ETag.replaceAll('"', "") }),
        ...(response.LastModified && { lastModified: response.LastModified.toISOString() }),
      };
      return { head, length, body: body.transformToWebStream() as ReadableStream<Uint8Array> };
    } catch (error) {
      if (body instanceof Readable) body.destroy();
      throw error;
    }
  }

  async put(
    key: string,
    contentType: string,
    size: number,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ) {
    // The source can fail before SDK middleware attaches the HTTP consumer. The
    // transfer completion promise independently propagates every source failure.
    const input =
      size === 0
        ? new Uint8Array()
        : Readable.fromWeb(body as unknown as NodeStream<Uint8Array>).on("error", () => {});
    const response = await this.backend.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
        ContentLength: size,
        Body: input,
      }),
      { abortSignal: signal },
    );
    return {
      key,
      size,
      contentType,
      ...(response.ETag && { etag: response.ETag.replaceAll('"', "") }),
    };
  }

  async begin(key: string, contentType: string, signal: AbortSignal) {
    const response = await this.backend.send(
      new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }),
      { abortSignal: signal },
    );
    return response.UploadId || refuseStore();
  }
  async upload(key: string, id: string, part: number, data: Uint8Array, signal: AbortSignal) {
    const response = await this.backend.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: id,
        PartNumber: part,
        Body: data,
        ContentLength: data.length,
      }),
      { abortSignal: signal },
    );
    return response.ETag || refuseStore();
  }
  async complete(
    key: string,
    id: string,
    parts: { ETag: string; PartNumber: number }[],
    signal: AbortSignal,
  ) {
    const response = await this.backend.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: id,
        MultipartUpload: { Parts: parts },
      }),
      { abortSignal: signal },
    );
    return response.ETag?.replaceAll('"', "");
  }
  async abort(key: string, id: string, signal = AbortSignal.timeout(5000)) {
    // A cancelled upload has lost its request signal. Only cleanup can use this bounded call.
    await this.backend.send(
      new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: id }),
      { abortSignal: signal },
    );
  }

  async head(key: string, signal: AbortSignal): Promise<ObjectHead | null> {
    try {
      const r = await this.backend.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: signal,
      });
      const size = r.ContentLength;
      if (size === undefined || !Number.isSafeInteger(size) || size < 0) return refuseStore();
      return {
        key,
        size,
        contentType: r.ContentType ?? "",
        ...(r.ETag && { etag: r.ETag.replaceAll('"', "") }),
        ...(r.LastModified && { lastModified: r.LastModified.toISOString() }),
      };
    } catch (error) {
      // HEAD 404 can also mean the bucket is gone. Verify absence with an exact-prefix list.
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
        const page = await this.list(key, 1, undefined, signal);
        if (page.items[0]?.key !== key) return null;
      }
      throw error;
    }
  }
  async delete(key: string, signal: AbortSignal) {
    await this.backend.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
      abortSignal: signal,
    });
  }
  async list(prefix: string, limit: number, cursor: string | undefined, signal: AbortSignal) {
    const page = await this.backend.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        MaxKeys: limit,
        ...(cursor !== undefined && { ContinuationToken: cursor }),
      }),
      { abortSignal: signal },
    );
    const next = page.NextContinuationToken;
    if (
      page.IsTruncated === undefined ||
      (page.KeyCount !== undefined && page.KeyCount !== (page.Contents?.length ?? 0)) ||
      (!page.IsTruncated && !!next) ||
      (page.IsTruncated && (!next || next === cursor || next.length > 8192)) ||
      (page.Contents?.length ?? 0) > limit ||
      (page.IsTruncated && !page.Contents?.length)
    )
      return refuseStore();
    const items = (page.Contents ?? []).map((o) => {
      const key = o.Key,
        size = o.Size;
      if (!key?.startsWith(prefix) || size === undefined || !Number.isSafeInteger(size) || size < 0)
        return refuseStore();
      storageOperation({ method: "head", key });
      return {
        key,
        size,
        contentType: "",
        ...(o.ETag && { etag: o.ETag.replaceAll('"', "") }),
        ...(o.LastModified && { lastModified: o.LastModified.toISOString() }),
      };
    });
    return page.IsTruncated && next ? { items, cursor: next } : { items };
  }
  async deletePage(keys: string[], signal: AbortSignal) {
    const result = await this.backend.send(
      new DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
      }),
      { abortSignal: signal },
    );
    if (result.Errors?.length) refuseStore();
  }
}

/** One pair per isolated generation. Retiring it invalidates every in-flight operation. */
export class StorageClients {
  private active?:
    | { config: Config; source: unknown; transport: S3Transport; stop: AbortController }
    | undefined;
  constructor(
    private readonly net: Pick<ExtensionNet, "fetch">,
    private readonly lifetime: AbortSignal,
  ) {
    lifetime.addEventListener("abort", () => this.clear(), { once: true });
  }
  acquire(config: Config, source: unknown) {
    this.lifetime.throwIfAborted();
    const old = this.active;
    if (
      old &&
      old.source === source &&
      Object.keys(schema.shape).every(
        (k) => old.config[k as keyof Config] === config[k as keyof Config],
      )
    )
      return old;
    this.clear();
    this.active = {
      config: { ...config },
      source,
      transport: new S3Transport(config, this.net),
      stop: new AbortController(),
    };
    return this.active;
  }
  private clear() {
    const previous = this.active;
    this.active = undefined;
    previous?.stop.abort();
    previous?.transport.close();
  }
}

export function storageFailure(error: unknown) {
  const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
  const code = error instanceof S3ServiceException ? error.name : "";
  const known = [
    "AccessDenied",
    "InvalidAccessKeyId",
    "SignatureDoesNotMatch",
    "RequestTimeTooSkewed",
    "NoSuchBucket",
    "NoSuchKey",
    "NoSuchUpload",
    "InvalidRange",
    "SlowDown",
    "ServiceUnavailable",
    "InternalError",
    "InvalidPart",
    "InvalidPartOrder",
    "EntityTooSmall",
    "RequestTimeout",
    "NotFound",
  ];
  return {
    httpStatus: status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0,
    s3Code: known.includes(code) ? code : "Unknown",
  };
}
