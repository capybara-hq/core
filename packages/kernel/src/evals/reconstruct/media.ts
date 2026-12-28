import type { ModelInfo } from "@capybara-hq/plugin-sdk";
import {
  type MediaBytes,
  type MediaInfo,
  mediaRefs,
  planMedia,
} from "../../runtime/context/build.js";
import type { MediaSourceDeps } from "../../runtime/model-call.js";
import { type CaseSnapshot, toEvents } from "../snapshot.js";
import { findCall, inputEvents } from "./types.js";

/** Attachment ids required to reconstruct the request (deduplicated in appearance order; see `mediaRefs`). */
export function snapshotMediaRefs(
  s: CaseSnapshot,
  modelCallSeq: number,
  model: ModelInfo,
): string[] {
  const all = toEvents(s);
  const call = findCall(all, modelCallSeq);
  return mediaRefs(inputEvents(all, call), model, call.payload.request.readImagesPerRequest);
}

/**
 * Fetch attachments needed to reconstruct the request using the snapshot's own `orgId` and
 * `conversationId` (C3: media is not embedded in snapshots and is fetched on replay). Reads row
 * metadata first, plans byte fetches via `planMedia` (defaulting budget to recorded
 * `mediaBudgetBytes`), and caps `text/*` reads. Missing conversations or deleted attachments yield
 * unavailable placeholders (`media_missing` drift); transient storage errors propagate as retryable.
 */
export async function loadSnapshotMedia(
  s: CaseSnapshot,
  modelCallSeq: number,
  model: ModelInfo,
  source: MediaSourceDeps,
  mediaBudgetBytes?: number,
  readImagesPerRequest?: number,
): Promise<{ mediaInfo: Map<string, MediaInfo>; media: Map<string, MediaBytes | null> }> {
  const all = toEvents(s);
  const call = findCall(all, modelCallSeq);
  const events = inputEvents(all, call);
  const readWindow = readImagesPerRequest ?? call.payload.request.readImagesPerRequest;
  const refs = mediaRefs(events, model, readWindow);
  const media = new Map<string, MediaBytes | null>();
  if (refs.length === 0) return { mediaInfo: new Map(), media };
  const mediaInfo = await source.info(s.orgId, s.conversationId, refs);
  const budget = mediaBudgetBytes ?? call.payload.request.mediaBudgetBytes;
  const plan = planMedia(events, model, mediaInfo, budget, readWindow);
  if (plan.fetch.length > 0) {
    const caps = new Map(
      plan.fetch.flatMap((id) => (plan.caps.has(id) ? [[id, plan.caps.get(id) as number]] : [])),
    );
    const got = await source.fetch(
      s.orgId,
      s.conversationId,
      plan.fetch,
      caps.size > 0 ? caps : undefined,
    );
    for (const id of plan.fetch) media.set(id, got.get(id) ?? null);
  }
  return { mediaInfo, media };
}
