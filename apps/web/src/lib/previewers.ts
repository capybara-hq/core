import { apiFetch } from "./api";
import { isImageArtifact, isTextArtifact } from "./artifacts";
import type { UiLocale, UiView } from "./ui";

/**
 * `file-preview@1` (kernel `files/previewers.controller.ts`): the extension previewers that take a
 * file of a conversation, of the person's library or of a skill version, a view previewer's
 * render, and the org's previewer order (admins).
 * Built-in previewers (image, text, Markdown, CSV / TSV) live in the web (UI refresh B Task 16).
 */

/** A previewer that takes a file, in the org's order. */
export interface FilePreviewerItem {
  plugin: string;
  id: string;
  title: { zh: string; en: string };
  kind: "view" | "embed";
  /** The most bytes it takes: pass it to the embed bridge as `fileMaxBytes`. */
  maxBytes: number;
}

/** A previewer in the org's order (admin list). */
export interface OrgFilePreviewer extends FilePreviewerItem {
  accepts: { mimeTypes?: string[]; extensions?: string[] };
  position: number;
  disabled: boolean;
}

const enc = encodeURIComponent;
const fileBase = (orgId: string, conversationId: string, fileId: string) =>
  `/api/v1/orgs/${enc(orgId)}/conversations/${enc(conversationId)}/files/${enc(fileId)}`;

export const listFilePreviewers = (orgId: string, conversationId: string, fileId: string) =>
  apiFetch<{ previewers: FilePreviewerItem[] }>(
    `${fileBase(orgId, conversationId, fileId)}/previewers`,
  );

export const renderFilePreview = (
  orgId: string,
  conversationId: string,
  fileId: string,
  p: { plugin: string; id: string },
  locale: UiLocale,
) =>
  apiFetch<{ view: UiView }>(
    `${fileBase(orgId, conversationId, fileId)}/previews/${enc(p.plugin)}/${enc(p.id)}?locale=${locale}`,
  );

/** A library file's routes (file library spec §6: the conversation routes' file-scoped twins). */
const libraryFile = (orgId: string, fileId: string) =>
  `/api/v1/orgs/${enc(orgId)}/files/${enc(fileId)}`;

/** The extension previewers that take one of the caller's library files. */
export const listLibraryFilePreviewers = (orgId: string, fileId: string) =>
  apiFetch<{ previewers: FilePreviewerItem[] }>(`${libraryFile(orgId, fileId)}/previewers`);

/** A view previewer's render of a library file. */
export const renderLibraryFilePreview = (
  orgId: string,
  fileId: string,
  p: { plugin: string; id: string },
  locale: UiLocale,
) =>
  apiFetch<{ view: UiView }>(
    `${libraryFile(orgId, fileId)}/previews/${enc(p.plugin)}/${enc(p.id)}?locale=${locale}`,
  );

/** A file of a skill version (`?version=&path=` of the skill file routes). */
const skillFileQuery = (version: number, path: string) =>
  new URLSearchParams({ version: String(version), path }).toString();
const skillFiles = (orgId: string, skillId: string) =>
  `/api/v1/orgs/${enc(orgId)}/skills/${enc(skillId)}/files`;

/** The extension previewers that take a skill file (`GET /skills/:id/files/previewers`). */
export const listSkillFilePreviewers = (
  orgId: string,
  skillId: string,
  version: number,
  path: string,
) =>
  apiFetch<{ previewers: FilePreviewerItem[] }>(
    `${skillFiles(orgId, skillId)}/previewers?${skillFileQuery(version, path)}`,
  );

/** A view previewer's render of a skill file (`GET /skills/:id/files/previews/:plugin/:id`). */
export const renderSkillFilePreview = (
  orgId: string,
  skillId: string,
  version: number,
  path: string,
  p: { plugin: string; id: string },
  locale: UiLocale,
) =>
  apiFetch<{ view: UiView }>(
    `${skillFiles(orgId, skillId)}/previews/${enc(p.plugin)}/${enc(p.id)}?${skillFileQuery(version, path)}&locale=${locale}`,
  );

export const getOrgFilePreviewers = (orgId: string) =>
  apiFetch<{ items: OrgFilePreviewer[] }>(`/api/v1/orgs/${enc(orgId)}/file-previewers`);

export const putOrgFilePreviewers = (
  orgId: string,
  items: { plugin: string; id: string; disabled: boolean }[],
) =>
  apiFetch<{ items: OrgFilePreviewer[] }>(`/api/v1/orgs/${enc(orgId)}/file-previewers`, {
    method: "PUT",
    body: JSON.stringify({ items }),
  });

/** A declared format, compared lower-case without a leading dot (`.PDF` = `pdf`). */
const extensionKey = (e: string) => e.trim().replace(/^\./, "").toLowerCase();
const mimeKey = (m: string) => (m.split(";")[0] ?? "").trim().toLowerCase();

/** Whether two MIME types name a common file: equal, or one is `type/*` over the other's type. */
function mimeOverlaps(a: string, b: string): boolean {
  if (a === b) return true;
  const [ta, sa] = a.split("/");
  const [tb, sb] = b.split("/");
  if (ta !== tb) return a === "*/*" || b === "*/*";
  return sa === "*" || sb === "*";
}

/** Whether two previewers declare a common format (a shared extension or an overlapping MIME). */
export function acceptsOverlap(
  a: { mimeTypes?: string[]; extensions?: string[] },
  b: { mimeTypes?: string[]; extensions?: string[] },
): boolean {
  const ea = new Set((a.extensions ?? []).map(extensionKey));
  if ((b.extensions ?? []).some((e) => ea.has(extensionKey(e)))) return true;
  const ma = (a.mimeTypes ?? []).map(mimeKey);
  return (b.mimeTypes ?? []).map(mimeKey).some((m) => ma.some((n) => mimeOverlaps(m, n)));
}

/**
 * The org's previewers grouped by format (provider list design 2026-12-10 §4.2): two previewers
 * are in one group when their declared formats overlap, closed transitively. Each group keeps the
 * stored order (the order only decides something between previewers that take the same file);
 * groups come in the order of their first previewer.
 */
export function formatGroups<T extends Pick<OrgFilePreviewer, "accepts">>(items: T[]): T[][] {
  const parent = items.map((_, i) => i);
  const root = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r] as number;
    return r;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (acceptsOverlap((items[i] as T).accepts, (items[j] as T).accepts)) {
        const a = root(i);
        const b = root(j);
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      }
    }
  }
  const groups = new Map<number, T[]>();
  items.forEach((item, i) => {
    const r = root(i);
    groups.set(r, [...(groups.get(r) ?? []), item]);
  });
  return [...groups.values()];
}

/**
 * Moves previewer `i` of `group` by `delta` within its group: it swaps places in the full stored
 * order with its neighbour in the group, so every other group's relative order stays as it is.
 * Returns the PUT body (the full list).
 */
export function reorderInGroup(
  items: OrgFilePreviewer[],
  group: Pick<OrgFilePreviewer, "plugin" | "id">[],
  i: number,
  delta: -1 | 1,
): { plugin: string; id: string; disabled: boolean }[] {
  const at = (p: Pick<OrgFilePreviewer, "plugin" | "id"> | undefined) =>
    p === undefined ? -1 : items.findIndex((x) => x.plugin === p.plugin && x.id === p.id);
  const from = at(group[i]);
  const to = at(group[i + delta]);
  const next = [...items];
  if (from >= 0 && to >= 0) {
    next[from] = items[to] as OrgFilePreviewer;
    next[to] = items[from] as OrgFilePreviewer;
  }
  return next.map((p) => ({ plugin: p.plugin, id: p.id, disabled: p.disabled }));
}

/** Extensions of files the built-in previewer shows (bitmaps, text and code, Markdown, CSV / TSV, HTML). */
const BUILTIN_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "xml",
  "yaml",
  "yml",
  "sql",
  "html",
  "htm",
  "log",
]);

/**
 * Whether the built-in previewer also takes some of these formats (`builtinPreview` in
 * `lib/files.ts`: bitmaps, text types, Markdown, CSV / TSV, HTML), so switching the extension
 * previewers off still leaves a preview.
 */
export function builtinTakes(accepts: { mimeTypes?: string[]; extensions?: string[] }): boolean {
  const mimes = (accepts.mimeTypes ?? []).map(mimeKey);
  if (
    mimes.some((m) => m === "text/*" || m === "image/*" || isTextArtifact(m) || isImageArtifact(m))
  )
    return true;
  return (accepts.extensions ?? []).some((e) => BUILTIN_EXTENSIONS.has(extensionKey(e)));
}

/** How many formats a previewer row names before "and N more". */
const FORMATS_SHOWN = 4;

/**
 * A previewer's formats for its row: its extensions with the dot (`.ts .tsx .py .json`), else its
 * MIME types, the first four, and the full count when there are more.
 */
export function formatList(accepts: { mimeTypes?: string[]; extensions?: string[] }): {
  list: string;
  count: number;
  more: boolean;
} {
  const extensions = [...new Set((accepts.extensions ?? []).map(extensionKey))].map((e) => `.${e}`);
  const all =
    extensions.length > 0 ? extensions : [...new Set((accepts.mimeTypes ?? []).map(mimeKey))];
  return {
    list: all.slice(0, FORMATS_SHOWN).join(" "),
    count: all.length,
    more: all.length > FORMATS_SHOWN,
  };
}
