"use client";

import {
  Callout,
  CsvPreview,
  formatBytes,
  HtmlDocumentFrame,
  ImagePreview,
  ImageViewer,
  LoadFailed,
  MarkdownPreview,
  NoPreview,
  TextPreview,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type JSX, type ReactNode, useEffect, useState } from "react";
import { ApiClientError, toError } from "../../lib/api";
import { type FileSource, sourceFile, sourceUrls } from "../../lib/file-source";
import { builtinPreview } from "../../lib/files";
import { HTML_RENDER_MAX_BYTES, requestHtmlToken, requestLibraryHtmlToken } from "../../lib/html";
import type { FilePreviewerItem } from "../../lib/previewers";
import { filePreviewersQuery, filePreviewQuery, fileTextQuery } from "../../lib/query/conversation";
import {
  libraryFileTextQuery,
  libraryPreviewersQuery,
  libraryPreviewQuery,
} from "../../lib/query/library";
import { useAppMutation } from "../../lib/query/mutation";
import { shareTextQuery, shareViewQuery } from "../../lib/query/shares";
import {
  skillFilePreviewersQuery,
  skillFilePreviewQuery,
  skillFileTextQuery,
} from "../../lib/query/skills";
import { skillFileSourceOnly } from "../../lib/skills";
import { type UiView, uiLocale } from "../../lib/ui";
import { useErrorMessage } from "../../lib/use-error-message";
import { useOpenDownload } from "../SessionFilePreview";
import { UiViewRenderer } from "../ui-view/UiViewRenderer";

/** The built-in previewer's option id (image, text, Markdown, CSV / TSV). */
export const BUILTIN = "builtin";
/** An HTML file's options: the rendered document, then its source as text. */
export const HTML_RENDERED = "html";
export const HTML_SOURCE = "source";

const previewerId = (p: FilePreviewerItem) => `${p.plugin}/${p.id}`;

/** A previewer the header offers. */
export type PreviewerOption = { id: string; title: string };

/**
 * What the body asks its frame to draw: the right panel's `FilePreviewFrame` or the share page's
 * `SharedFilePage`. `failed` carries what failed and why, Retry, and the fallback as `children`.
 */
export type FilePreviewBodyFrame = {
  state: "loading" | "ready" | "failed";
  failure?: { name?: string; reason?: string };
  onRetry?(): void;
  children?: ReactNode;
  /** The previewers that take the file, in order (a switch when more than one). */
  previewers: PreviewerOption[];
  /** The shown previewer's id (absent while none applies). */
  previewer?: string;
};

/** What an embed previewer's host gets: the previewer, its title, the file's bytes, the failure. */
export type FilePreviewEmbedHost = {
  previewer: FilePreviewerItem;
  title: string;
  read(): Promise<{ name: string; contentType: string; size: number; data: ArrayBuffer }>;
  failed(a: { message: string; onRetry(): void }): ReactNode;
};

type Option = { id: string; title: string; p: FilePreviewerItem | null };
type Load<T> = { kind: "loading" } | { kind: "ready"; data: T } | { kind: "error"; e: unknown };
type BodyData = { text?: string; truncated?: boolean; view?: UiView };

function resolvePreviewable(source: FileSource) {
  switch (source.kind) {
    case "conversation":
      return source.file.previewable;
    case "library":
      return source.file.previewable;
    case "skill":
      return source.file.previewable;
    case "share":
      return source.meta.previewable ?? null;
  }
}

function resolveBuiltinKind(source: FileSource, sourceOnly: boolean, offersNone: boolean) {
  if (sourceOnly) return "text" as const;
  const file = sourceFile(source);
  const kind = offersNone
    ? null
    : builtinPreview({
        name: file.name,
        contentType: file.contentType,
        previewable: resolvePreviewable(source),
      });
  if (source.kind !== "share" || kind !== "html" || source.meta.render === "html") return kind;
  return source.meta.previewable === "text" ? "text" : null;
}

function resolvePreviewersQuery(source: FileSource) {
  if (source.kind === "skill") {
    return skillFilePreviewersQuery(source.orgId, source.skillId, source.version, source.file.path);
  }
  if (source.kind === "library") return libraryPreviewersQuery(source.orgId, source.file.id);
  const orgId = source.kind === "conversation" ? source.orgId : "";
  const conversationId = source.kind === "conversation" ? source.conversationId : "";
  const fileId = source.kind === "conversation" ? source.file.id : "";
  return filePreviewersQuery(orgId, conversationId, fileId);
}

function resolveViewQuery(
  source: FileSource,
  viewP: FilePreviewerItem | null,
  locale: ReturnType<typeof uiLocale>,
) {
  const target = viewP ?? { plugin: "", id: "" };
  switch (source.kind) {
    case "share":
      return shareViewQuery(source.code, target, locale);
    case "skill":
      return skillFilePreviewQuery(
        source.orgId,
        source.skillId,
        source.version,
        source.file.path,
        target,
        locale,
      );
    case "library":
      return libraryPreviewQuery(source.orgId, source.file.id, target, locale);
    case "conversation":
      return filePreviewQuery(source.orgId, source.conversationId, source.file.id, target, locale);
  }
}

function resolveTextQuery(source: FileSource) {
  switch (source.kind) {
    case "share":
      return shareTextQuery(source.code);
    case "skill":
      return skillFileTextQuery(source.orgId, source.skillId, source.version, source.file.path);
    case "library":
      return libraryFileTextQuery(source.orgId, source.file.id);
    case "conversation":
      return fileTextQuery(source.orgId, source.conversationId, source.file.id);
  }
}

function resolveExtensions(
  html: boolean,
  sourceOnly: boolean,
  source: FileSource,
  offersNone: boolean,
  previewersQ: { data: FilePreviewerItem[] | undefined; error: unknown },
): FilePreviewerItem[] | null {
  if (html || sourceOnly) return [];
  if (source.kind === "share") return offersNone ? [] : source.meta.previewers;
  if (previewersQ.data !== undefined) return previewersQ.data;
  if (previewersQ.error !== null) return [];
  return null;
}

function buildPreviewOptions(params: {
  html: boolean;
  sourceOnly: boolean;
  extensions: FilePreviewerItem[] | null;
  builtin: ReturnType<typeof resolveBuiltinKind>;
  locale: ReturnType<typeof uiLocale>;
  t: ReturnType<typeof useTranslations<"chat">>;
  ts: ReturnType<typeof useTranslations<"shares.panel">>;
}): Option[] {
  const { html, sourceOnly, extensions, builtin, locale, t, ts } = params;
  if (html) {
    return [
      { id: HTML_RENDERED, title: ts("rendered"), p: null },
      { id: HTML_SOURCE, title: ts("source"), p: null },
    ];
  }
  if (sourceOnly) return [{ id: BUILTIN, title: ts("source"), p: null }];
  return [
    ...(extensions ?? []).map((p) => ({ id: previewerId(p), title: p.title[locale], p })),
    ...(builtin !== null ? [{ id: BUILTIN, title: t("builtinPreviewer"), p: null }] : []),
  ];
}

function resolveBodyLoad(params: {
  extensions: FilePreviewerItem[] | null;
  current: Option | undefined;
  wantsToken: boolean;
  tokenPath: string | undefined;
  tokenError: unknown;
  viewP: FilePreviewerItem | null;
  declines: boolean;
  viewQ: { data: UiView | undefined; error: unknown };
  readsText: boolean;
  textQ: { data: { text: string; truncated: boolean } | undefined; error: unknown };
}): Load<BodyData> {
  if (params.extensions === null || params.current === undefined) return { kind: "loading" };
  if (params.wantsToken) {
    if (params.tokenPath !== undefined) return { kind: "ready", data: {} };
    if (params.tokenError !== null) return { kind: "error", e: params.tokenError };
    return { kind: "loading" };
  }
  if (params.viewP !== null) {
    // moving on to the next option
    if (params.declines) return { kind: "loading" };
    if (params.viewQ.data !== undefined)
      return { kind: "ready", data: { view: params.viewQ.data } };
    if (params.viewQ.error !== null) return { kind: "error", e: params.viewQ.error };
    return { kind: "loading" };
  }
  if (!params.readsText) return { kind: "ready", data: {} };
  if (params.textQ.data !== undefined) return { kind: "ready", data: params.textQ.data };
  if (params.textQ.error !== null) return { kind: "error", e: params.textQ.error };
  return { kind: "loading" };
}

function renderPreviewContent(params: {
  html: boolean;
  current: Option;
  file: ReturnType<typeof sourceFile>;
  share: Extract<FileSource, { kind: "share" }> | null;
  urls: ReturnType<typeof sourceUrls>;
  tokenPath: string | undefined;
  p: FilePreviewerItem | null;
  embed: ((host: FilePreviewEmbedHost) => ReactNode) | undefined;
  fallback: ReactNode;
  data: BodyData;
  builtin: ReturnType<typeof resolveBuiltinKind>;
  fileKey: string;
  openDownload: ReturnType<typeof useOpenDownload>;
  onDownload: () => void;
  ts: ReturnType<typeof useTranslations<"shares.panel">>;
}): ReactNode {
  const { html, current, file, share, urls, tokenPath, p, embed, fallback, data, builtin } = params;
  if (html && current.id === HTML_RENDERED) {
    if (file.size > HTML_RENDER_MAX_BYTES) {
      return (
        <>
          <Callout tone="info">{params.ts("htmlTooLarge")}</Callout>
          {fallback}
        </>
      );
    }
    if (share) return <HtmlDocumentFrame src={urls.html ?? ""} title={file.name} />;
    if (tokenPath !== undefined) return <HtmlDocumentFrame src={tokenPath} title={file.name} />;
    return null;
  }
  if (p?.kind === "embed") {
    return (
      embed?.({
        previewer: p,
        title: current.title,
        read: async () => {
          const res = await fetch(urls.content, { credentials: "same-origin" });
          // the kernel's error code (a skill file changed since it was listed: 409
          // `skill.file_changed`) reaches the embed's failure copy
          if (!res.ok) throw await toError(res);
          return {
            name: file.name,
            contentType: file.contentType,
            size: file.size,
            data: await res.arrayBuffer(),
          };
        },
        failed: ({ message, onRetry }) => (
          <>
            <LoadFailed name={current.title} reason={message} onRetry={onRetry} />
            {fallback}
          </>
        ),
      }) ?? fallback
    );
  }
  if (p?.kind === "view" && data.view) {
    return <UiViewRenderer view={data.view} onAction={async () => {}} />;
  }
  if (builtin === "image") {
    // a share link needs no session (it opens as is); a conversation's, library or skill file does
    const open = (url: string) => params.openDownload(url, share ? { public: true } : {});
    return (
      <PanelImage
        key={params.fileKey}
        src={urls.inline}
        name={file.name}
        size={formatBytes(file.size)}
        onDownload={params.onDownload}
        onOpenInNewTab={() => open(urls.inline)}
      />
    );
  }
  if (builtin === "markdown") return <MarkdownPreview text={data.text ?? ""} />;
  if (builtin === "csv" || builtin === "tsv") {
    return <CsvPreview text={data.text ?? ""} delimiter={builtin === "csv" ? "," : "\t"} />;
  }
  return <TextPreview text={data.text ?? ""} truncated={data.truncated === true} />;
}

function describeSource(source: FileSource) {
  const conv = source.kind === "conversation" ? source : null;
  const lib = source.kind === "library" ? source : null;
  const share = source.kind === "share" ? source : null;
  const skill = source.kind === "skill" ? source : null;
  // A skill's HTML or SVG file: its source as text, the one option (skill file browser design)
  const sourceOnly = skill !== null && skillFileSourceOnly(skill.file);
  // For a share the kernel's `render` decides: `download` offers no previewer, `html` the
  // document, and `previewers` never the document (an HTML file over the limit gets its text).
  const offersNone = share?.meta.render === "download";
  const builtin = resolveBuiltinKind(source, sourceOnly, offersNone);
  const html = builtin === "html";
  const fileId = conv?.file.id ?? lib?.file.id ?? "";
  const orgId = conv?.orgId ?? lib?.orgId ?? skill?.orgId ?? "";
  // What a document token is minted for: a conversation's file, or (null) a library file
  const tokenConversation = conv?.conversationId ?? null;
  // What tells one file from another (a switch resets what belonged to the last one)
  const fileKey = skill ? `${skill.version}/${skill.file.path}` : fileId;
  const hasOrgPreviewers =
    (conv !== null || lib !== null || (skill !== null && !sourceOnly)) && !html;
  const needsTokenSource = conv !== null || lib !== null;
  return {
    share,
    sourceOnly,
    offersNone,
    builtin,
    html,
    fileId,
    orgId,
    tokenConversation,
    fileKey,
    hasOrgPreviewers,
    needsTokenSource,
  };
}

/**
 * One file's body (file sharing design §5, §6), the same for the right panel, the Files page and
 * the share page: only `source` differs. HTML files render as a whole document (the built-in wins over extension
 * previewers), with the source as text as the second option; otherwise extension previewers
 * come first, in the org's order, then the built-in (bitmaps, text and code, Markdown, CSV / TSV);
 * a file nothing takes shows the file card with Download. A failing previewer shows Retry with
 * the Download fallback; on a share page a view previewer that declines the share gives way to the
 * next option instead. A skill file that is HTML or SVG is shown only as its source text: never
 * rendered, by the web or an extension previewer.
 */
export function FilePreviewBody({
  source,
  previewer,
  onDownload,
  frame,
  embed,
}: {
  source: FileSource;
  /** The previewer the person picked (an option id); null: the first option. */
  previewer: string | null;
  onDownload(): void;
  frame(f: FilePreviewBodyFrame): JSX.Element;
  /**
   * Hosts an embed previewer (the `file.preview` slot is rendered by its owner, the right panel;
   * the share page hosts it with a share-scoped token). Absent: embeds show the file card.
   */
  embed?(host: FilePreviewEmbedHost): ReactNode;
}): JSX.Element {
  const t = useTranslations("chat");
  const ts = useTranslations("shares.panel");
  const locale = uiLocale(useLocale());
  const errorMessage = useErrorMessage();
  const openDownload = useOpenDownload();
  const file = sourceFile(source);
  const urls = sourceUrls(source);
  const meta = describeSource(source);
  const {
    share,
    sourceOnly,
    offersNone,
    builtin,
    html,
    fileId,
    orgId,
    tokenConversation,
    fileKey,
  } = meta;

  // The extension previewers that take the file: none for HTML (the built-in wins), none for a
  // skill's HTML or SVG file (source only).
  const previewersQ = useQuery({
    ...resolvePreviewersQuery(source),
    enabled: meta.hasOrgPreviewers,
    retry: false,
  });
  const extensions = resolveExtensions(html, sourceOnly, source, offersNone, previewersQ);

  // A share page has no previewer switch: a view previewer that declines the share (502
  // `ui.render_failed`, e.g. it needs the conversation) gives way to the next option, in the org's
  // order, then the built-in, then the file card with Download. Keyed by the link's code.
  const [declined, setDeclined] = useState<{ code: string; ids: readonly string[] }>({
    code: "",
    ids: [],
  });
  const skipped = share !== null && declined.code === share.code ? declined.ids : [];
  const allOptions = buildPreviewOptions({
    html,
    sourceOnly,
    extensions,
    builtin,
    locale,
    t,
    ts,
  });
  const options = allOptions.filter((o) => !skipped.includes(o.id));
  const current = options.find((o) => o.id === previewer) ?? options[0];
  const p = current?.p ?? null;
  // What the shown option reads: a view previewer's render, or the text of a text built-in
  // (HTML source included); bitmaps, embeds and the HTML document load themselves.
  const viewP = p !== null && p.kind === "view" ? p : null;
  const readsText =
    current !== undefined &&
    p === null &&
    builtin !== "image" &&
    !(html && current.id === HTML_RENDERED);

  const viewQ = useQuery({
    ...resolveViewQuery(source, viewP, locale),
    enabled: extensions !== null && viewP !== null,
    retry: false,
  });
  const declines =
    share !== null &&
    viewP !== null &&
    viewQ.error instanceof ApiClientError &&
    viewQ.error.code === "ui.render_failed";
  const declinedId = declines ? current?.id : undefined;
  const shareCode = share?.code ?? "";
  useEffect(() => {
    if (declinedId === undefined) return;
    setDeclined((d) => {
      const ids = d.code === shareCode ? d.ids : [];
      return ids.includes(declinedId) ? d : { code: shareCode, ids: [...ids, declinedId] };
    });
  }, [declinedId, shareCode]);
  const textQ = useQuery({
    ...resolveTextQuery(source),
    enabled: extensions !== null && readsText,
    retry: false,
  });

  // A conversation's or a library file's HTML document loads through a token minted each time the
  // rendered view shows (the token only loads the document): nothing cached changes.
  const wantsToken =
    meta.needsTokenSource &&
    html &&
    current?.id === HTML_RENDERED &&
    file.size <= HTML_RENDER_MAX_BYTES;
  const token = useAppMutation({
    fn: (v: { orgId: string; conversationId: string | null; fileId: string }) =>
      v.conversationId === null
        ? requestLibraryHtmlToken(v.orgId, v.fileId)
        : requestHtmlToken(v.orgId, v.conversationId, v.fileId),
    invalidates: () => [],
  });
  const { mutate: mint, reset: dropToken } = token;
  useEffect(() => {
    if (wantsToken) mint({ orgId, conversationId: tokenConversation, fileId });
    else dropToken();
  }, [wantsToken, orgId, tokenConversation, fileId, mint, dropToken]);
  const remint = () => mint({ orgId, conversationId: tokenConversation, fileId });
  // Only this file's token counts: after a switch the previous answer never frames the new file.
  const tokenIsOurs =
    token.variables?.orgId === orgId &&
    token.variables.conversationId === tokenConversation &&
    token.variables.fileId === fileId;
  const tokenPath = tokenIsOurs ? token.data?.path : undefined;
  const tokenError = tokenIsOurs ? token.error : null;

  const body = resolveBodyLoad({
    extensions,
    current,
    wantsToken,
    tokenPath,
    tokenError,
    viewP,
    declines,
    viewQ,
    readsText,
    textQ,
  });
  const retryBody = () => {
    if (wantsToken) remint();
    else if (viewP !== null) void viewQ.refetch();
    else void textQ.refetch();
  };

  const header = {
    previewers: options.map((o) => ({ id: o.id, title: o.title })),
    ...(current ? { previewer: current.id } : {}),
  };
  const fallback = (
    <NoPreview
      name={file.name}
      contentType={file.contentType}
      size={file.size}
      hint={false}
      onDownload={onDownload}
    />
  );

  if (extensions !== null && !current) {
    return frame({
      ...header,
      state: "ready",
      children: (
        <NoPreview
          name={file.name}
          contentType={file.contentType}
          size={file.size}
          onDownload={onDownload}
        />
      ),
    });
  }
  if (extensions === null || !current || body.kind === "loading") {
    return frame({ ...header, state: "loading" });
  }
  if (body.kind === "error") {
    const code = body.e instanceof ApiClientError ? body.e.code : "unknown";
    return frame({
      ...header,
      state: "failed",
      failure: { name: current.title, reason: errorMessage(new ApiClientError(0, code, code)) },
      onRetry: retryBody,
      children: fallback,
    });
  }

  const content = renderPreviewContent({
    html,
    current,
    file,
    share,
    urls,
    tokenPath,
    p,
    embed,
    fallback,
    data: body.data,
    builtin,
    fileKey,
    openDownload,
    onDownload,
    ts,
  });
  return frame({ ...header, state: "ready", children: content });
}

/** The built-in image previewer: a click opens the image viewer for this file. */
function PanelImage({
  src,
  name,
  size,
  onDownload,
  onOpenInNewTab,
}: {
  src: string;
  name: string;
  size: string;
  onDownload(): void;
  onOpenInNewTab(): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ImagePreview src={src} name={name} onOpen={() => setOpen(true)} />
      <ImageViewer
        open={open}
        onOpenChange={setOpen}
        images={[{ src, name, size }]}
        index={0}
        onIndexChange={() => {}}
        onDownload={onDownload}
        onOpenInNewTab={onOpenInNewTab}
      />
    </>
  );
}
