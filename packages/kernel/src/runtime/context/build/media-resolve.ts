import {
  type ContentBlock,
  IMAGE_MEDIA_TYPES,
  type ImageMediaType,
  MEDIA_LIMITS,
  type ModelInfo,
} from "@capybara-hq/plugin-sdk";
import { refFileId } from "../../../conversations/events.js";
import {
  attachmentReferenceText,
  capText,
  IMAGE_TOKENS,
  isText,
  mediaMode,
  mediaOmittedText,
  mediaRejectedText,
  mediaTooManyImagesText,
  mediaTooManyPagesText,
  mediaUnavailableText,
  mediaUnsupportedPlaceholder,
  pdfTokens,
  quoted,
  referenceName,
  TEXT_FETCH_MAX_BYTES,
} from "./media-text.js";
import type { LogBlock, LogMedia, MediaContext, MediaInfo, MediaOutcome } from "./types.js";

interface ResolvedSingleBlock {
  block: ContentBlock;
  outcome: MediaOutcome;
  tokens: number;
}

function formatReferenceLine(b: LogMedia, id: string, row: MediaInfo, asText = false): string {
  return attachmentReferenceText({
    name: referenceName(b),
    mediaType: b.mediaType,
    size: row.size,
    uri: row.uri,
    text: asText,
    ...("readByFileId" in b &&
      b.readByFileId === true &&
      isText(b.mediaType) && {
        readFileId: id,
      }),
  });
}

function textResult(text: string, outcome: MediaOutcome): ResolvedSingleBlock {
  return { block: { type: "text", text }, outcome, tokens: 0 };
}

function estimateBinaryMediaTokens(b: LogMedia, row: MediaInfo, byteLength: number): number {
  if (b.type === "image") return IMAGE_TOKENS;
  if (b.mediaType === "application/pdf") return pdfTokens(row.size, row.pages);
  return Math.ceil(byteLength / 3);
}

function buildBinaryContentBlock(
  b: Exclude<LogMedia, { type: "file" }>,
  gotMediaType: string,
  source: { kind: "base64"; data: string },
  name: string,
): ContentBlock {
  if (b.type === "image") {
    // Use the fetched copy's media type because an image may arrive re-encoded for the model.
    const mediaType = (IMAGE_MEDIA_TYPES as readonly string[]).includes(gotMediaType)
      ? (gotMediaType as ImageMediaType)
      : b.mediaType;
    return {
      type: "image",
      mediaType,
      source,
      ...(b.name !== undefined && { name }),
    };
  }
  return {
    type: "document",
    mediaType: b.mediaType,
    source,
    ...(b.name !== undefined && { name }),
  };
}

function resolvePlannedSkip(
  b: Exclude<LogMedia, { type: "file" }>,
  id: string,
  name: string,
  row: MediaInfo,
  ctx: MediaContext,
): ResolvedSingleBlock | null {
  // `text/*` over the fetch cap is never fetched: its size alone says it is the reference (§5.2).
  if (isText(b.mediaType) && row.size > TEXT_FETCH_MAX_BYTES) {
    return textResult(formatReferenceLine(b, id, row, true), "reference");
  }
  if (ctx.plan.tooManyPages.has(id)) {
    return textResult(mediaTooManyPagesText(name), "too_many_pages");
  }
  if (ctx.plan.tooManyImages.has(id)) {
    return textResult(mediaTooManyImagesText(name), "too_many_images");
  }
  if (ctx.plan.dropped.has(id)) {
    return textResult(mediaOmittedText(name), "omitted");
  }
  return null;
}

function resolveMediaBlock(b: LogMedia, model: ModelInfo, ctx: MediaContext): ResolvedSingleBlock {
  const name = b.name ?? "attachment";
  const id = refFileId(b.source);
  if (b.type === "file") {
    // File blocks stay in object storage; the model gets the reference line (never a `ref`).
    const row = ctx.info?.get(id);
    return row
      ? textResult(formatReferenceLine(b, id, row), "reference")
      : textResult(mediaUnavailableText(name), "unavailable");
  }
  const mode = mediaMode(b, model);
  if (mode === "placeholder") {
    return textResult(mediaUnsupportedPlaceholder(b, name), "placeholder_unsupported");
  }
  if (ctx.plan.excluded.has(id)) {
    return textResult(mediaRejectedText(name), "excluded");
  }
  const row = ctx.info?.get(id);
  if (!row) {
    return textResult(mediaUnavailableText(name), "unavailable");
  }
  const planned = resolvePlannedSkip(b, id, name, row, ctx);
  if (planned !== null) return planned;
  const got = ctx.bytes?.get(id) ?? null;
  if (!got) {
    return textResult(mediaUnavailableText(name), "unavailable");
  }
  const data = got.data;
  if (isText(b.mediaType)) {
    const capped = capText(data, row.size);
    // Over the inline threshold (or declared size lied): use reference, never a truncated body (§5.2).
    if (capped.note !== null) {
      return textResult(formatReferenceLine(b, id, row, true), "reference");
    }
    if (mode === "inline") {
      return textResult(
        `[Attached file ${quoted(name)} (${b.mediaType})]\n${capped.text}`,
        "inline",
      );
    }
  }
  const limit = b.type === "image" ? MEDIA_LIMITS.imageBytes : MEDIA_LIMITS.documentBytes;
  if (data.byteLength > limit) {
    return textResult(
      `[Attachment ${quoted(name)} is too large to send to this model.]`,
      "too_large",
    );
  }
  const source = {
    kind: "base64" as const,
    data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
  };
  return {
    block: buildBinaryContentBlock(b, got.mediaType, source, name),
    outcome: "bytes",
    tokens: estimateBinaryMediaTokens(b, row, data.byteLength),
  };
}

/**
 * Replaces logged media references with model-ready content blocks without mutating the log
 * (depends only on the log, model capabilities, row metadata, and bytes):
 * - `file` blocks (and `text/*` exceeding `TEXT_INLINE_MAX_CHARS`): one reference line
 *   (`attachmentReferenceText`), never bytes (§5.2: whole text or a device reference);
 * - unsupported by the model (`vision` for images, `documents` for documents): English placeholder,
 *   never bytes;
 * - excluded by `media_excluded` -> provider-rejected placeholder; missing row -> unavailable;
 *   PDF over page cap -> too many pages; image cap or budget -> omitted; missing bytes ->
 *   unavailable; bytes over `MEDIA_LIMITS` -> too large;
 * - `text/*` within limits: inlined as text when documents are unsupported, or base64 document when
 *   supported;
 * - all others -> `base64` content block.
 * Plugins never receive a `ref`. Returns resolved blocks, estimated media tokens (images use
 * `IMAGE_TOKENS`, PDFs use `pdfTokens`, text documents use `ceil(bytes / 3)`), and per-block
 * outcomes.
 */
export function resolveMedia(
  content: readonly LogBlock[],
  model: ModelInfo,
  ctx: MediaContext,
): {
  blocks: ContentBlock[];
  tokens: number;
  outcomes: { attachmentId: string; outcome: MediaOutcome }[];
} {
  const out: ContentBlock[] = [];
  const outcomes: { attachmentId: string; outcome: MediaOutcome }[] = [];
  let tokens = 0;
  for (const b of content) {
    if (b.type !== "image" && b.type !== "document" && b.type !== "file") {
      out.push(b as ContentBlock);
      continue;
    }
    const resolved = resolveMediaBlock(b, model, ctx);
    out.push(resolved.block);
    tokens += resolved.tokens;
    outcomes.push({ attachmentId: refFileId(b.source), outcome: resolved.outcome });
  }
  return { blocks: out, tokens, outcomes };
}
