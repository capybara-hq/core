import { onForeground } from "./sse";

/**
 * The account invalidation stream (`GET /api/v1/orgs/:orgId/me/stream`, account invalidation
 * stream spec 2026-12-04 §5, §6): content-free "refetch now" hints for the signed-in account in
 * one org. The kernel's frames:
 *
 * - `event: hint`, data exactly `{"kind": …}` (no other field): something the inbox, the requests,
 *   the capabilities, the platform inbox or the conversation groups show changed;
 * - `event: error`, data `{"code"}`: the stream ended for good (membership, account or
 *   credential); no automatic reconnect;
 * - `event: closed`, data `{"reason":"superseded"}`: a newer stream of the account replaced this
 *   one; it stays down until the page next comes to the foreground, so two tabs cannot ping-pong.
 *
 * One stream per browser per org: the tab holding the Web Locks lock `cap-me-stream-<orgId>` opens
 * the `EventSource` and relays its hints and its open state to the other tabs over a
 * `BroadcastChannel` of the same name; when the holder goes away the lock passes to another tab,
 * which opens its own. Without Web Locks or `BroadcastChannel` each tab opens its own stream. Over
 * HTTP/2 the sharing is not needed, but it is harmless and kept everywhere.
 */

/** The hint kinds (the kernel's `HINT_KINDS`, `invalidation/hints.ts`; the web never imports it). */
export const HINT_KINDS = [
  "inbox",
  "requests",
  "capabilities",
  "platform-inbox",
  "conversation-state",
  "conversation-read",
] as const;
export type HintKind = (typeof HINT_KINDS)[number];

const isHintKind = (v: unknown): v is HintKind =>
  typeof v === "string" && (HINT_KINDS as readonly string[]).includes(v);

/**
 * The kind of a hint frame's data, or undefined for anything that is not exactly `{"kind": <a
 * hint kind>}`: an extra field (an id, a count, an org id), a wrong kind or non-JSON is dropped.
 */
export function parseHint(data: unknown): HintKind | undefined {
  if (typeof data !== "string") return undefined;
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const fields = Object.keys(v);
  if (fields.length !== 1 || fields[0] !== "kind") return undefined;
  const kind = (v as { kind: unknown }).kind;
  return isHintKind(kind) ? kind : undefined;
}

/** The stream's URL, through the same-origin proxy. */
export const meStreamUrl = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/me/stream`;

/** The Web Locks lock and the `BroadcastChannel` that share one org's stream between tabs. */
export const meStreamName = (orgId: string) => `cap-me-stream-${orgId}`;

export interface MeStreamHandlers {
  /** A hint arrived, on this tab's stream or relayed from the holder's. */
  onHint(kind: HintKind): void;
  /**
   * The stream (this tab's or the holder's) opened (`true`) or went down (`false`). Repeats are
   * possible; a `false` → `true` after a first open is a reconnect (hints may have been missed).
   */
  onState(open: boolean): void;
}

/** A message on the tabs' channel. */
type Relay =
  | { t: "hint"; kind: HintKind }
  | { t: "state"; open: boolean }
  /** A new follower asks the holder for its open state. */
  | { t: "ask" }
  /** A follower came to the foreground: the holder reopens a stream that is down. */
  | { t: "foreground" };

function parseRelay(v: unknown): Relay | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const m = v as { t?: unknown; kind?: unknown; open?: unknown };
  if (m.t === "hint") return isHintKind(m.kind) ? { t: "hint", kind: m.kind } : undefined;
  if (m.t === "state")
    return typeof m.open === "boolean" ? { t: "state", open: m.open } : undefined;
  if (m.t === "ask" || m.t === "foreground") return { t: m.t };
  return undefined;
}

interface Held {
  isOpen(): boolean;
  /** Reopens the stream when it is down (superseded, ended, given up by the browser). */
  foreground(): void;
  close(): void;
}

/**
 * The holder's `EventSource`. The browser reconnects by itself after a transport drop (the state
 * goes `false`, then `true` on the new open); an `event: error` or `event: closed` frame, or the
 * browser giving up (`readyState` CLOSED), leaves it down until {@link Held.foreground}.
 */
function holdStream(url: string, emit: MeStreamHandlers): Held {
  let es: EventSource | null = null;
  let open = false;
  const setOpen = (next: boolean) => {
    if (open === next) return;
    open = next;
    emit.onState(next);
  };
  const down = (s: EventSource) => {
    s.close();
    if (es === s) es = null;
    setOpen(false);
  };
  const connect = () => {
    const s = new EventSource(url);
    es = s;
    s.addEventListener("open", () => {
      if (es === s) setOpen(true);
    });
    s.addEventListener("hint", (e) => {
      if (es !== s || !(e instanceof MessageEvent)) return;
      const kind = parseHint(e.data);
      if (kind !== undefined) emit.onHint(kind);
    });
    // superseded: no reconnect until the next foreground
    s.addEventListener("closed", () => {
      if (es === s) down(s);
    });
    // `error` is both the server's terminal frame (a MessageEvent with data) and a transport error
    s.addEventListener("error", (e) => {
      if (es !== s) return;
      if ((e instanceof MessageEvent && typeof e.data === "string") || s.readyState === 2) {
        down(s);
        return;
      }
      // still CONNECTING: the browser retries by itself
      setOpen(false);
    });
  };
  connect();
  return {
    isOpen: () => open,
    foreground() {
      if (es === null || es.readyState === 2) {
        if (es !== null) down(es);
        connect();
      }
    },
    close() {
      const s = es;
      es = null;
      s?.close();
      setOpen(false);
    },
  };
}

/**
 * Opens (or joins, through the holder tab) the org's account invalidation stream. Returns the
 * closer. Does nothing where `EventSource` is missing (the server, tests that do not fake it).
 */
export function openMeStream(orgId: string, handlers: MeStreamHandlers): () => void {
  if (typeof EventSource === "undefined") return () => {};
  const url = meStreamUrl(orgId);
  const name = meStreamName(orgId);
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const Channel = typeof BroadcastChannel === "undefined" ? undefined : BroadcastChannel;

  if (locks === undefined || Channel === undefined) {
    // the per-tab fallback: this tab holds its own stream
    const held = holdStream(url, handlers);
    const offForeground = onForeground(() => held.foreground());
    return () => {
      offForeground();
      held.close();
    };
  }

  const channel = new Channel(name);
  const post = (m: Relay) => {
    try {
      channel.postMessage(m);
    } catch {
      // the channel is closed (this tab is stopping)
    }
  };
  let stopped = false;
  let held: Held | null = null;
  let release: (() => void) | undefined;
  const abort = new AbortController();

  channel.onmessage = (e: MessageEvent) => {
    const m = parseRelay(e.data);
    if (stopped || m === undefined) return;
    if (held !== null) {
      if (m.t === "ask") post({ t: "state", open: held.isOpen() });
      else if (m.t === "foreground") held.foreground();
      return;
    }
    if (m.t === "hint") handlers.onHint(m.kind);
    else if (m.t === "state") handlers.onState(m.open);
  };
  // a follower learns whether the holder's stream is open
  post({ t: "ask" });

  const offForeground = onForeground(() => {
    if (held !== null) held.foreground();
    else post({ t: "foreground" });
  });

  locks
    .request(
      name,
      { signal: abort.signal },
      () =>
        new Promise<void>((resolve) => {
          if (stopped) {
            resolve();
            return;
          }
          release = resolve;
          // a previous holder that vanished never said it went down: start from closed
          handlers.onState(false);
          post({ t: "state", open: false });
          held = holdStream(url, {
            onHint: (kind) => {
              handlers.onHint(kind);
              post({ t: "hint", kind });
            },
            onState: (open) => {
              handlers.onState(open);
              post({ t: "state", open });
            },
          });
        }),
    )
    // an abort before the lock was granted (the tab stopped while waiting)
    .catch(() => {});

  return () => {
    stopped = true;
    offForeground();
    abort.abort();
    const h = held;
    held = null;
    if (h !== null) {
      h.close();
      post({ t: "state", open: false });
    }
    release?.();
    channel.close();
  };
}
