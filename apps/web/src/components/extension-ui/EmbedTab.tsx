"use client";

import {
  Button,
  EmbedFrame,
  Skeleton,
  SkeletonBars,
  Stack,
  Text,
  useRightFull,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "../../i18n/navigation";
import {
  createEmbedBridge,
  type EmbedBridge,
  type EmbedFile,
  readDesignTokens,
  readTheme,
} from "../../lib/embed-bridge";
import { useAppMutation } from "../../lib/query/mutation";
import { requestEmbedToken, requestShareEmbedToken, uiLocale } from "../../lib/ui";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";

type EmbedState =
  | { kind: "loading" }
  | { kind: "ready"; src: string }
  | { kind: "error"; e: unknown }
  /** 嵌入页反复导航离开、重新挂载太多次：停下来，等用户点「重试」。 */
  | { kind: "remountLimit" };

/** 在 {@link REMOUNT_WINDOW_MS} 内最多重新挂载几次 iframe；再多就停下来显示错误。 */
export const MAX_REMOUNTS = 3;
export const REMOUNT_WINDOW_MS = 10_000;

/**
 * Where an embed is shown: an org's or the platform's page, panel or section (`orgId`), or the
 * public share page (`share`, file sharing design §7: a share-scoped token, no org or
 * conversation, no app to navigate in).
 */
type EmbedWhere =
  | {
      /** `null`: a platform page (the admin routes, no org). */
      orgId: string | null;
      conversationId?: string;
      /** An `agent.detail.section` embed: the agent it is shown on. */
      agentId?: string;
      /** A skill file's previewer (the skill page's Files tab): the token names that file. */
      skill?: { skillId: string; version: number; path: string };
      share?: undefined;
    }
  | {
      /** A share page's `file.preview` embed: the share's code mints the token. */
      share: { code: string };
      orgId?: undefined;
      conversationId?: undefined;
      agentId?: undefined;
      skill?: undefined;
    };

/**
 * An embedded app (tier 2): mints an embed token, opens the plugin page in the design's
 * `EmbedFrame` (a sandboxed iframe), sends `init` / renewed `token` / `theme` through the message
 * bridge (`lib/embed-bridge.ts`) and handles the frame's resize / navigate / toast. Shared by
 * conversation tabs (with `conversationId`), org and platform pages, and the share page
 * (`share`: `navigate` is ignored there). A failed mint shows its error and Retry only here.
 */
export function EmbedTab({
  orgId: givenOrgId,
  share,
  plugin,
  id,
  title,
  conversationId,
  agentId,
  skill,
  file,
  fill = false,
  standalonePage = false,
  failed,
  onPanelMode,
}: EmbedWhere & {
  plugin: string;
  id: string;
  title: string;
  /** A `file-preview` embed: the file it previews, posted once after `init`. */
  file?: { id: string; read(): Promise<EmbedFile>; maxBytes: number };
  /**
   * Fill the pane it sits in (the file preview body) instead of the embed's own height: a file
   * previewer sends no resize, its renderers scroll inside the frame.
   */
  fill?: boolean;
  /** A standalone page supplies the frame while the embed still reports its own height. */
  standalonePage?: boolean;
  /** Renders a failure in place of the built-in one (the conversation page's frames). */
  failed?(o: { message: string; onRetry(): void }): ReactNode;
  /**
   * Only the `conversation.panel` slot passes it: the embed may ask to maximise or restore the
   * right panel (bridge `panel-mode`); elsewhere the message is ignored.
   */
  onPanelMode?(full: boolean): void;
}) {
  const t = useTranslations();
  const orgId = givenOrgId ?? null;
  const shareCode = share?.code;
  // The skill file as one dependency: another file (or version) means another token
  const skillKey =
    skill === undefined ? undefined : `${skill.skillId}\n${skill.version}\n${skill.path}`;
  const skillRef = useRef(skill);
  skillRef.current = skill;
  const errorMessage = useErrorMessage();
  const locale = uiLocale(useLocale());
  const router = useRouter();
  const toast = useToast();
  const [state, setState] = useState<EmbedState>({ kind: "loading" });
  const [height, setHeight] = useState<number>();
  const [attempt, setAttempt] = useState(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  /** iframe 导航离开插件页面后加 1：在原 src 上重新挂载一个新的 iframe。 */
  const [frameKey, setFrameKey] = useState(0);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const bridge = useRef<EmbedBridge | null>(null);
  // 回调用最新的 router / toast，但不因它们变化而重建消息桥（重建会换令牌、重载 iframe）
  const latest = useRef({ router, toast });
  const panelMode = useRef(onPanelMode);
  panelMode.current = onPanelMode;
  const hasPanelMode = onPanelMode !== undefined;
  // A panel embed is told the panel's mode as the page draws it (the template's, not the page
  // state's: a phone's pushed panel is never maximised), after `init` and on every change.
  const drawnFull = useRightFull();
  const panelFull = hasPanelMode && drawnFull;
  const panelFullRef = useRef(panelFull);
  panelFullRef.current = panelFull;
  // The file is read through a ref: a new `read` function each render must not rebuild the bridge.
  const fileRef = useRef(file);
  fileRef.current = file;
  const fileId = file?.id;
  // A token is minted for the bridge (its handshake and renewals): nothing cached changes.
  const { mutateAsync } = useAppMutation({
    fn: (v: {
      plugin: string;
      id: string;
      shareCode?: string;
      conversationId?: string;
      agentId?: string;
      fileId?: string;
      skill?: { skillId: string; version: number; path: string };
    }) =>
      // A share's token names the share's snapshot itself: no file id, no org.
      v.shareCode !== undefined
        ? requestShareEmbedToken(v.shareCode, v.plugin, v.id)
        : requestEmbedToken(orgId, v.plugin, v.id, {
            ...(v.conversationId !== undefined && { conversationId: v.conversationId }),
            ...(v.agentId !== undefined && { agentId: v.agentId }),
            ...(v.fileId !== undefined && { fileId: v.fileId }),
            ...(v.skill !== undefined && { skill: v.skill }),
          }),
    invalidates: () => [],
  });
  const mintToken = useRef(mutateAsync);
  mintToken.current = mutateAsync;
  useEffect(() => {
    latest.current = { router, toast };
  });

  useEffect(() => {
    // attempt：「重试」时重建（重新挂载的计数也清零）
    void attempt;
    // fileId: another file means another token (the bridge reads the file through a ref)
    void fileId;
    void skillKey;
    let src: string | undefined;
    let remounts: number[] = [];
    const b = createEmbedBridge({
      post: (m) => frame.current?.contentWindow?.postMessage(m, "*"),
      frameWindow: () => frame.current?.contentWindow,
      fetchToken: async () => {
        const r = await mintToken.current({
          plugin,
          id,
          ...(shareCode !== undefined && { shareCode }),
          ...(conversationId !== undefined && { conversationId }),
          ...(agentId !== undefined && { agentId }),
          // A skill file's token names the file itself (no file id beside it)
          ...(skillRef.current !== undefined
            ? { skill: skillRef.current }
            : fileRef.current !== undefined && { fileId: fileRef.current.id }),
        });
        src ??= r.src;
        setRefreshFailed(false);
        return r;
      },
      locale,
      context: (() => {
        if (shareCode !== undefined) return { scope: "share" as const };
        if (orgId === null) return { scope: "platform" as const };
        return {
          scope: "org" as const,
          orgId,
          ...(conversationId !== undefined && { conversationId }),
        };
      })(),
      readTheme: () => ({ theme: readTheme(document), tokens: readDesignTokens(document) }),
      onResize: setHeight,
      // The share page has no app to navigate in: a share embed's `navigate` goes nowhere.
      onNavigate: (path) => {
        if (shareCode === undefined) latest.current.router.push(path);
      },
      onToast: (text) => latest.current.toast.success(text),
      ...(hasPanelMode && {
        onPanelMode: (full: boolean) => panelMode.current?.(full),
        panelFull: () => panelFullRef.current,
      }),
      onTokenError: () => setRefreshFailed(true),
      ...(fileRef.current !== undefined && {
        file: fileRef.current.read,
        fileMaxBytes: fileRef.current.maxBytes,
        onFileError: (e: unknown) => setState({ kind: "error", e }),
      }),
      onNavigatedAway: () => {
        const now = Date.now();
        remounts = remounts.filter((at) => now - at < REMOUNT_WINDOW_MS);
        if (remounts.length >= MAX_REMOUNTS) {
          // 嵌入页每次加载都立刻跳走：不再无限重挂（每次都会请求插件页面）
          setState({ kind: "remountLimit" });
          return;
        }
        remounts.push(now);
        setFrameKey((n) => n + 1);
      },
    });
    bridge.current = b;
    setState({ kind: "loading" });
    b.start().then(
      () => {
        if (bridge.current === b && src !== undefined) setState({ kind: "ready", src });
      },
      (e: unknown) => {
        if (bridge.current === b) setState({ kind: "error", e });
      },
    );
    // 外层主题切换（`<html data-theme>`）→ 发 theme
    const mo = new MutationObserver(() => b.themeChanged());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      mo.disconnect();
      b.dispose();
      if (bridge.current === b) bridge.current = null;
    };
  }, [
    orgId,
    shareCode,
    plugin,
    id,
    conversationId,
    agentId,
    locale,
    attempt,
    fileId,
    skillKey,
    hasPanelMode,
  ]);

  // The host changed the panel's mode (the embed's ask, the close control, Esc, the size class):
  // tell the embed; the bridge sends only a change, and nothing before the document's init.
  useEffect(() => {
    void panelFull;
    bridge.current?.panelModeChanged();
  }, [panelFull]);

  // 每个 iframe 元素只在第一次 load 收到 init；再次 load（导航走了）由消息桥通知重新挂载。
  // 换上新元素时让消息桥回到「等第一次 load」；旧元素的 load 不再理会。
  // 开发模式的 StrictMode 会对同一个元素再调一次 ref（先 null 再 el）：每个元素只接一次 load、只 reset 一次
  const wired = useRef(new WeakSet<HTMLIFrameElement>());
  const setFrame = useCallback((el: HTMLIFrameElement | null) => {
    frame.current = el;
    if (el === null || wired.current.has(el)) return;
    wired.current.add(el);
    bridge.current?.frameReset();
    el.addEventListener("load", () => {
      if (frame.current === el) bridge.current?.loaded();
    });
  }, []);
  const onMessage = useCallback((e: MessageEvent) => {
    bridge.current?.receive({ source: e.source, data: e.data });
  }, []);

  // A filling embed sits in a pane without padding (the right panel's flush body, a file preview
  // body): it loads with the panel's own loading shape at the padded body's inset.
  if (state.kind === "loading") return fill ? <SkeletonBars inset /> : <Skeleton rows={4} />;
  if (state.kind === "error" || state.kind === "remountLimit") {
    const message = state.kind === "error" ? errorMessage(state.e) : t("ui.embedRemountLimit");
    if (failed) return failed({ message, onRetry: () => setAttempt((n) => n + 1) });
    return (
      <Stack gap={8}>
        <FormError
          message={state.kind === "error" ? errorMessage(state.e) : t("ui.embedRemountLimit")}
        />
        <Stack direction="row" gap={8}>
          <Button onClick={() => setAttempt((n) => n + 1)}>{t("common.retry")}</Button>
        </Stack>
      </Stack>
    );
  }
  const warning = refreshFailed && (
    <Text variant="small" tone="warn">
      {t("ui.embedRefreshFailed")}
    </Text>
  );
  if (fill || hasPanelMode) {
    // Direct children of the pane's flex column: the frame takes the height the warning leaves.
    // A panel embed keeps this shape in both panel modes, so a full-mode switch never mounts the
    // frame again (its document and connections survive).
    return (
      <>
        {warning}
        <EmbedFrame
          key={frameKey}
          src={state.src}
          title={title}
          fill={fill}
          {...(!fill && height !== undefined && { height })}
          onMessage={onMessage}
          frameRef={setFrame}
        />
      </>
    );
  }
  return (
    <Stack gap={8}>
      {warning}
      <EmbedFrame
        key={frameKey}
        src={state.src}
        title={title}
        {...(standalonePage && { framed: false })}
        {...(height !== undefined && { height })}
        onMessage={onMessage}
        frameRef={setFrame}
      />
    </Stack>
  );
}
