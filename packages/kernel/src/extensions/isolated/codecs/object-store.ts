import type { StorageOperation, StorageProgress, StorageStep } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { KeySpace, kernelPrefix, pluginPrefix } from "../../../storage/prefix.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { codecValue, type ExtensionCodec } from "./index.js";

const control = { maxTimeoutMs: 60_000 };
export const objectStoreCodec = {
  point: "object-store@1",
  methods: {
    head: control,
    delete: control,
    list: control,
    deletePrefix: control,
    get: { ...control, lease: true },
    put: { ...control, lease: true },
    presignGet: control,
    presignPut: control,
    uri: control,
  },
} as const satisfies ExtensionCodec;

export function refuseStore(): never {
  throw new IsolatedRpcError("refused");
}

function keyBase(root: string | undefined, name: string | undefined, org: string | undefined) {
  if (root === "deployment") return "deployment/";
  if (root === "kernel" && name) return kernelPrefix(name);
  if (root === "plugins" && name && org) return pluginPrefix(name, org);
  return undefined;
}

/** A transport can only receive a complete kernel key. Empty suffixes are for scoped prefixes. */
function validKey(full: string, prefix: boolean) {
  try {
    const [root, name, org] = full.split("/");
    const base = keyBase(root, name, org);
    if (!base || !full.startsWith(base) || Buffer.from(full).toString() !== full) return false;
    const space = new KeySpace(base);
    const suffix = full.slice(base.length);
    return (prefix ? space.listPrefix(suffix) : space.key(suffix)) === full;
  } catch {
    return false;
  }
}
const key = z
  .string()
  .max(1024)
  .refine((v) => validKey(v, false));
const prefix = z
  .string()
  .max(1024)
  .refine((v) => validKey(v, true));
const size = z.int().nonnegative();
const range = z
  .strictObject({ start: size, end: size.optional() })
  .refine((v) => v.end === undefined || v.end >= v.start);
const text = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => Buffer.from(v).toString() === v && !/[\r\n\0]/.test(v));
const ttlSeconds = z.int().min(1).max(604800);
const operation = z.discriminatedUnion("method", [
  z.strictObject({ method: z.enum(["head", "delete", "uri"]), key }),
  z.strictObject({ method: z.literal("get"), key, range: range.optional() }),
  z.strictObject({ method: z.literal("put"), key, size: size.optional(), contentType: text }),
  z.strictObject({
    method: z.literal("list"),
    prefix,
    limit: z.int().min(1).max(1000),
    cursor: z.string().min(1).max(8192).optional(),
  }),
  z.strictObject({ method: z.literal("deletePrefix"), prefix }),
  z.strictObject({
    method: z.literal("presignGet"),
    key,
    options: z.strictObject({
      ttlSeconds,
      downloadName: text.optional(),
      disposition: z.enum(["inline", "attachment"]).optional(),
      responseContentType: text.optional(),
    }),
  }),
  z.strictObject({
    method: z.literal("presignPut"),
    key,
    options: z.strictObject({ ttlSeconds, contentType: text, maxSize: size }),
  }),
]);
const handle = z.string().regex(/^[a-f0-9]{32}$/);
const step = z.enum([
  "get",
  "put",
  "head",
  "delete",
  "list",
  "listForDeletion",
  "deletePage",
  "beginMultipart",
  "uploadPart",
  "completeMultipart",
  "abortMultipart",
  "presignGet",
  "presignPut",
]);
const progress = z.discriminatedUnion("done", [
  z.strictObject({ done: z.literal(false), count: size }),
  z.strictObject({ done: z.literal(true), instruction: handle }),
]);

export const storageOperation = (value: unknown) =>
  codecValue(operation, value) as StorageOperation;
export const storageRequest = (value: unknown) =>
  codecValue(
    z
      .strictObject({
        operation,
        handle,
        bucket: z
          .string()
          .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
          .optional(),
      })
      .refine((r) => (r.operation.method === "uri") === (r.bucket !== undefined)),
    value,
  );

/** Only the public name needed to construct the canonical URI. No deployment snapshot. */
export function storageNamingConfig(value: unknown) {
  const { bucket } = storageRequest(value);
  return bucket === undefined ? {} : { bucket };
}
export const storageStep = (value: unknown): StorageStep => codecValue(step, value);
export const storageHandle = (value: unknown) => codecValue(handle, value);
export const storageProgress = (value: unknown) => codecValue(progress, value) as StorageProgress;
