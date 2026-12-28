/**
 * Vendor-private opaque data, media block types, and media validation helpers.
 */

/**
 * Vendor-private data: replayed only to the same vendor (e.g. Anthropic thinking block signatures,
 * OpenAI encrypted reasoning items).
 */
export interface ProviderOpaque {
  provider: string;
  model: string;
  data: unknown;
}

/** Types accepted by image blocks. */
export const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Types accepted by document blocks. */
export const DOCUMENT_MEDIA_TYPES = [
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];
export type DocumentMediaType = (typeof DOCUMENT_MEDIA_TYPES)[number];

/**
 * The source of media content: `base64` is the bytes themselves, `ref` names a kernel file by its
 * id (a library file the conversation refers to, or a file the kernel stored for a tool result).
 * The event log stores only `ref` (bytes never enter the log); when building a request the kernel
 * resolves `ref` into `base64`, so plugins only ever receive `base64`.
 */
export type MediaSource = { kind: "base64"; data: string } | { kind: "ref"; fileId: string };

/**
 * Upper bound on the decoded bytes of a single media block (the smaller value among mainstream
 * vendors).
 */
export const MEDIA_LIMITS = { imageBytes: 5_242_880, documentBytes: 33_554_432 } as const;

export type ContentBlock =
  /**
   * Opaque for text: vendor-private data that must be replayed with the text (e.g. the id of an
   * OpenAI message output item).
   */
  | { type: "text"; text: string; opaque?: ProviderOpaque }
  | { type: "thinking"; text: string; opaque?: ProviderOpaque }
  | { type: "tool_call"; id: string; name: string; input: unknown; opaque?: ProviderOpaque }
  | { type: "tool_result"; callId: string; content: string; isError: boolean }
  /**
   * An image (only in user messages). When the model has no `vision` the kernel sends an English
   * placeholder instead; a plugin need not check. An older plugin that does not know this block
   * skips it. `size` is display metadata (the UI chip, the reference line) and is never sent.
   */
  | { type: "image"; mediaType: ImageMediaType; source: MediaSource; name?: string; size?: number }
  /** A document (only in user messages), gated by `capabilities.documents`; same rules as image. */
  | {
      type: "document";
      mediaType: DocumentMediaType;
      source: MediaSource;
      name?: string;
      size?: number;
    }
  /**
   * An attachment whose content the model cannot read (an xlsx, say): the kernel replaces it with
   * text carrying an unsigned object reference before the request, so a provider **never** receives
   * this block. `mediaType` is any non-empty `type/subtype`; `size` is display metadata (the UI
   * chip, the reference line) and is never sent.
   */
  | { type: "file"; mediaType: string; source: MediaSource; name?: string; size?: number };

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Maximum length (characters) of a media block's `name`. */
export const MEDIA_NAME_MAX_CHARS = 255;

/**
 * Suggested upper bound (code points) for file names / titles in vendor requests, the default of
 * {@link clipMediaName}.
 */
export const PROVIDER_MEDIA_NAME_MAX = 200;

/**
 * Truncates an attachment name to at most `max` code points (for vendor mapping: some APIs limit
 * filename / title length, and adding a suffix makes it longer still).
 * Keeps the extension where possible (a `.ext` of at most 16 characters), with `…` marking the cut
 * part in the middle. A pure function.
 */
export function clipMediaName(name: string, max = PROVIDER_MEDIA_NAME_MAX): string {
  const cps = [...name];
  if (cps.length <= max) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? [...name.slice(dot)] : [];
  const keep = ext.length > 0 && ext.length <= 16 && ext.length < max - 1 ? ext : [];
  const head = cps.slice(0, max - 1 - keep.length);
  return `${head.join("")}…${keep.join("")}`;
}

/** Whether it contains control characters (C0, DEL and C1). */
export function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

/** Whether the attachment id is a UUID (any version, case-insensitive). */
export function isAttachmentId(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s);
}
/** Whether the file id (a media `ref`'s `fileId`) is a UUID (any version, case-insensitive). */
export function isFileId(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s);
}
/** Any non-empty `type/subtype` (a `file` block's `mediaType`). */
const MEDIA_TYPE_RE = /^[^/\s]+\/[^/\s]+$/;

interface MediaSpec {
  types: readonly string[];
  limit: number;
  anyType?: boolean;
}

const MEDIA: Record<string, MediaSpec> = {
  image: { types: IMAGE_MEDIA_TYPES, limit: MEDIA_LIMITS.imageBytes },
  document: { types: DOCUMENT_MEDIA_TYPES, limit: MEDIA_LIMITS.documentBytes },
  // A file the model cannot read: the kernel resolves it to text before the request, so no media
  // type list applies. The byte ceiling is the one attachments already have.
  file: { types: [], limit: MEDIA_LIMITS.documentBytes, anyType: true },
};

function validateMediaType(
  type: string,
  mediaType: unknown,
  spec: MediaSpec,
  errs: string[],
): void {
  if (spec.anyType) {
    if (
      typeof mediaType !== "string" ||
      !MEDIA_TYPE_RE.test(mediaType) ||
      hasControlChars(mediaType)
    ) {
      errs.push(`${type} mediaType must be a non-empty type/subtype string`);
    }
    return;
  }
  if (typeof mediaType !== "string" || !spec.types.includes(mediaType)) {
    errs.push(`${type} mediaType must be one of ${spec.types.join(", ")}`);
  }
}

function validateMediaMetadata(type: string, o: Record<string, unknown>, errs: string[]): void {
  if (o.name !== undefined) {
    if (typeof o.name !== "string") {
      errs.push(`${type} name must be a string`);
    } else if (o.name.length > MEDIA_NAME_MAX_CHARS) {
      errs.push(`${type} name must be at most ${MEDIA_NAME_MAX_CHARS} characters`);
    } else if (hasControlChars(o.name)) {
      errs.push(`${type} name must not contain control characters`);
    }
  }
  if (
    o.size !== undefined &&
    (typeof o.size !== "number" || !Number.isInteger(o.size) || o.size < 0)
  ) {
    errs.push(`${type} size must be a non-negative integer`);
  }
}

function base64PadLength(data: string): number {
  if (data.endsWith("==")) return 2;
  if (data.endsWith("=")) return 1;
  return 0;
}

function validateBase64Source(type: string, data: unknown, limit: number, errs: string[]): void {
  if (typeof data !== "string" || data === "" || data.length % 4 !== 0) {
    errs.push(`${type} source.data must be non-empty padded base64`);
    return;
  }
  // Compute the decoded size from the length first; when over the limit, skip the per-character
  // validation
  const pad = base64PadLength(data);
  const bytes = (data.length / 4) * 3 - pad;
  if (bytes > limit) {
    errs.push(`${type} is ${bytes} bytes, over the limit of ${limit} bytes`);
  } else if (!B64_RE.test(data)) {
    errs.push(`${type} source.data is not valid base64`);
  }
}

function validateMediaSource(type: string, src: unknown, limit: number, errs: string[]): void {
  if (typeof src !== "object" || src === null) {
    errs.push(`${type} source must be an object`);
    return;
  }
  const source = src as Record<string, unknown>;
  if (source.kind === "ref") {
    if (!isFileId(source.fileId)) {
      errs.push(`${type} source.fileId must be a UUID file id`);
    }
  } else if (source.kind === "base64") {
    validateBase64Source(type, source.data, limit, errs);
  } else {
    errs.push(`${type} source.kind must be "base64" or "ref"`);
  }
}

/**
 * Validates an image / document / file block, returning a list of errors (empty means valid): the
 * media type is in the block kind's list (`file` accepts any non-empty `type/subtype`); `base64` is
 * standard, padded, whitespace-free base64 that decodes to at most {@link MEDIA_LIMITS}; a `ref`'s
 * `fileId` is a UUID; `name`, when present, is a string of at most
 * {@link MEDIA_NAME_MAX_CHARS} characters with no control characters; `size`, when present, is a
 * non-negative integer (display metadata, never sent by a plugin).
 */
export function validateMediaBlock(b: unknown): string[] {
  if (typeof b !== "object" || b === null || Array.isArray(b)) return ["block must be an object"];
  const o = b as Record<string, unknown>;
  const spec =
    typeof o.type === "string" && Object.hasOwn(MEDIA, o.type) ? MEDIA[o.type] : undefined;
  if (!spec) return ['block type must be "image", "document" or "file"'];
  const type = o.type as string;
  const errs: string[] = [];
  validateMediaType(type, o.mediaType, spec, errs);
  validateMediaMetadata(type, o, errs);
  validateMediaSource(type, o.source, spec.limit, errs);
  return errs;
}
