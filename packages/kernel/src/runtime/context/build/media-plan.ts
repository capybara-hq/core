import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import { type ConversationEvent, refFileId } from "../../../conversations/events.js";
import {
  isText,
  MAX_IMAGES_PER_REQUEST,
  MAX_PDF_PAGES,
  mediaMode,
  TEXT_FETCH_MAX_BYTES,
} from "./media-text.js";
import { latestSummary, summaryOpeners } from "./summary.js";
import {
  type LogMedia,
  type MediaInfo,
  type MediaPlan,
  type ReadMedia,
  resultKey,
  type ToolResultEvent,
} from "./types.js";

/**
 * The tool results a request renders (`events` sorted by seq): after the summary boundary, the
 * first result of each call, and only when an assistant message after the boundary (with content)
 * carries the call. Keyed by {@link resultKey}.
 */
export function renderedResults(
  events: readonly ConversationEvent[],
  after: number,
): Map<string, ToolResultEvent> {
  const first = new Map<string, ToolResultEvent>();
  const called = new Set<string>();
  for (const e of events) {
    if (e.seq <= after) continue;
    if (e.type === "tool_result") {
      const k = resultKey(e.runId, e.payload.callId);
      if (!first.has(k)) first.set(k, e);
    } else if (e.type === "assistant_message" && e.payload.content.length > 0) {
      for (const b of e.payload.content) {
        if (b.type === "tool_call") called.add(resultKey(e.runId, b.id));
      }
    }
  }
  for (const k of [...first.keys()]) if (!called.has(k)) first.delete(k);
  return first;
}

/**
 * The images from Read a request renders, in log order (`events` sorted by seq): by their result's
 * seq. Rendering places them in call order (after the step's results), so parallel calls that
 * finish out of order are "newer" for the window and the image cap in the order they finished,
 * not the order they show; both orders come from the log, so this stays deterministic.
 */
function readImages(events: readonly ConversationEvent[], after: number): ReadMedia[] {
  return [...renderedResults(events, after).values()]
    .sort((a, b) => a.seq - b.seq)
    .flatMap((e) => e.payload.media ?? []);
}

/**
 * The Read-image window with chunked eviction (vision-read design §1.4): walks the images from Read
 * in log order with a kept set; whenever the set grows past `window`, it is cut to its newest
 * `floor(window / 2)`. So the kept set changes only at those overflow points and the request's
 * prefix stays the same between them. Decided from the log alone (the ids in log order and the
 * recorded window). Returns the kept ids; `window` undefined keeps every id.
 */
export function readImageWindow(ids: readonly string[], window: number | undefined): Set<string> {
  if (window === undefined) return new Set(ids);
  let kept: string[] = [];
  for (const id of ids) {
    kept.push(id);
    if (kept.length > window) kept = kept.slice(kept.length - Math.floor(window / 2));
  }
  return new Set(kept);
}

/** An image from Read as a log media block (a `ref` to its `read` attachment). */
export function readBlock(m: ReadMedia): LogMedia {
  return {
    type: "image",
    mediaType: m.mediaType,
    source: { kind: "ref", fileId: m.attachmentId },
    name: m.name,
  } as LogMedia;
}

function collectEventMediaBlocks(
  event: ConversationEvent,
  model: ModelInfo,
  rendered: ReadonlySet<ConversationEvent>,
  kept: ReadonlySet<string>,
  out: LogMedia[],
): void {
  if (event.type === "tool_result") {
    const media = event.payload.media ?? [];
    if (media.length === 0 || !rendered.has(event) || !model.capabilities.vision) return;
    for (const m of media) {
      if (kept.has(m.attachmentId)) out.push(readBlock(m));
    }
    return;
  }
  if (event.type !== "user_message" && event.type !== "assistant_message") return;
  for (const b of event.payload.content) {
    if (b.type !== "image" && b.type !== "document" && b.type !== "file") continue;
    if (mediaMode(b, model) !== "placeholder") out.push(b);
  }
}

/**
 * The media blocks after the latest summary, in the messages the request renders, whose attachment
 * rows (size, pages, unsigned reference) this model needs, by seq and block order; the user messages
 * re-sent with the summary (its `openingSeqs`, {@link summaryOpeners}) count too. A `file` block
 * only needs its row, never its bytes (see {@link planMedia}). Images from Read (`tool_result.media`
 * of the rendered results) join at their result's position when the model has vision and the
 * Read-image window keeps them ({@link readImageWindow}; no window given keeps all).
 */
function mediaBlocks(
  events: readonly ConversationEvent[],
  model: ModelInfo,
  readWindow?: number,
): LogMedia[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const summary = latestSummary(sorted);
  const after = summary?.payload.coversUpToSeq ?? Number.NEGATIVE_INFINITY;
  const openers = new Set<ConversationEvent>(summaryOpeners(sorted, summary));
  const rendered = new Set<ConversationEvent>(renderedResults(sorted, after).values());
  const kept = readImageWindow(
    readImages(sorted, after).map((m) => m.attachmentId),
    readWindow,
  );
  const out: LogMedia[] = [];
  for (const e of sorted) {
    if (e.seq <= after && !openers.has(e)) continue;
    collectEventMediaBlocks(e, model, rendered, kept, out);
  }
  return out;
}

/**
 * Attachment ids excluded by `media_excluded` events across the entire log (ignoring summary
 * boundaries): subsequent requests always render them with the provider-rejected placeholder.
 */
export function excludedMedia(events: readonly ConversationEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.type === "media_excluded") for (const id of e.payload.attachmentIds) out.add(id);
  }
  return out;
}

/**
 * The attachment ids whose rows this model needs (deduplicated, in order of appearance), for the
 * caller to look up ({@link MediaInfo}). Images / PDFs the model cannot take, ones excluded by
 * `media_excluded`, and images from Read the window leaves out (`readWindow`, see
 * {@link readImageWindow}) are not in it: they render without a row or bytes. `file` blocks are in
 * it (the reference line needs the row's size and URI) but their bytes are never fetched.
 */
export function mediaRefs(
  events: readonly ConversationEvent[],
  model: ModelInfo,
  readWindow?: number,
): string[] {
  const excluded = excludedMedia(events);
  return [
    ...new Set(
      mediaBlocks(events, model, readWindow)
        .map((b) => refFileId(b.source))
        .filter((id) => !excluded.has(id)),
    ),
  ];
}

function latestMediaEntries(blocks: readonly LogMedia[]): [string, LogMedia][] {
  // Recency is determined by each attachment's last occurrence in the log.
  const last = new Map<string, LogMedia>();
  for (const b of blocks) {
    const id = refFileId(b.source);
    last.delete(id);
    last.set(id, b);
  }
  return [...last.entries()].reverse();
}

function isReferenceOnlyMedia(b: LogMedia, row: MediaInfo): boolean {
  // Reference lines need row metadata, never bytes, and do not consume the byte budget.
  if (b.type === "file") return true;
  // Text above the fetch cap is never fetched because its reference line needs no bytes.
  return isText(b.mediaType) && row.size > TEXT_FETCH_MAX_BYTES;
}

/**
 * The media plan of one request (Ruling M6 / M8): decided by the log, the model's capabilities and
 * the rows alone, so it is deterministic:
 * - excluded by `media_excluded`: not fetched, not counted;
 * - a `file` block (the model sees only the reference line): not fetched, not counted (its row is
 *   still looked up);
 * - `text/*` over {@link TEXT_FETCH_MAX_BYTES}: not fetched (it is the reference line, §5.2); below
 *   it, fetched whole, and one that decodes past `TEXT_INLINE_MAX_CHARS` also becomes the reference
 *   line in `resolveMedia`;
 * - a PDF over {@link MAX_PDF_PAGES} pages: not fetched, not counted;
 * - images from Read (vision models only): first the Read-image window (`readWindow`,
 *   {@link readImageWindow}); the ones it leaves out are `notIncluded`, not fetched and not
 *   counted, the kept ones then count toward the image cap and the budget like pasted images;
 * - from the newest media back: at most {@link MAX_IMAGES_PER_REQUEST} images, older images are
 *   omitted (other media unaffected);
 * - the budget: the rows' **declared sizes** add up; from the first one past `budgetBytes`, that
 *   attachment and every older one are omitted;
 * - an attachment counts once (its last position decides how new it is); one without a row does
 *   not count (it is "no longer available").
 *
 * Accepted trade-off: when newer media push older media out into placeholders, content at an
 * **earlier position** of the request changes and the prompt cache after it is lost (not strictly
 * append-only). The config keeps `maxBytes ≤ requestMediaBytes`, so the newest attachment always fits.
 * The Read-image window makes this rare for images from Read: it evicts in chunks.
 */
export function planMedia(
  events: readonly ConversationEvent[],
  model: ModelInfo,
  info: ReadonlyMap<string, MediaInfo>,
  budgetBytes = Number.POSITIVE_INFINITY,
  readWindow?: number,
): MediaPlan {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const after = latestSummary(sorted)?.payload.coversUpToSeq ?? Number.NEGATIVE_INFINITY;
  const reads = readImages(sorted, after).map((m) => m.attachmentId);
  const kept = readImageWindow(reads, readWindow);
  const plan: MediaPlan = {
    fetch: [],
    caps: new Map(),
    dropped: new Set(),
    tooManyImages: new Set(),
    tooManyPages: new Set(),
    excluded: excludedMedia(events),
    notIncluded: new Set(
      reads.length > 0 && model.capabilities.vision ? reads.filter((id) => !kept.has(id)) : [],
    ),
  };
  let total = 0;
  let images = 0;
  let over = false;
  for (const [id, b] of latestMediaEntries(mediaBlocks(events, model, readWindow))) {
    if (plan.excluded.has(id)) continue;
    const row = info.get(id);
    if (!row || isReferenceOnlyMedia(b, row)) continue;
    if (b.mediaType === "application/pdf" && row.pages !== null && row.pages > MAX_PDF_PAGES) {
      plan.tooManyPages.add(id);
      continue;
    }
    if (b.type === "image" && images >= MAX_IMAGES_PER_REQUEST) {
      plan.tooManyImages.add(id);
      continue;
    }
    if (!over && total + row.size <= budgetBytes) {
      total += row.size;
      plan.fetch.push(id);
      if (b.type === "image") images++;
    } else {
      over = true;
      plan.dropped.add(id);
    }
  }
  return plan;
}
