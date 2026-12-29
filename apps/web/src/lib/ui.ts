import type { IconName } from "@capybara-hq/design";
import { ApiClientError, apiFetch } from "./api";
import type { FormAnswer, InputForm } from "./conversations";
import { isSupersededFrame, isVisibleReturn, onForeground } from "./sse";
import type { UiSlotId } from "./ui-slots.generated";

export type { UiSlotId } from "./ui-slots.generated";

/**
 * 插件界面（第一档：渲染 schema；第二档：嵌入应用的令牌）的类型与接口。
 * 类型照抄 `packages/plugin-sdk/src/ui.ts`（`UiBlock` / `UiView` / `UiContribution`）：Web 层只依赖 design，
 * 不 import SDK，SDK 改了这里要同步。接口见内核 `packages/kernel/src/ui/views.controller.ts`。
 */

/** A contribution's icon (SDK `UI_ICONS`; `puzzle` is drawn as the design `extension` icon). */
export type UiIcon =
  | "list-checks"
  | "layout-grid"
  | "file"
  | "chart"
  | "calendar"
  | "users"
  | "bot"
  | "book"
  | "message-square"
  | "globe"
  | "puzzle";

/** A contribution's icon (SDK `UI_ICONS`) as a design icon. */
export const ICON_OF: Record<UiIcon, IconName> = {
  "list-checks": "list-checks",
  "layout-grid": "extension",
  file: "file",
  chart: "trending-up",
  calendar: "extension",
  users: "user",
  bot: "agent",
  book: "skills",
  "message-square": "channel",
  globe: "globe",
  puzzle: "extension",
};

/** An open target: a panel of the same extension, scrolled to the item with this `id`. */
export interface UiOpen {
  contribution: string;
  item?: string;
}
/** `component`: client code of the plugin (client extensions spec §5), drawn by the client host. */
export type UiKind = "view" | "embed" | "component";

/** One item of `GET .../ui/contributions` (the kernel's `UiContributionItem`, `ui/views.ts`). */
export interface UiContributionItem {
  plugin: string;
  id: string;
  title: { zh: string; en: string };
  /** The catalog slot the contribution resolved to. */
  slot: UiSlotId;
  /** For a slot with anchors: the anchor it goes after (resolved: the slot's first by default). */
  after?: string;
  kind: UiKind;
  /** Embed only: a path under the plugin's routes starting with `/ui/`. */
  path?: string;
  /** From `UI_ICONS`; `puzzle` when the manifest names none. */
  icon: UiIcon;
  /** The form on a compact screen: the slot's, narrowed by the contribution's (spec §5.6). */
  compact: UiCompactForm;
  /**
   * `org.page` component only, when the manifest names it: `page` draws the whole page itself
   * (plugin full pages spec §2), `host` (as when absent) is drawn inside the host's DetailPage.
   */
  frame?: "host" | "page";
  /** `org.page` component only, when the manifest names it: the suggested navigation section. */
  nav?: "primary" | "more";
}

/** What a contribution becomes on a compact screen: drawn, handed to the owner's sheet, or not drawn. */
export type UiCompactForm = "kept" | "drawer" | "hidden";

/**
 * 嵌入令牌（`POST .../ui/embeds/:plugin/:id/token`）：`src` 是同源代理下的页面地址；
 * `expiresIn` 是有效期秒数（续期按本地收到的时刻计算，不比较本机时钟与 `expiresAt`）。
 */
export interface EmbedToken {
  viewerProof?: string;
  token: string;
  src: string;
  expiresAt: string;
  expiresIn: number;
}

export type UiBlock =
  | { type: "heading"; text: string }
  | { type: "text"; markdown: string }
  | {
      type: "checklist";
      items: {
        text: string;
        status: "pending" | "in_progress" | "completed";
        id?: string;
        open?: UiOpen;
      }[];
    }
  | { type: "keyValue"; items: { label: string; value: string; id?: string; open?: UiOpen }[] }
  | {
      type: "table";
      columns: { key: string; label: string }[];
      /** 每行按列 key 取单元格，可以缺列；读取一律用 {@link cellOf}（`Object.hasOwn`）。 */
      rows: Record<string, string>[];
      /** Per row, an open target or null. */
      open?: (UiOpen | null)[];
    }
  | { type: "code"; language?: string; text: string }
  | { type: "image"; url: string; alt: string }
  | { type: "chart"; kind: "bar" | "line"; series: { label: string; value: number }[] }
  | {
      type: "actions";
      buttons: { actionId: string; label: string; payload?: unknown; danger?: boolean }[];
    }
  | { type: "form"; form: InputForm; actionId: string; submitLabel: string };

/** 插件视图：块列表；`badge` 显示在标签上（如「2/4」）。 */
export interface UiView {
  badge?: string;
  /** The ⤢ of an inline card's title row and a properties section's header. */
  open?: UiOpen;
  blocks: UiBlock[];
  /** A component's server view only: data for its client code (client extensions spec §5.2). */
  data?: unknown;
}

export type HostReview = { deviceId: string; intentId: string; digest: string; service: string };

export type UiLocale = "zh" | "en";

/**
 * An action's answer: a toast, or a new view (`{}` does nothing). `invalidate`: a component's
 * query names to refetch (plugin full pages spec §4.1).
 */
export type UiActionResult =
  | { toast?: { zh: string; en: string }; tone?: "success" | "error"; invalidate?: string[] }
  | { view: UiView; invalidate?: string[] };

/** 视图里的按钮或表单提交。 */
export interface UiActionRequest {
  actionId: string;
  payload?: unknown;
  answer?: FormAnswer;
}

/**
 * The SSE `event: ui` frame: a contribution of a plugin changed, read it again. `queries`: its
 * component queries changed too (every `ctx.ui.invalidate`, plugin full pages spec §4.1).
 */
export interface UiRefresh {
  plugin: string;
  contribution: string;
  queries?: true;
}

/** 刷新与取数状态里贡献的键。 */
export const uiKey = (plugin: string, id: string) => `${plugin}/${id}`;

/** 表格单元格：只认行对象自己的属性（列 key 可能是 `constructor` 之类，`row[key]` 会取到原型链）。 */
export const cellOf = (row: Record<string, string>, key: string): string =>
  Object.hasOwn(row, key) && typeof row[key] === "string" ? row[key] : "";

/** 只认 http(s) 绝对地址（内核已校验，网页再防一层）。 */
export function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** UI 语言（next-intl 的 locale）→ 接口的 `locale`。 */
export const uiLocale = (locale: string): UiLocale => (locale === "zh" ? "zh" : "en");

/**
 * The UI routes of a scope: an org's, or the platform's (`orgId` null: the org-less
 * `/api/v1/admin/ui/*` routes of the admin console, super admins only; slot `platform.page`).
 */
const base = (orgId: string | null) =>
  orgId === null ? "/api/v1/admin/ui" : `/api/v1/orgs/${encodeURIComponent(orgId)}/ui`;
const target = (plugin: string, id: string) =>
  `${encodeURIComponent(plugin)}/${encodeURIComponent(id)}`;

export const listUiContributions = (orgId: string) =>
  apiFetch<{ items: UiContributionItem[] }>(`${base(orgId)}/contributions`);

/** The platform's page contributions (slot `platform.page`; super admins). */
export const listAdminUiContributions = () =>
  apiFetch<{ items: UiContributionItem[] }>(`${base(null)}/contributions`);

/** A list slot's arrangement entry: the hidden contributions and the order, keyed `<plugin>/<id>`. */
export interface UiArrangementListEntry {
  hidden: string[];
  order: string[];
}

/**
 * A single slot's entry (client extensions spec §6.3): the contribution key that replaces the
 * built-in, null for the built-in.
 */
export interface UiArrangementUseEntry {
  use: string | null;
}

/** One slot's arrangement entry: `{ hidden, order }` on a list slot, `{ use }` on a single slot. */
export type UiArrangementEntry = UiArrangementListEntry | UiArrangementUseEntry;

/** A list slot of `GET .../ui/arrangement`: where its entry comes from and its items in order. */
export interface UiArrangementListSlot {
  slot: UiSlotId;
  source: "org" | "platform" | "none";
  items: (UiContributionItem & { hidden: boolean })[];
}

/**
 * A single (replaceable) slot of `GET .../ui/arrangement`: the contributions that may replace the
 * built-in, the stored `use` (null: the built-in; it may name a key that is no candidate any more,
 * which renders the built-in) and whether the org follows the platform (always false on the
 * platform's own listing).
 */
export interface UiArrangementSingleSlot {
  slot: UiSlotId;
  candidates: { key: string; title: { zh: string; en: string } }[];
  use: string | null;
  followsPlatform: boolean;
}

/** One slot of `GET .../ui/arrangement`. */
export type UiArrangementSlot = UiArrangementListSlot | UiArrangementSingleSlot;

/** Whether an arrangement slot is a single (replaceable) slot. */
export const isSingleArrangementSlot = (s: UiArrangementSlot): s is UiArrangementSingleSlot =>
  "candidates" in s;

export const getUiArrangement = (orgId: string) =>
  apiFetch<{ slots: UiArrangementSlot[] }>(`${base(orgId)}/arrangement`);

/** The platform default arrangement (super admins). */
export const getAdminUiArrangement = () =>
  apiFetch<{ slots: UiArrangementSlot[] }>(`${base(null)}/arrangement`);

/** How long one extension block may take to load before it shows "Failed to load · Retry". */
export const UI_VIEW_TIMEOUT_MS = 10_000;

/**
 * Plugins whose client code the kernel killed in this document (the browser kill switch, plan task
 * 1.5b): their view, action and query calls are refused here at once, until the reload the client
 * host starts replaces the document. The kernel refuses them too; this is the host's own fence.
 */
const fencedPlugins = new Set<string>();

/** Fences the kernel bridge of `plugin` for the rest of this document ({@link fencedPlugins}). */
export function fenceClientPlugin(plugin: string): void {
  fencedPlugins.add(plugin);
}

/** Whether `plugin`'s bridge is fenced in this document. */
export const isClientPluginFenced = (plugin: string): boolean => fencedPlugins.has(plugin);

/** The refusal of a fenced plugin's call: the same answer as a contribution that is not there. */
const fenced = () => new ApiClientError(404, "ui.not_found", "UI contribution not found");

/**
 * The client build of each plugin this document runs (set once by the client host): the view,
 * action and query calls of such a plugin carry it in `x-capybara-client-build`, so the kernel
 * bridge refuses a killed build's calls even while another build of the plugin serves.
 */
const documentBuilds = new Map<string, string>();

/** Records the client builds this document runs (the client host, at its first load). */
export function setDocumentClientBuilds(items: readonly { plugin: string; build: string }[]): void {
  documentBuilds.clear();
  for (const i of items) documentBuilds.set(i.plugin, i.build);
}

/** Listeners of a document plugin's UI call the kernel refused as not found. */
const refusalListeners = new Set<(plugin: string) => void>();

/**
 * Calls `listener` when the kernel refuses a UI call of a plugin this document runs as not found
 * (the bridge of a killed build, or a plugin switched off): the client host re-reads the client
 * set then. Returns the unsubscribe.
 */
export function onClientBridgeRefused(listener: (plugin: string) => void): () => void {
  refusalListeners.add(listener);
  return () => refusalListeners.delete(listener);
}

/** `call`, reporting a not-found refusal of a document plugin's call to the client host. */
async function bridged<T>(plugin: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    if (
      documentBuilds.has(plugin) &&
      e instanceof ApiClientError &&
      (e.code === "ui.not_found" || e.code === "ui.query_not_found")
    ) {
      for (const l of [...refusalListeners]) l(plugin);
    }
    throw e;
  }
}

/** The header naming the calling page's client build (`views.controller.ts` on the kernel). */
export const CLIENT_BUILD_HEADER = "x-capybara-client-build";

/** The request headers of a UI call of `plugin`: its document build, when the page runs one. */
const buildHeaders = (plugin: string): Record<string, string> => {
  const build = documentBuilds.get(plugin);
  return build === undefined ? {} : { [CLIENT_BUILD_HEADER]: build };
};

/**
 * 取视图：对话视图带 `conversationId`，组织页面不带。`item` is the open target's item (a panel
 * scrolled to it); `card` names the tool call an inline card hangs off. Gives up after
 * {@link UI_VIEW_TIMEOUT_MS} with `ui.timeout`, and on `signal` (an unmount).
 */
export async function getUiView(
  orgId: string | null,
  plugin: string,
  id: string,
  opts: {
    conversationId?: string;
    /** An `agent.detail.section` view: the agent it is shown on. */
    agentId?: string;
    locale: UiLocale;
    item?: string;
    card?: { callId: string; key?: string };
    signal?: AbortSignal;
  },
) {
  if (fencedPlugins.has(plugin)) throw fenced();
  const q = new URLSearchParams();
  if (opts.conversationId !== undefined) q.set("conversationId", opts.conversationId);
  if (opts.agentId !== undefined) q.set("agentId", opts.agentId);
  q.set("locale", opts.locale);
  if (opts.item !== undefined) q.set("item", opts.item);
  if (opts.card !== undefined) {
    q.set("callId", opts.card.callId);
    if (opts.card.key !== undefined) q.set("key", opts.card.key);
  }
  const timeout = AbortSignal.timeout(UI_VIEW_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    return await bridged(
      plugin,
      apiFetch<{ view: UiView }>(`${base(orgId)}/views/${target(plugin, id)}?${q}`, {
        signal,
        headers: buildHeaders(plugin),
      }),
    );
  } catch (e) {
    if (timeout.aborted && !opts.signal?.aborted)
      throw new ApiClientError(504, "ui.timeout", "The view took too long");
    throw e;
  }
}

export const postUiAction = (
  orgId: string | null,
  plugin: string,
  id: string,
  body: UiActionRequest & { conversationId?: string; agentId?: string; locale: UiLocale },
): Promise<UiActionResult & { hostReview?: HostReview }> => {
  if (fencedPlugins.has(plugin)) return Promise.reject(fenced());
  if (orgId === null) {
    return bridged(
      plugin,
      apiFetch<UiActionResult>(`/api/v1/admin/ui/actions/${target(plugin, id)}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: buildHeaders(plugin),
      }),
    );
  }
  return bridged(
    plugin,
    apiFetch<UiActionResult & { hostReview?: HostReview }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/ui/actions/${target(plugin, id)}`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: buildHeaders(plugin),
      },
    ),
  );
};

/**
 * Runs a component's named query (`POST .../ui/query/:plugin/:id`, plugin full pages spec §4.1;
 * org or platform scope): `{ data }`, the handler's JSON. The kernel times it out at 10 s
 * (`ui.query_timeout`).
 */
export const postUiQuery = (
  orgId: string | null,
  plugin: string,
  id: string,
  body: {
    query: string;
    params?: unknown;
    conversationId?: string;
    agentId?: string;
    locale: UiLocale;
  },
  signal?: AbortSignal,
) => {
  if (fencedPlugins.has(plugin)) return Promise.reject(fenced());
  if (orgId === null) {
    return bridged(
      plugin,
      apiFetch<{ data: unknown }>(`/api/v1/admin/ui/query/${target(plugin, id)}`, {
        method: "POST",
        body: JSON.stringify({
          query: body.query,
          ...(body.params !== undefined && { params: body.params }),
          locale: body.locale,
        }),
        headers: buildHeaders(plugin),
        ...(signal !== undefined && { signal }),
      }),
    );
  }
  return bridged(
    plugin,
    apiFetch<{ data: unknown }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/ui/query/${target(plugin, id)}`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: buildHeaders(plugin),
        ...(signal !== undefined && { signal }),
      },
    ),
  );
};

/**
 * Mints an embed token: a conversation's embed carries `conversationId` (and `fileId` for a file
 * previewer), an org page none; a skill file's previewer carries `skill` (`{ skillId, version,
 * path }`, never mixed with a conversation, an agent or a file id).
 */
export const requestEmbedToken = (
  orgId: string | null,
  plugin: string,
  id: string,
  opts: {
    conversationId?: string;
    agentId?: string;
    fileId?: string;
    skill?: { skillId: string; version: number; path: string };
  } = {},
) =>
  apiFetch<EmbedToken>(`${base(orgId)}/embeds/${target(plugin, id)}/token`, {
    method: "POST",
    body: JSON.stringify({
      ...(opts.conversationId !== undefined && { conversationId: opts.conversationId }),
      ...(opts.agentId !== undefined && { agentId: opts.agentId }),
      ...(opts.fileId !== undefined && { fileId: opts.fileId }),
      ...(opts.skill !== undefined && {
        skillId: opts.skill.skillId,
        version: opts.skill.version,
        path: opts.skill.path,
      }),
    }),
  });

/** A share-scoped embed token (file sharing design §7): only the share's `file.preview` embeds. */
export type ShareEmbedToken = Pick<EmbedToken, "token" | "src" | "expiresIn">;

/**
 * Mints an embed token for an embed previewer on the public share page
 * (`POST /api/v1/s/:code/embed-token/:plugin/:previewerId`): no session, the link is the authority.
 */
export const requestShareEmbedToken = (code: string, plugin: string, previewerId: string) =>
  apiFetch<ShareEmbedToken>(
    `/api/v1/s/${encodeURIComponent(code)}/embed-token/${target(plugin, previewerId)}`,
    { method: "POST" },
  );

/** The URL of the org (or platform) UI refresh stream (SSE, through the same-origin proxy). */
export const uiStreamUrl = (orgId: string | null) => `${base(orgId)}/stream`;

/** Parses the data of an `event: ui` frame; undefined when the shape is wrong. */
export function parseUiRefresh(data: unknown): UiRefresh | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { plugin, contribution, queries } = data as Record<string, unknown>;
  return typeof plugin === "string" && typeof contribution === "string"
    ? { plugin, contribution, ...(queries === true && { queries: true }) }
    : undefined;
}

/**
 * The SSE `event: client-kill` frame (the browser kill switch, plan task 1.5b): the revision
 * `sha512` of `plugin` lost browser full access in grant generation `generation`; a page running
 * one of its client `builds` (package sha256s) must stop it and reload.
 */
export interface ClientKill {
  plugin: string;
  sha512: string;
  generation: number;
  builds: string[];
}

/** Parses the data of an `event: client-kill` frame; undefined when the shape is wrong. */
export function parseClientKill(data: unknown): ClientKill | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { plugin, sha512, generation, builds } = data as Record<string, unknown>;
  if (typeof plugin !== "string" || typeof sha512 !== "string") return undefined;
  if (typeof generation !== "number") return undefined;
  if (!Array.isArray(builds) || !builds.every((b) => typeof b === "string")) return undefined;
  return { plugin, sha512, generation, builds: builds as string[] };
}

export interface UiStreamHandlers {
  onUi?(r: UiRefresh): void;
  /** A browser kill ({@link ClientKill}). */
  onClientKill?(k: ClientKill): void;
  /** The first successful open (a caller that read before subscribing reads once more). */
  onOpen?(): void;
  onReconnect?(): void;
  /** Opt into bounded recovery after transport loss. The next open is a reconnect. */
  onInterrupted?(): void;
  onError?(e: { code?: string }): void;
}

interface UiStreamSubscriber {
  handlers: UiStreamHandlers;
  closed: boolean;
}

interface SharedUiStream {
  url: string;
  es?: EventSource;
  opened: boolean;
  interrupted: boolean;
  attempts: number;
  openedAt?: number;
  stopWaiting?: () => void;
  subscribers: Set<UiStreamSubscriber>;
}

/** Ref-counted org/platform UI event streams keyed by stream URL (one EventSource per origin scope). */
const sharedUiStreams = new Map<string, SharedUiStream>();

function teardownUiStream(entry: SharedUiStream): void {
  sharedUiStreams.delete(entry.url);
  entry.stopWaiting?.();
  delete entry.stopWaiting;
  entry.es?.close();
  delete entry.es;
}

const RETRY_DELAYS = [1000, 2000, 4000];
// A brief open followed by another opaque failure must not restart the retry loop.
const STABLE_OPEN_MS = 30_000;

function waitForTransport(entry: SharedUiStream): void {
  const available = () => document.visibilityState === "visible" && navigator.onLine;
  const retry = (returned: boolean) => {
    if (entry.stopWaiting !== cancel || !available()) return;
    cancel();
    delete entry.stopWaiting;
    entry.attempts = returned ? 0 : entry.attempts + 1;
    connectUiStream(entry);
  };
  const stop = onForeground((event) => {
    if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
    retry(true);
  });
  const delay = RETRY_DELAYS[entry.attempts];
  const timer =
    available() && delay !== undefined ? setTimeout(() => retry(false), delay) : undefined;
  const cancel = () => {
    stop();
    clearTimeout(timer);
  };
  entry.stopWaiting = cancel;
}

function endOpenPeriod(entry: SharedUiStream): void {
  if (entry.openedAt !== undefined && performance.now() - entry.openedAt >= STABLE_OPEN_MS) {
    entry.attempts = 0;
  }
  delete entry.openedAt;
}

function interruptUiStream(entry: SharedUiStream): void {
  entry.es?.close();
  delete entry.es;
  entry.interrupted = true;
  const subscribers = [...entry.subscribers];
  for (const sub of subscribers) {
    if (!sub.handlers.onInterrupted) entry.subscribers.delete(sub);
  }
  if (entry.subscribers.size) waitForTransport(entry);
  else teardownUiStream(entry);
  for (const sub of subscribers) {
    if (sub.closed) continue;
    if (sub.handlers.onInterrupted) sub.handlers.onInterrupted();
    else sub.handlers.onError?.({});
  }
}

function connectUiStream(entry: SharedUiStream): void {
  const es = new EventSource(entry.url);
  entry.es = es;
  const terminate = (err: { code?: string }) => {
    const subs = [...entry.subscribers];
    entry.subscribers.clear();
    teardownUiStream(entry);
    for (const sub of subs) {
      if (!sub.closed) sub.handlers.onError?.(err);
    }
  };

  es.addEventListener("open", () => {
    if (entry.es !== es) return;
    const reconnect = entry.opened || entry.interrupted;
    entry.interrupted = false;
    entry.openedAt = performance.now();
    entry.opened = true;
    for (const sub of [...entry.subscribers]) {
      if (sub.closed) continue;
      if (reconnect) sub.handlers.onReconnect?.();
      else sub.handlers.onOpen?.();
    }
  });

  es.addEventListener("ui", (e) => {
    if (entry.es !== es || !(e instanceof MessageEvent) || typeof e.data !== "string") return;
    let r: UiRefresh | undefined;
    try {
      r = parseUiRefresh(JSON.parse(e.data));
    } catch {
      // Non-JSON frame: ignore.
      return;
    }
    if (!r) return;
    for (const sub of [...entry.subscribers]) {
      if (!sub.closed) sub.handlers.onUi?.(r);
    }
  });

  es.addEventListener("client-kill", (e) => {
    if (entry.es !== es || !(e instanceof MessageEvent) || typeof e.data !== "string") return;
    let k: ClientKill | undefined;
    try {
      k = parseClientKill(JSON.parse(e.data));
    } catch {
      // Non-JSON frame: ignore.
      return;
    }
    if (!k) return;
    for (const sub of [...entry.subscribers]) {
      if (!sub.closed) sub.handlers.onClientKill?.(k);
    }
  });

  es.addEventListener("closed", (e) => {
    if (entry.es !== es || !isSupersededFrame(e)) return;
    es.close();
    delete entry.es;
    endOpenPeriod(entry);
    entry.stopWaiting = onForeground((event) => {
      if (!isVisibleReturn(event)) return;
      entry.stopWaiting?.();
      delete entry.stopWaiting;
      connectUiStream(entry);
    });
  });

  // `error` is both a server error frame (MessageEvent with data) and an EventSource transport error.
  es.addEventListener("error", (e) => {
    if (entry.es !== es) return;
    if (e instanceof MessageEvent) {
      let code: string | undefined;
      try {
        const d = JSON.parse(e.data) as { code?: unknown };
        if (typeof d.code === "string") code = d.code;
      } catch {
        // Non-JSON error frame: report without a code.
      }
      terminate(code === undefined ? {} : { code });
      return;
    }
    // Still CONNECTING: the browser will reconnect on its own.
    endOpenPeriod(entry);
    if (es.readyState === 2) interruptUiStream(entry);
  });
}

/**
 * Subscribes to the shared org (or platform, when `orgId` is null) UI refresh SSE stream.
 * Multiple views and component queries in the same scope share one ref-counted `EventSource`;
 * the underlying connection closes when the last subscriber unsubscribes or the stream ends.
 * A superseded connection retains its subscribers and reconnects when the page returns to view.
 * - `onUi`: receives parsed `event: ui` frames.
 * - `onClientKill`: receives parsed `event: client-kill` frames (the browser kill switch).
 * - `onOpen`: fires once when the stream first opens (or on a microtask if already open).
 * - `onReconnect`: fires after the browser reconnects (callers refetch in case frames were missed).
 * - `onInterrupted`: keeps this subscription during transport recovery, including when joining
 *   a pending retry. A replacement open reports `onReconnect` even if the original never opened.
 * - `onError`: fires when the stream terminates (`code` from server `event: error`, empty if the
 *   browser gave up reconnecting).
 */
export function openUiStream(orgId: string | null, handlers: UiStreamHandlers): () => void {
  const url = uiStreamUrl(orgId);
  const existing = sharedUiStreams.get(url);
  const entry: SharedUiStream = existing ?? {
    url,
    opened: false,
    interrupted: false,
    attempts: 0,
    subscribers: new Set(),
  };
  if (existing === undefined) {
    connectUiStream(entry);
    sharedUiStreams.set(url, entry);
  }
  const sub: UiStreamSubscriber = { handlers, closed: false };
  entry.subscribers.add(sub);

  const source = entry.es;
  if (entry.interrupted) handlers.onInterrupted?.();
  else if (entry.opened && source?.readyState === 1 && handlers.onOpen) {
    queueMicrotask(() => {
      if (!sub.closed && entry.es === source && source.readyState === 1) handlers.onOpen?.();
    });
  }

  return () => {
    if (sub.closed) return;
    sub.closed = true;
    entry.subscribers.delete(sub);
    if (entry.subscribers.size === 0 && sharedUiStreams.get(url) === entry) {
      teardownUiStream(entry);
    }
  };
}

/** Keep a mounted view's warning visible until its stream recovers or the scope changes. */
export function openUiViewStream(
  orgId: string | null,
  setLiveLost: (lost: boolean) => void,
  handlers: Pick<UiStreamHandlers, "onOpen" | "onUi"> & { onReconnect(): void },
): () => void {
  setLiveLost(false);
  const lost = () => setLiveLost(true);
  return openUiStream(orgId, {
    ...handlers,
    onInterrupted: lost,
    onError: lost,
    onReconnect: () => {
      setLiveLost(false);
      handlers.onReconnect();
    },
  });
}
