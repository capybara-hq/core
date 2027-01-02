"use client";

import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useRouter } from "../../i18n/navigation";
import { ApiClientError } from "../../lib/api";
import {
  abortRun,
  type Conversation,
  type ConversationEvent,
  fromStart,
  type MessageInput,
  postMessage,
} from "../../lib/conversations";
import type { PersonRef } from "../../lib/people";
import { invalidateLive, retryOnMountOf } from "../../lib/query/client";
import {
  appendEvents,
  CONVERSATION_SIDE_KEYS,
  catchUpEvents,
  conversationQuery,
  type EventWindow,
  eventsQuery,
  invalidateAfterPlatformCall,
  isFreshlySeeded,
  isPlatformCallDone,
  learnPeople,
  loadEarlierEvents,
} from "../../lib/query/conversation";
import { inboxChangeKeys } from "../../lib/query/inbox";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { raisePermissionWatermark, refreshPermissionViews } from "../../lib/query/permission-state";
import { meQuery } from "../../lib/query/shell";
import { refreshUiViews } from "../../lib/query/ui";
import { HOME_PATH } from "../../lib/routes";
import type { Me } from "../../lib/session";
import { isVisibleReturn, onForeground } from "../../lib/sse";
import { useStopUnderWay } from "../../lib/stop";
import {
  acceptCompaction,
  acceptSuggestion,
  type ChatState,
  type CompactionProgress,
  type ConversationChange,
  initialChatState,
  openConversationStream,
  type PromptSuggestion,
  reduceChat,
  type StreamCloser,
  type StreamDelta,
  type SubagentProgress,
  visibleSuggestion,
} from "../../lib/stream";
import { useErrorMessage } from "../../lib/use-error-message";
import { useDetailReview } from "./use-detail-review";

/** Consecutive reopen attempts after the browser gave up the stream (reset by any open). */
const MAX_REOPEN = 3;

/** The people map of a window nothing has read yet: stable, so memo keys hold. */
const NO_PEOPLE: Readonly<Record<string, PersonRef>> = {};

const frame = (cb: () => void): number =>
  typeof requestAnimationFrame === "function"
    ? requestAnimationFrame(cb)
    : (setTimeout(cb, 16) as unknown as number);
const cancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
  else clearTimeout(id);
};

/**
 * The last seq each conversation's stream delivered (`org/id`), per query client, written by the
 * stream's effects in the browser only. The cached log may hold a later event a send returned
 * before the stream delivered the ones before it, so a stream resumes after the lower of this and
 * the log's end.
 */
const deliveredBy = new WeakMap<QueryClient, Map<string, number>>();

/**
 * The resume points of `qc`'s conversations. A log read whole (a fetch, not a write of the
 * stream's) is complete up to its end: its conversation's point is dropped, so the next open
 * resumes at that end instead of replaying what the read already holds.
 */
function deliveredOf(qc: QueryClient): Map<string, number> {
  const known = deliveredBy.get(qc);
  if (known !== undefined) return known;
  const map = new Map<string, number>();
  deliveredBy.set(qc, map);
  qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
    const k = event.query.queryKey;
    if (k[0] === "org" && k[2] === "conversation" && k[4] === "events")
      map.delete(`${String(k[1])}/${String(k[3])}`);
  });
  return map;
}

/**
 * The thread's top edge (history paging spec §6): `more` while earlier events are not loaded,
 * `loading` / `failed` for the read of the previous page, `start` once this view loaded its way
 * back to the beginning (a log that fit the first page shows no edge).
 */
export type HistoryState = "more" | "loading" | "failed" | "start";

const actionChanges = new Set<ConversationEvent["type"]>([
  "external_request",
  "external_request_answered",
  "external_request_closed",
  "approval_requested",
  "approval_updated",
  "approval_decided",
  "question_asked",
  "question_answered",
  "subagent_waiting",
  "subagent_finished",
]);

// A POST can add a later event before the earlier frame arrives. Check gaps only
// when the ordered log did not simply grow at the end. Ignore prepended history.
function hasNewAction(
  events: readonly ConversationEvent[],
  previous: readonly ConversationEvent[],
) {
  if (!previous.length || events[previous.length - 1]?.seq === previous.at(-1)?.seq) {
    return events.slice(previous.length).some((event) => actionChanges.has(event.type));
  }
  const start = previous[0]?.seq ?? 0;
  const seen = new Set(previous.map((event) => event.seq));
  return events.some(
    (event) => event.seq >= start && actionChanges.has(event.type) && !seen.has(event.seq),
  );
}

// A stream frame and a recovery read can race. Apply these effects only when the
// event first enters the log, regardless of which transport delivered it.
function refreshForEvent(
  qc: QueryClient,
  orgId: string,
  conversationId: string,
  e: ConversationEvent,
  refreshingSideKeys = false,
) {
  // an account the page has not read yet: its name and avatar come with one small read
  void learnPeople(qc, orgId, conversationId, e);
  // The agent changed something for the person: what the pages show may be stale.
  if (isPlatformCallDone(e)) void invalidateAfterPlatformCall(qc);
  // A turn is durable but its state notification is not. A failed turn can leave
  // the session idle, ended or already running again. Only the row can tell us.
  if (e.type === "external_turn") {
    if (!refreshingSideKeys) invalidateLive(qc, keys.org(orgId).conversation(conversationId).row());
    invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
  }
  // A run start recorded a new project snapshot: the header's project state is the row's.
  if (e.type === "project_root")
    invalidateLive(qc, keys.org(orgId).conversation(conversationId).row());
  // A pending approval changed without a decision: its card reads it again.
  if (e.type === "approval_updated") {
    invalidateLive(qc, keys.org(orgId).approval(e.payload.approvalId));
  }
  // A permission change made this card stale for good (superseded): its approval and the
  // inbox read again; the log already draws the card as final.
  if (e.type === "approval_decided" && e.payload.decision === "superseded") {
    invalidateLive(qc, keys.org(orgId).approval(e.payload.approvalId));
    for (const k of inboxChangeKeys(orgId)) invalidateLive(qc, k);
  }
  // This root's profile changed (here or elsewhere): views naming it are not confirmed
  // until a read reaches the event's revision (the watermark is raised first). A viewer's
  // owner read has no observer, so nothing is read for it.
  if (e.type === "permission_profile_changed") {
    const accountId = qc.getQueryData<Me>(meQuery().queryKey)?.account.id;
    if (accountId !== undefined)
      raisePermissionWatermark(
        qc,
        { accountId, orgId, rootId: conversationId },
        e.payload.revision,
      );
    refreshPermissionViews(qc, orgId, conversationId);
  }
}

// A proxy can lose a committed response, and a notification can fail after commit.
function deliveryUnknown(error: unknown) {
  if (!(error instanceof ApiClientError)) return true;
  return error.status === 0 || error.status === 408 || error.status >= 500;
}

type ConversationFailure = string | { revision: number } | { draftError: string } | undefined;

function failureText(
  failure: ConversationFailure,
  revision: number | undefined,
  reconfirm: string,
) {
  if (typeof failure !== "object") return failure;
  if ("draftError" in failure) return failure.draftError;
  return failure.revision === revision ? reconfirm : undefined;
}

function isDraftError(failure: ConversationFailure) {
  return typeof failure === "object" && "draftError" in failure;
}

function draftFailure(fromDraft: boolean, reason: string) {
  return fromDraft ? { draftError: reason } : reason;
}

/** `onSend`'s outcome: on failure the error (to mark the files it names). */
export type SendResult =
  | { ok: true }
  | { ok: false; error: unknown; unconfirmed?: boolean; reason?: string };

export type ConversationState = {
  localStartReview?: boolean;
  state: ChatState;
  /** The cached window of the log (its latest part; earlier pages once loaded). */
  events: ConversationEvent[];
  /** How many runs started before the window's first event (the Turns row's count). */
  turnsBefore: number;
  /** The accounts the events name, by id; an id it lacks has left the platform. */
  people: Readonly<Record<string, PersonRef>>;
  /** The thread's top edge and the read of the page before it; undefined while the log loads. */
  history: { state: HistoryState; loadEarlier(): void } | undefined;
  /**
   * The running compaction of this conversation's own run (ephemeral, context compaction spec
   * §4.6), or null. A child's compaction stays on the child's stream.
   */
  compaction: CompactionProgress | null;
  /**
   * The prompt suggestion to offer in the composer (prompt suggestions spec §4), or null: the last
   * `event: suggestion` frame while the reader's rule holds against this log (its run is the latest
   * finished one, no message or run after it, no run going).
   */
  suggestion: PromptSuggestion | null;
  /** The log is still on its way (nothing cached): the thread shows its loading state. */
  loading: boolean;
  /** Both latest reads succeeded and neither is recovering in the background. */
  readsSettled: boolean;
  /** The conversation row (title, agent, selection); undefined while it loads. */
  conversation: Conversation | undefined;
  running: boolean;
  waiting: boolean;
  stopping: boolean;
  stop(): void;
  /** Sends (interjects while running). */
  send(m: MessageInput, source?: "composer" | "pending"): Promise<SendResult>;
  /** Merges events a route returned (a queued message sent at once, …). */
  merge(events: ConversationEvent[]): void;
  error: string | undefined;
  setError(e: unknown): void;
  /** Raises the sub-agents' calls from `GET …/subagents` (no step: never beats stream progress). */
  seedProgress(views: readonly { id: string; toolCalls: number }[]): void;
  /** Replace the conversation row (after a rename). */
  setConversation(c: Conversation): void;
};

/** The progress inputs of {@link reduceChat}, kept apart from the log (they are not events). */
const reduceProgress = (
  progress: ChatState["progress"],
  input: { progress: SubagentProgress; seed?: boolean },
): ChatState["progress"] =>
  reduceChat({ ...initialChatState, progress }, { kind: "progress", ...input }).progress;

/**
 * One conversation's live state (web query cache spec §6): the log is the cached `eventsQuery`
 * (the layout's prefetch, else read here), and the stream, opened from its last seq, appends each
 * event to it through {@link appendEvents}. {@link reduceChat} turns the cached list plus the
 * frame's delta buffer into the thread's state; deltas and sub-agent progress are not events and
 * stay here.
 *
 * `event: changed` invalidates the matching query (the row, the queue, the files) instead of
 * reading it here. Reconnects resume from the last seq held in the cache.
 */
export function useConversation(
  orgId: string,
  conversationId: string,
  accountId?: string,
): ConversationState {
  const t = useTranslations("chat");
  const owner = useTranslations("owner");
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const eventsQ = eventsQuery(orgId, conversationId);
  const rowQ = conversationQuery(orgId, conversationId);
  const log = useQuery({ ...eventsQ, retryOnMount: retryOnMountOf(eventsQ.queryKey) });
  const row = useQuery({ ...rowQ, retryOnMount: retryOnMountOf(rowQ.queryKey) });
  const [archiveChange, setArchiveChange] = useState<string>();
  const events = log.data?.events;
  const peopleOfWindow = log.data?.people ?? NO_PEOPLE;
  /** The deltas since the log last changed in a way that drops them (applied per frame). */
  const [deltas, setDeltas] = useState<readonly StreamDelta[]>([]);
  const [progress, dispatchProgress] = useReducer(reduceProgress, {});
  // the running compaction's progress (ephemeral, not in the log); the row follows the stream
  const [compaction, setCompaction] = useState<CompactionProgress | null>(null);
  // the latest prompt suggestion frame (ephemeral, not in the log); shown by the reader's rule
  const [suggestionFrame, setSuggestionFrame] = useState<PromptSuggestion | null>(null);
  // The log's state is rebuilt when the cached list changes; a delta frame only adds drafts (I3).
  const base = useMemo(
    () =>
      events === undefined
        ? initialChatState
        : reduceChat(initialChatState, { kind: "events", events }),
    [events],
  );
  const drafted = useMemo(
    () => (deltas.length === 0 ? base : reduceChat(base, { kind: "deltas", deltas })),
    [base, deltas],
  );
  // Deltas of a step its message replaced, or of a run that ended, are ignored for good: drop them.
  useEffect(() => {
    setDeltas((d) => {
      const kept = d.filter(
        (x) => !base.finalized[`${x.runId}:${x.step}`] && !base.closedRuns[x.runId],
      );
      return kept.length === d.length ? d : kept;
    });
  }, [base]);
  // a local agent's messages as they stream (`event: external_draft`): the whole text so far
  const [externalFrames, setExternalFrames] = useState<Readonly<Record<string, string>>>({});
  const withExternal = useMemo(
    () =>
      Object.entries(externalFrames).reduce(
        (s, [messageId, text]) => reduceChat(s, { kind: "external_draft", messageId, text }),
        drafted,
      ),
    [drafted, externalFrames],
  );
  const state = useMemo(() => ({ ...withExternal, progress }), [withExternal, progress]);

  const external = row.data?.external;
  const unconfirmedRevision =
    external?.extension === "local-agents" && external.unconfirmedMode !== undefined
      ? external.modeRevision
      : undefined;
  const [failure, setFailure] = useState<ConversationFailure>();
  const error = failureText(failure, unconfirmedRevision, t("reconfirmMode"));
  const setError = useCallback((e: unknown) => setFailure(errorMessage(e)), [errorMessage]);
  const loaded = events !== undefined;
  /**
   * The current open has not delivered a new event yet: the first one ends its catch-up. A
   * person's own write (a send, a queued send) ends it too: what follows answers it, live.
   */
  const catchingUp = useRef(true);

  useEffect(() => {
    if (!loaded) return;
    // a different conversation (or this one's first open) starts with no compaction row: its own
    // stream owns it, and progress is never replayed (it is display-only)
    setCompaction(null);
    // a suggestion belongs to its conversation: the new stream sends its own (again on each open)
    setSuggestionFrame(null);
    const c = keys.org(orgId).conversation(conversationId);
    const invalidate = (key: readonly unknown[]) => invalidateLive(qc, key);
    const groups = keys.org(orgId).conversationGroupsAll();
    let disposed = false;
    let close: StreamCloser | undefined;
    let failures = 0;
    /** A reopen after the browser gave up is under way (the session refresh before it). */
    let reopening = false;
    /** The server stopped the stream with an error frame: nothing reopens it. */
    let stopped = false;
    /** The row was read again once for a title generated before the stream was open. */
    // A conversation seeded from the create answer changed nothing outside the log since (send
    // spec 2.1): its first open is no catch-up and reads no side key. Only the first: a later
    // reconnect catches up as usual. Its title is still checked below: a quick run's title is
    // often generated before the stream opens.
    let seeded = isFreshlySeeded(qc, orgId, conversationId);
    let titleChecked = false;
    // Deltas are applied once per animation frame, together (final review I3): a fast stream
    // renders the page per frame, not per token. An event first flushes what is pending, so
    // deltas and events stay in stream order.
    let pending: StreamDelta[] = [];
    let scheduled: number | null = null;
    const flush = () => {
      if (scheduled !== null) cancelFrame(scheduled);
      scheduled = null;
      if (pending.length === 0) return;
      const frameDeltas = pending;
      pending = [];
      setDeltas((d) => [...d, ...frameDeltas]);
    };
    const fail = (e: unknown) => {
      if (!disposed) setFailure(errorMessage(e));
    };
    const onChanged = (what: ConversationChange) => {
      if (what === "archived" || what === "deleted") {
        setArchiveChange(conversationId);
        invalidate(groups);
        if (what === "deleted") router.push(HOME_PATH);
        // Both archive transitions change the local mode available to the open composer.
        else invalidate(c.row());
        return;
      }
      if (what === "selection") invalidate(c.row());
      // A new title shows in the sidebar too; a title this page already shows (the person's own
      // rename, whose mutation reads the groups itself) reads them no second time.
      if (what === "title") {
        const before = qc.getQueryData<Conversation>(c.row())?.title;
        void qc.refetchQueries({ queryKey: c.row(), exact: true }).then(() => {
          if (!disposed && qc.getQueryData<Conversation>(c.row())?.title !== before) {
            invalidate(groups);
          }
        });
      }
      if (what === "queue") invalidate(c.queue());
      if (what === "files") invalidate(c.files());
      // A task started or finished (also a sub-agent's): the list and the open outputs.
      if (what === "background") invalidate(c.background());
      // A local agent's state changed (running, waiting, idle, ended): the row carries it, and the
      // sidebar's state dot follows it.
      if (what === "external_state") {
        invalidate(c.row());
        invalidate(groups);
      }
    };
    const scope = `${orgId}/${conversationId}`;
    const delivered = deliveredOf(qc);
    /** Where an open resumes: after what the stream delivered, never past the cached log's end. */
    const resumeAt = () => {
      const end = qc.getQueryData<EventWindow>(c.events())?.events.at(-1)?.seq ?? 0;
      return Math.min(delivered.get(scope) ?? end, end);
    };
    // A log read in full is complete up to its end (the layout's or this page's first read).
    if (!delivered.has(scope)) delivered.set(scope, resumeAt());
    // The log can load before the row. Join that initial read without delaying
    // the stream, then check for changes between the snapshot and subscription.
    const checkRow = async () => {
      const queryKey = c.row();
      if (!qc.getQueryData(queryKey) && qc.isFetching({ queryKey, exact: true })) {
        await qc.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false });
      }
      const before = qc.getQueryData<Conversation>(queryKey);
      if (disposed || !before) return;
      if (
        before.entry !== "direct" &&
        before.kind !== "external" &&
        (titleChecked || before.title !== null)
      )
        return;
      titleChecked = true;
      await qc.refetchQueries({ queryKey, exact: true });
      const after = qc.getQueryData<Conversation>(queryKey);
      if (
        !disposed &&
        after &&
        (!!after.localStartReview !== !!before.localStartReview ||
          after.localTurn?.state !== before.localTurn?.state ||
          after.localReadOnly !== before.localReadOnly ||
          after.directReadOnly !== before.directReadOnly ||
          after.title !== before.title ||
          after.external?.state !== before.external?.state)
      ) {
        invalidate(groups);
      }
    };
    const open = () => {
      catchingUp.current = !seeded;
      close = openConversationStream(orgId, conversationId, resumeAt(), {
        onOpen: () => {
          failures = 0;
          // The browser's own reconnect: its catch-up follows the same rule.
          catchingUp.current = !seeded;
          seeded = false;
          void checkRow();
        },
        // An extension view changed: read again, coalesced (at most one read in flight).
        onUi: (r) =>
          refreshUiViews(qc, keys.org(orgId).uiViews(conversationId, r.plugin, r.contribution)),
        onChanged,
        onEvent: (e) => {
          flush();
          delivered.set(scope, Math.max(delivered.get(scope) ?? 0, e.seq));
          const { added } = appendEvents(qc, orgId, conversationId, [e]);
          if (added > 0) refreshForEvent(qc, orgId, conversationId, e, catchingUp.current);
          // The catch-up delivered something: what lives outside the log may have changed too.
          if (catchingUp.current && added > 0) {
            catchingUp.current = false;
            for (const k of CONVERSATION_SIDE_KEYS(orgId, conversationId)) invalidate(k);
          }
          // The compaction ended (`compaction_summary` / `compaction_failed`) or its run did: the
          // row goes (a completed compaction shows the saved-tokens divider from the log instead).
          if (
            e.runId !== null &&
            (e.type === "compaction_summary" ||
              e.type === "compaction_failed" ||
              e.type === "run_finished" ||
              e.type === "run_failed" ||
              e.type === "run_aborted")
          ) {
            setCompaction((cur) => (cur !== null && cur.runId === e.runId ? null : cur));
          }
          // A new run owns the row; a stale one from an aborted step does not linger.
          if (e.type === "run_started") {
            setCompaction((cur) => (cur !== null && cur.runId !== e.runId ? null : cur));
          }
        },
        onDelta: (d) => {
          pending.push(d);
          scheduled ??= frame(flush);
        },
        onExternalDraft: (d) => setExternalFrames((cur) => ({ ...cur, [d.messageId]: d.text })),
        onSubagentProgress: (p) => dispatchProgress({ progress: p }),
        onCompaction: (p) => setCompaction((cur) => acceptCompaction(cur, p)),
        onSuggestion: (p) => setSuggestionFrame((cur) => acceptSuggestion(cur, p)),
        onError: ({ code }) => {
          if (disposed) return;
          if (code !== undefined) {
            stopped = true;
            return fail(new ApiClientError(0, code, code));
          }
          if (++failures > MAX_REOPEN) return setFailure(t("streamLost"));
          // Most likely the access token expired: refresh through apiFetch, then resume.
          reopening = true;
          qc.fetchQuery({ ...conversationQuery(orgId, conversationId), staleTime: 0 }).then(
            () => {
              reopening = false;
              if (!disposed) open();
            },
            (e: unknown) => {
              reopening = false;
              fail(e);
            },
          );
        },
      });
    };
    open();
    // Back in the foreground (mobile layout spec §7.6): a phone suspends a background page and
    // drops its stream, sometimes silently, and the reopens above may have given up meanwhile. A
    // closed stream reopens from the cached last seq and the reads that moved on their own while
    // the page was away (the inbox, the sidebar's groups, the files) are read again; an open
    // stream is left alone.
    const lost = t("streamLost");
    const offForeground = onForeground((event) => {
      if (disposed || stopped || reopening || (close !== undefined && !close.isClosed())) return;
      if (close?.isSuperseded() && !isVisibleReturn(event)) return;
      close?.();
      failures = 0;
      setFailure((cur) => (cur === lost ? undefined : cur));
      open();
      for (const k of inboxChangeKeys(orgId)) invalidate(k);
      invalidate(groups);
      invalidate(c.files());
    });
    return () => {
      disposed = true;
      offForeground();
      if (scheduled !== null) cancelFrame(scheduled);
      close?.();
    };
  }, [orgId, conversationId, loaded, qc, errorMessage, t, router]);

  const unresolved = useRef(new Set<string>());
  const sendMutation = useAppMutation({
    fn: async (m: MessageInput) => {
      const logged = () =>
        qc
          .getQueryData<EventWindow>(keys.org(orgId).conversation(conversationId).events())
          ?.events.findLast(
            (entry) =>
              (entry.type === "user_message" || entry.type === "external_user_message") &&
              entry.payload.clientMessageId === m.clientMessageId,
          );
      const reconcile = async () => {
        const receipt = logged();
        if (receipt) return receipt;
        // Preserve the send error if the connection is still down. The stream may
        // confirm acceptance even when the read fails.
        await catchUpEvents(qc, orgId, conversationId, (e) =>
          refreshForEvent(qc, orgId, conversationId, e),
        ).catch(() => undefined);
        return logged();
      };
      if (unresolved.current.has(m.clientMessageId)) {
        const previous = await reconcile();
        if (previous) return previous;
      }
      let event: ConversationEvent;
      try {
        ({ event } = await postMessage(orgId, conversationId, m));
      } catch (error) {
        // A lost acknowledgement can follow a committed write. Never replay the POST.
        if (!deliveryUnknown(error)) throw error;
        const confirmed = await reconcile();
        if (!confirmed) throw error;
        return confirmed;
      }
      catchingUp.current = false;
      appendEvents(qc, orgId, conversationId, [event]);
      return event;
    },
    // A switch was logged with the message: the row's selection changed. Sent files are in the
    // person's library now (the `@` menu's recent files).
    invalidates: (m) => [
      ...(m.model !== undefined || m.effort !== undefined
        ? [keys.org(orgId).conversation(conversationId).row()]
        : []),
      ...(m.files !== undefined && m.files.length > 0 ? [keys.org(orgId).filesAll()] : []),
    ],
  });
  const send = useCallback(
    async (m: MessageInput, source: "composer" | "pending" = "composer"): Promise<SendResult> => {
      // A new draft supersedes its previous rejection. Pending bubbles own their
      // feedback separately and must not dismiss a newer draft's error.
      const fromDraft = source === "composer" && m.retryOf === undefined;
      if (fromDraft) {
        setFailure((cur) => (isDraftError(cur) ? undefined : cur));
      }
      try {
        await sendMutation.mutateAsync(m);
        unresolved.current.delete(m.clientMessageId);
        if (source !== "pending") {
          setFailure((cur) => (isDraftError(cur) ? cur : undefined));
        }
        return { ok: true };
      } catch (e) {
        // A transport failure gives no evidence that the kernel refused the message.
        // Keep the original submission apart from subsequent edits.
        const unconfirmed = deliveryUnknown(e);
        const inline = source === "pending" || (m.retryOf === undefined && unconfirmed);
        if (unconfirmed) unresolved.current.add(m.clientMessageId);
        else unresolved.current.delete(m.clientMessageId);
        const closed = e instanceof ApiClientError && e.code === "conversation.request_closed";
        if (
          (closed && external?.extension === "local-agents") ||
          (e instanceof ApiClientError && e.code === "conversation.direct_disabled")
        ) {
          void qc.invalidateQueries({
            queryKey: keys.org(orgId).conversation(conversationId).row(),
          });
        }
        if (closed && m.expectedLocalModeRevision !== undefined) {
          const reason = owner("stale");
          if (!inline) setFailure(draftFailure(fromDraft, reason));
          return { ok: false, error: e, reason };
        }
        // Delegated sends can succeed even with a revoked personal mode.
        if (!inline) {
          setFailure(
            closed && unconfirmedRevision !== undefined
              ? { revision: unconfirmedRevision }
              : draftFailure(fromDraft, errorMessage(e)),
          );
        }
        return { ok: false, error: e, unconfirmed };
      }
    },
    [
      sendMutation.mutateAsync,
      errorMessage,
      unconfirmedRevision,
      external?.extension,
      owner,
      qc,
      orgId,
      conversationId,
    ],
  );

  // Catch up from the cached end after a stop so a missed terminal releases the button.
  const localStop = external?.extension === "local-agents";
  const catchUp = useCallback(() => {
    if (localStop) invalidateLive(qc, keys.org(orgId).conversation(conversationId).row());
    return catchUpEvents(qc, orgId, conversationId, (e) =>
      refreshForEvent(qc, orgId, conversationId, e),
    );
  }, [qc, orgId, conversationId, localStop]);
  const stopState = useStopUnderWay(conversationId, state.events, catchUp);
  const interrupted = archiveChange === conversationId || stopState.requested || log.isError;
  const blocked = interrupted || row.data?.localReadOnly || Object.keys(externalFrames).length;
  const input = blocked ? undefined : events;
  const localStartReview = useDetailReview(orgId, conversationId, accountId, row, input);
  const { begin: beginStop, release: releaseStop } = stopState;
  // A pending local stop is detail state and may have no log event.
  const abort = useAppMutation({
    fn: () => abortRun(orgId, conversationId),
    invalidates: () => (localStop ? [keys.org(orgId).conversation(conversationId).row()] : []),
    onError: (e) => {
      releaseStop();
      if (e.code === "run.not_active") {
        // Nothing runs: its terminal event arrives through the stream, or the log shown is stale
        // (an event the stream missed): read what it lacks, so a stale Stop goes (AC5).
        catchUp().catch((err: unknown) =>
          console.warn("conversation: re-read after run.not_active failed", err),
        );
        return;
      }
      // The browser's own reason ("Failed to fetch", "Load failed") for diagnosis.
      console.warn("conversation: stop failed", e.code, e);
      setFailure(t("stopFailed", { reason: errorMessage(e) }));
    },
  });
  const { mutate: mutateAbort } = abort;
  const stop = useCallback(() => {
    beginStop();
    mutateAbort(undefined);
  }, [beginStop, mutateAbort]);

  const replaceConversation = useCallback(
    (c: Conversation) => {
      void qc.cancelQueries({ queryKey: rowQ.queryKey });
      qc.setQueryData(rowQ.queryKey, c);
    },
    [qc, rowQ.queryKey],
  );

  const merge = useCallback(
    (list: ConversationEvent[]) => {
      catchingUp.current = false;
      appendEvents(qc, orgId, conversationId, list);
    },
    [qc, orgId, conversationId],
  );

  const seedProgress = useCallback((views: readonly { id: string; toolCalls: number }[]) => {
    for (const v of views)
      dispatchProgress({
        progress: { subagentId: v.id, step: 0, toolCalls: v.toolCalls },
        seed: true,
      });
  }, []);

  // A single answer can reveal another request without changing the waiting phase.
  // Check both in one pass so a question that changes the phase costs one refresh.
  let phase = "idle";
  if (state.waiting) phase = "waiting";
  else if (state.running) phase = "running";
  const lastPhase = useRef<{
    id: string;
    phase: string;
    events: readonly ConversationEvent[];
  } | null>(null);
  useEffect(() => {
    if (!events) return;
    const id = `${orgId}/${conversationId}`;
    const last = lastPhase.current;
    lastPhase.current = { id, phase, events };
    if (last?.id !== id) return;
    if (last.phase !== phase || hasNewAction(events, last.events))
      invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
  }, [qc, orgId, conversationId, phase, events]);

  // The page before the window, read when the thread's top edge comes into view.
  const [earlier, setEarlier] = useState<"idle" | "loading" | "failed">("idle");
  /** This view loaded an earlier page: reaching the beginning then shows its marker. */
  const [paged, setPaged] = useState(false);
  const earlierBusy = useRef(false);
  const loadEarlier = useCallback(() => {
    if (earlierBusy.current) return;
    earlierBusy.current = true;
    setEarlier("loading");
    loadEarlierEvents(qc, orgId, conversationId).then(
      () => {
        earlierBusy.current = false;
        setPaged(true);
        setEarlier("idle");
      },
      (e: unknown) => {
        earlierBusy.current = false;
        console.warn("conversation: reading earlier events failed", e);
        setEarlier("failed");
      },
    );
  }, [qc, orgId, conversationId]);
  let historyState: HistoryState | undefined;
  if (events !== undefined) {
    if (fromStart(events)) historyState = paged ? "start" : undefined;
    else historyState = earlier === "idle" ? "more" : earlier;
  }
  const history = useMemo(
    () => (historyState === undefined ? undefined : { state: historyState, loadEarlier }),
    [historyState, loadEarlier],
  );

  const suggestion = useMemo(
    () => visibleSuggestion(suggestionFrame, state.events, state.running || state.waiting),
    [suggestionFrame, state.events, state.running, state.waiting],
  );

  const logError = log.error === null ? undefined : errorMessage(log.error);
  return {
    state,
    events: state.events,
    turnsBefore: log.data?.turnsBefore ?? 0,
    people: peopleOfWindow,
    history,
    loading: !loaded && log.error === null,
    readsSettled:
      row.isSuccess && log.isSuccess && row.fetchStatus === "idle" && log.fetchStatus === "idle",
    conversation: row.data,
    localStartReview: !row.data?.localReadOnly && localStartReview,
    compaction,
    suggestion,
    running: state.running,
    waiting: state.waiting,
    stopping: stopState.requested,
    stop,
    send,
    merge,
    error: error ?? logError,
    setError,
    seedProgress,
    setConversation: replaceConversation,
  };
}
