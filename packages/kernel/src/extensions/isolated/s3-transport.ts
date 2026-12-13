// AWS SDK v3 (Apache-2.0) owns SigV4 request signing, GET presigning and POST policy signing.
// The kernel constructs each command and guards the sole HTTP handler.
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
  S3ServiceException,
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
function destination(config: Config, browser: boolean) {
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
  constructor(config: Config, net: Pick<ExtensionNet, "fetch">) {
    this.bucket = config.bucket;
    const make = (browser: boolean) => {
      const { base, check } = destination(config, browser);
      return new S3Client({
        region: config.region,
        endpoint: base.origin,
        forcePathStyle: config.forcePathStyle,
        credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
        requestHandler: s3RequestHandler(net, browser ? refuseStore : check),
        maxAttempts: 1,
        followRegionRedirects: false,
        expectContinueHeader: false,
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });
    };
    this.backend = make(false);
    this.signer = make(true);
    this.checkBrowser = destination(config, true).check;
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
