import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import { refFileId } from "../../../conversations/events.js";
import type { LogMedia } from "./types.js";

/**
 * Maximum UTF-16 code units for inlining (or sending as a text document) a `text/*` attachment:
 * longer files receive a reference line only, never truncated (§5.2: either send whole or provide
 * a reference fetched into the device on demand).
 */
export const TEXT_INLINE_MAX_CHARS = 8_000;

/**
 * Maximum bytes fetched for a `text/*` attachment: in UTF-8 each UTF-16 code unit takes at most
 * 3 bytes, so this bound always suffices to decide {@link TEXT_INLINE_MAX_CHARS}. Longer text files
 * are not fetched at all (they render as a reference line); see `planMedia`.
 */
export const TEXT_FETCH_MAX_BYTES = TEXT_INLINE_MAX_CHARS * 3;

/** Maximum number of images per request (common provider limit): keeps newest, replaces older with placeholders. */
export const MAX_IMAGES_PER_REQUEST = 20;

/** Maximum PDF page count (common provider limit): PDFs exceeding this (counted at finalize) become placeholders. */
export const MAX_PDF_PAGES = 100;

/** Estimated token cost of one image (fixed, independent of dimensions). */
export const IMAGE_TOKENS = 1600;

/** Estimated token cost per PDF page. */
export const PDF_PAGE_TOKENS = 1000;

/** Estimated bytes per PDF page when the page count is unavailable. */
export const PDF_BYTES_PER_PAGE_ESTIMATE = 100 * 1024;

/** Estimated tokens for a PDF: uses page count when known, else `ceil(size / 100 KB)` capped at {@link MAX_PDF_PAGES}. */
export function pdfTokens(size: number, pages: number | null): number {
  const n =
    pages !== null && pages > 0
      ? pages
      : Math.min(MAX_PDF_PAGES, Math.max(1, Math.ceil(size / PDF_BYTES_PER_PAGE_ESTIMATE)));
  return n * PDF_PAGE_TOKENS;
}

export const isText = (mediaType: string): boolean => mediaType.startsWith("text/");

/**
 * How this model handles a media block: send raw bytes (`bytes`), inline as text (`inline`),
 * replace with a placeholder (`placeholder`), or render a reference line (`reference`, always used
 * for `file` blocks whose content the model cannot read directly).
 */
export function mediaMode(
  b: LogMedia,
  model: ModelInfo,
): "bytes" | "inline" | "placeholder" | "reference" {
  if (b.type === "file") return "reference";
  if (b.type === "image") return model.capabilities.vision ? "bytes" : "placeholder";
  if (model.capabilities.documents === true) return "bytes";
  return isText(b.mediaType) ? "inline" : "placeholder";
}

/** Escapes an attachment name as a JSON string literal so quotes or brackets cannot break placeholder framing. */
export const quoted = (name: string): string => JSON.stringify(name);

/** Placeholder for an unavailable attachment (model-facing, English). */
export const mediaUnavailableText = (name: string): string =>
  `[Attachment ${quoted(name)} is no longer available.]`;

/** Placeholder for an attachment omitted to stay within the request size budget (model-facing, English). */
export const mediaOmittedText = (name: string): string =>
  `[Attachment ${quoted(name)} omitted to fit the request size limit.]`;

/** An attachment omitted because one request has too many images (model-facing, English). */
export const mediaTooManyImagesText = (name: string): string =>
  `[Attachment ${quoted(name)} omitted (too many images in one request).]`;

/** A PDF over the page limit (model-facing, English). */
export const mediaTooManyPagesText = (name: string): string =>
  `[Attachment ${quoted(name)} has too many pages for this model.]`;

/** An attachment the provider rejected, never sent again (model-facing, English). */
export const mediaRejectedText = (name: string): string =>
  `[Attachment ${quoted(name)} was rejected by the model provider.]`;

/**
 * The label before an image of a tool result (model-facing; vision-read design §1.4, tool result
 * images design §3): the tool's key, e.g. `Image from Read (file_id <id>):`.
 */
export const readImageLabelText = (toolKey: string, id: string): string =>
  `Image from ${toolKey} (file_id ${id}):`;

/**
 * An image of a tool result for a model without vision (static, so history stays append-only):
 * it says the image was not shown. After `Read`, whose result already carries any vision model's
 * answer, nothing more; after another tool, how the image can still be read.
 */
export const readImageNoVisionText = (toolKey: string, id: string): string =>
  toolKey === "Read"
    ? "[Not shown to you: this model cannot view images.]"
    : `[Not shown to you: this model cannot view images. If Read is available to you, Read with file_id ${id} sends it to the organization's vision model, if one is set.]`;

/** An image of a tool result the Read-image window left out of this request. */
export const readImageNotIncludedText = (toolKey: string, id: string): string =>
  `[Image from ${toolKey} (file_id ${id}) not included in this request.]`;

/**
 * The usual file extension per content type: the label of a `file` block logged without a name (every
 * accepted type, so the reference line always names something a person could recognise).
 */
const FILE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};

/** The name a reference line shows: the block's own, else one from its media type (`file.xlsx`). */
export function referenceName(b: LogMedia): string {
  if (b.name !== undefined) return b.name;
  const extension = FILE_EXTENSIONS[b.mediaType];
  return extension === undefined ? "file" : `file.${extension}`;
}

/**
 * A reference line (model-facing English, one text block, §5.2): the file's name and media type, its
 * size, the unsigned object URI, and how to get the bytes — `FetchAttachment` copies the file into the
 * device. A text attachment above the inline threshold says why it was not inlined, so the model does
 * not wonder whether it was truncated. Never a presigned URL: `uri` is unsigned and stable.
 */
export const attachmentReferenceText = (input: {
  name: string;
  mediaType: string;
  size: number;
  uri: string;
  /** The content is text the model could read: it was not inlined because it is too long. */
  text?: boolean;
  /** Set only for a text attachment whose log block carries the Read hint marker. */
  readFileId?: string;
}): string => {
  const why = input.text
    ? `${input.size} bytes of text; not sent inline. The file is available in the device on request.`
    : `${input.size} bytes — this model cannot read its content.`;
  const readHint =
    input.readFileId === undefined
      ? ""
      : ` If Read is available, use Read with file_id ${quoted(input.readFileId)} to read the text without a device.`;
  return `[Attached file ${quoted(input.name)} (${input.mediaType}), ${why} Unsigned object reference: ${input.uri}. Use FetchAttachment with the file name or this reference to copy it into the device.${readHint}]`;
};

/** Model-facing placeholder when the target model does not support the media type. */
export function mediaUnsupportedPlaceholder(b: LogMedia, name: string): string {
  if (b.type === "image") {
    return `[Attached image ${quoted(name)} — this model cannot view images. If Read is available to you, Read with file_id ${refFileId(b.source)} sends it to the organization's vision model, if one is set.]`;
  }
  return `[Attached document ${quoted(name)} — this model cannot read ${
    b.mediaType === "application/pdf" ? "PDF documents" : "documents"
  }.]`;
}

function utf8SequenceLength(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  if (lead >= 0xc0) return 2;
  return 1;
}

/** Drops an incomplete trailing UTF-8 sequence (range reads may split inside a multibyte character). */
function trimPartialUtf8(data: Uint8Array): Uint8Array {
  let i = data.byteLength;
  // Walk backward to the last leading byte (at most 3 continuation bytes).
  let k = i - 1;
  while (k >= 0 && k >= i - 4 && ((data[k] as number) & 0xc0) === 0x80) k--;
  if (k < 0) return data;
  const need = utf8SequenceLength(data[k] as number);
  if (i - k < need) i = k;
  return data.subarray(0, i);
}

/**
 * Decodes a `text/*` attachment capped at {@link TEXT_INLINE_MAX_CHARS} UTF-16 code units without
 * splitting surrogate pairs. `data` may be a prefix (range read); `totalBytes` is the declared file
 * size. Returns a truncation note when the content exceeds the cap or `data` is shorter than declared.
 */
export function capText(
  data: Uint8Array,
  totalBytes: number,
): { text: string; note: string | null } {
  const partial = data.byteLength < totalBytes;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(
    partial ? trimPartialUtf8(data) : data,
  );
  let text = decoded;
  if (text.length > TEXT_INLINE_MAX_CHARS) {
    let end = TEXT_INLINE_MAX_CHARS;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    text = text.slice(0, end);
  }
  const truncated = partial || text.length < decoded.length;
  return {
    text,
    note: truncated
      ? `[Truncated: showing the first ${text.length} characters of a ${totalBytes}-byte file.]`
      : null,
  };
}
