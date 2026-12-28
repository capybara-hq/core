import { isChannelSendError } from "@capybara-hq/plugin-sdk";
import type { BlobRef } from "../../files/blobs.service.js";
import { linkSignals } from "../../linked-signal.js";
import { FILE_CALL_TIMEOUT_MS } from "../connections.service.js";
import {
  type FileDeliveryPlan,
  fileKind,
  fileLinkText,
  fileRootText,
  planFileDelivery,
  pluginFileName,
  readArtifactCapped,
  referencedBlob,
} from "../file-delivery.js";
import {
  type ArtifactCreated,
  type ArtifactPayload,
  DeliveryLostError,
  DeliveryShutdownError,
  type DeliveryTransport,
  errMsg,
} from "./types.js";

/**
 * A conversation file (channel file delivery spec §4.2-§4.5): sent into the target as a native
 * file or image when the channel can take it, else as one link line. The object is read under the
 * connection's org within the cap (the stored size is authoritative); a missing object, an
 * unavailable store and a platform `too_large` / `rejected` (or a non-retryable failure without
 * a reason) become the link line, so the event is delivered and never counts towards poisoning;
 * `rejected` and no reason also record `last_error`. `auth`, `target_gone` and retryable failures
 * go to `run()` as for text. A scheduled group run whose first post is this file gets a text root
 * first (`sendFile` need not return a message id to bind the thread to).
 */
export async function deliverArtifact(ctx: DeliveryTransport, e: ArtifactCreated): Promise<void> {
  const a = e.payload;
  // The file the event created (its id is the artifact id; earlier events name no fileId).
  const blob = await referencedBlob(
    ctx.d.db,
    ctx.session.row.orgId,
    ctx.conversationId,
    a.fileId ?? a.artifactId,
  );
  const plan = planFileDelivery({
    referenced: blob !== null,
    artifact: a,
    features: ctx.session.features,
    canSendFile: ctx.session.sendFile !== undefined,
    fileMaxBytes: ctx.d.config.get().channels.fileMaxBytes,
  });
  if (plan.mode === "link" || blob === null) {
    if (blob === null) {
      ctx.d.log.warn("channel file not referenced by the conversation sent as a link", {
        conversationId: ctx.conversationId,
        seq: e.seq,
      });
    }
    return linkLine(ctx, e.seq, a);
  }
  let release: () => void;
  try {
    release = await ctx.d.fileSlots.acquire(ctx.stopping);
  } catch (err) {
    // Stopping while waiting for a slot: hand the job back (another replica resumes it).
    if (ctx.stopping.aborted) throw new DeliveryShutdownError();
    throw err;
  }
  let sent: boolean;
  try {
    sent = await sendNative(ctx, e.seq, a, blob, plan);
  } finally {
    release();
  }
  if (!sent) return linkLine(ctx, e.seq, a);
  return ctx.advance(e.seq);
}

/**
 * Reads and sends one file while holding a file slot; returns false when the link line stands in
 * for it (see {@link deliverArtifact}).
 */
async function sendNative(
  ctx: DeliveryTransport,
  seq: number,
  a: ArtifactPayload,
  blob: BlobRef,
  plan: Extract<FileDeliveryPlan, { mode: "native" }>,
): Promise<boolean> {
  // The replica stopped while this delivery waited for its slot: hand the job back untouched.
  if (ctx.stopping.aborted) throw new DeliveryShutdownError();
  if (ctx.lease.lost) throw new DeliveryLostError();
  const sendFile = ctx.session.sendFile;
  const files = ctx.session.features.files;
  // Cannot happen: the plan is `native` only when both exist (narrows the types).
  if (sendFile === undefined || files === undefined) return false;
  let read: Awaited<ReturnType<typeof readArtifactCapped>>;
  // The replica's stop outlives the read: a linked signal with a cleared deadline.
  const bounded = linkSignals([ctx.stopping]);
  bounded.deadline(FILE_CALL_TIMEOUT_MS);
  try {
    // The read stops with the replica: nothing has reached the platform yet.
    read = await readArtifactCapped(
      (signal) => ctx.d.blobs.open(ctx.session.row.orgId, blob, { signal }),
      plan.cap,
      bounded.signal,
    );
  } catch (err) {
    if (ctx.stopping.aborted) throw new DeliveryShutdownError();
    throw err;
  } finally {
    bounded.dispose();
  }
  if (ctx.stopping.aborted) throw new DeliveryShutdownError();
  if (read.kind !== "ok") {
    const meta = { conversationId: ctx.conversationId, seq, reason: read.kind };
    if (read.kind === "too_large") {
      ctx.d.log.info("channel file over the cap sent as a link", meta);
    } else {
      ctx.d.log.warn("channel file unreadable, sent as a link", meta);
    }
    return false;
  }
  if (ctx.threadPending) {
    await ctx.send({ text: fileRootText(a.name, ctx.locale) }, ctx.key(seq, "-root"));
  }
  const file = {
    name: pluginFileName(a.name),
    contentType: a.contentType,
    kind: fileKind(a.contentType, read.data.byteLength, files),
    data: read.data,
  };
  // As before a card send (recordCard): a read of up to 120 s can outlast the lease; a new holder
  // then delivers this event, so do not post the file a second time.
  if (ctx.lease.lost) throw new DeliveryLostError();
  try {
    // Not aborted on shutdown: an upload cut off midway may already have reached the platform, and
    // the retry posts it again on platforms without idempotent uploads (Slack, Telegram). It
    // finishes or times out (FILE_CALL_TIMEOUT_MS); one longer than the stop budget is abandoned
    // with the process and comes back by stalled detection, the window spec §4.6 accepts for a
    // crash between send and advance.
    await sendFile(ctx.target, file, ctx.key(seq), ctx.locale);
  } catch (err) {
    if (!isChannelSendError(err) || err.retryable) throw err;
    if (err.reason === "too_large") {
      ctx.d.log.info("channel file refused as too large, sent as a link", {
        conversationId: ctx.conversationId,
        seq,
      });
      return false;
    }
    if (err.reason === "rejected" || err.reason === undefined) {
      await ctx.d.writes.recordError(ctx.session.row.id, ctx.redact(errMsg(err)));
      return false;
    }
    throw err;
  }
  return true;
}

/** The line standing in for a file that is not sent natively, then the advance past its event. */
async function linkLine(ctx: DeliveryTransport, seq: number, a: ArtifactPayload): Promise<void> {
  const text = fileLinkText({
    name: a.name,
    size: a.size,
    artifactId: a.artifactId,
    conversationId: ctx.conversationId,
    base: ctx.base,
    locale: ctx.locale,
    product: ctx.product(),
  });
  await ctx.send({ text }, ctx.key(seq, "-link"));
  return ctx.advance(seq);
}
