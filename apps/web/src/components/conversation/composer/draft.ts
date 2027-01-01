import type {
  AttachmentStripItem,
  ComposerSegment,
  ComposerTokenData,
  ComposerTokenKind,
} from "@capybara-hq/design";
import type { useTranslations } from "next-intl";
import { ApiClientError } from "../../../lib/api";
import type { ConnectorPrompt } from "../../../lib/connectors";
import {
  MAX_CONVERSATION_REFS,
  type MessageInput,
  type MessageToken,
  TOKEN_MARKER,
} from "../../../lib/conversations";
import type { LibraryFileView } from "../../../lib/library-files";
import type { InvocableSkill, InvocableSource } from "../../../lib/skills";
import { fileContentType } from "../../../lib/uploads";
import type { DraftFile, useDraftFiles } from "../../use-draft-files";
import { MAX_PROJECT_FILES } from "../ProjectFilesPicker";

/** At most this many tokens per message (kernel `MAX_TOKENS`). */
export const MAX_TOKENS = 20;

/** The per-kind token caps (kernel: connectors, resources, project files, conversations). */
export const MAX_OF_KIND: Partial<Record<ComposerTokenKind, number>> = {
  connector: 3,
  resource: 5,
  projectFile: MAX_PROJECT_FILES,
  conversation: MAX_CONVERSATION_REFS,
};

/** At most this many connector rows in the `@` menu's first level (composer inline tokens §4). */
export const CONNECTOR_ROWS = 6;

/** At most this many resource rows in a connector's second level. */
export const MAX_RESOURCE_ROWS = 50;

/** The `/` menu's skill headings, in order (project root §4.6). */
export const SKILL_SOURCES: readonly InvocableSource[] = ["project", "agent", "platform", "plugin"];

/** The composer's text box (the editor's content editable). */
export const COMPOSER_INPUT = '[data-part="composer-input"]';

export type ChatTranslator = ReturnType<typeof useTranslations<"chat">>;
export type ErrorTranslator = ReturnType<typeof useTranslations<"errors">>;
export type DraftFilesController = ReturnType<typeof useDraftFiles>;

/**
 * `clientMessageId`: `crypto.randomUUID` only exists in secure contexts (HTTPS / localhost);
 * elsewhere the same randomness from `getRandomValues`.
 */
export function newClientMessageId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A token of the draft (a segment that is not text). */
export const isToken = (s: ComposerSegment): s is ComposerTokenData => typeof s !== "string";

/** Joins adjacent text runs and drops empty ones, so equal drafts have one shape. */
export function normalize(segments: readonly ComposerSegment[]): ComposerSegment[] {
  const out: ComposerSegment[] = [];
  for (const s of segments) {
    if (typeof s === "string") {
      if (s === "") continue;
      const last = out[out.length - 1];
      if (typeof last === "string") out[out.length - 1] = last + s;
      else out.push(s);
    } else out.push(s);
  }
  return out;
}

/** The distinct entities the draft's tokens name (of `kind`, or of every kind but the skill). */
export function distinctTokens(
  segments: readonly ComposerSegment[],
  kind?: ComposerTokenKind,
): number {
  return new Set(
    segments.flatMap((s) =>
      isToken(s) && s.kind !== "skill" && (kind === undefined || s.kind === kind)
        ? [`${s.kind}:${s.id}`]
        : [],
    ),
  ).size;
}

/** The draft's tokens as the send body counts them: every occurrence but the skill's. */
export const tokenCount = (segments: readonly ComposerSegment[]): number =>
  segments.filter((s) => isToken(s) && s.kind !== "skill").length;

/** The draft holds no text (whitespace aside) and no token. */
export const blank = (segments: readonly ComposerSegment[]) =>
  segments.every((s) => typeof s === "string" && s.trim() === "");

/**
 * A draft's identity (composer inline tokens spec §2 "Draft identity"): its text and each token's
 * `(kind, id)` in order, the uploads' ids and the skill invoked. Moving a token, adding one or
 * editing text makes a new message (a new `clientMessageId`); a label fetched later or a refusal
 * mark does not.
 */
export function draftKey(
  segments: readonly ComposerSegment[],
  uploads: readonly string[],
  skill: string | undefined,
): string {
  return JSON.stringify([
    normalize(segments).map((s) => (typeof s === "string" ? s : [s.kind, s.id])),
    uploads,
    skill ?? null,
  ]);
}

/** A resource token's id: `<connectorId>:<uri>` (a connector id is a UUID, it holds no colon). */
export const resourceId = (connectorId: string, uri: string) => `${connectorId}:${uri}`;

/** The name a picked skill is invoked by: `<plugin>:<name>` for a plugin's skill. */
export const invokeName = (s: InvocableSkill) => (s.plugin ? `${s.plugin}:${s.name}` : s.name);

/** A slash command: `/<connector slug>:<prompt name>`. */
export const promptCommand = (p: Pick<ConnectorPrompt, "connectorSlug" | "name">) =>
  `/${p.connectorSlug}:${p.name}`;

/** The send body's token for one draft token (a skill token is the `skill` field, not a token). */
function messageToken(t: ComposerTokenData): MessageToken | null {
  switch (t.kind) {
    case "connector":
      return { type: "connector", connectorId: t.id };
    case "resource": {
      const at = t.id.indexOf(":");
      return at < 0
        ? null
        : { type: "resource", connectorId: t.id.slice(0, at), uri: t.id.slice(at + 1) };
    }
    case "file":
      return { type: "file", id: t.id };
    case "projectFile":
      return { type: "projectFile", path: t.id };
    case "conversation":
      return { type: "conversation", id: t.id };
    default:
      return null;
  }
}

/** Removes the token marker from typed text (the editor never lets one in; a guard). */
const withoutMarkers = (s: string) => s.split(TOKEN_MARKER).join("");

function trimTrailingSeam(text: string, shown: ComposerSegment[]): string {
  const trimmed = text.replace(/\s+$/, "");
  if (trimmed === text) return text;
  const last = shown[shown.length - 1];
  if (typeof last === "string") {
    const cut = last.replace(/\s+$/, "");
    if (cut === "") shown.pop();
    else shown[shown.length - 1] = cut;
  }
  return trimmed;
}

function trimShownEdges(text: string, shown: ComposerSegment[]): void {
  const lead = text.length - text.trimStart().length;
  const tail = text.length - text.trimEnd().length;
  const first = shown[0];
  if (lead > 0 && typeof first === "string") {
    const cut = first.trimStart();
    if (cut === "") shown.shift();
    else shown[0] = cut;
  }
  const last = shown[shown.length - 1];
  if (tail > 0 && typeof last === "string") {
    const cut = last.trimEnd();
    if (cut === "") shown.pop();
    else shown[shown.length - 1] = cut;
  }
}

/**
 * What a draft sends (composer inline tokens spec §3.1): `text` with one U+FFFC per token, the
 * `tokens` in order, and the skill token's name, which leaves the text with the whitespace at its
 * seam collapsed to one space (or none at an edge); `shown` is the same sentence as segments, for
 * the pending bubble (the skill chip draws apart). The text is trimmed.
 */
export function composerMessageParts(segments: readonly ComposerSegment[]): {
  text: string;
  tokens: MessageToken[];
  skill?: string;
  shown: ComposerSegment[];
} {
  let text = "";
  const tokens: MessageToken[] = [];
  const shown: ComposerSegment[] = [];
  let skill: string | undefined;
  let seam = false;
  const put = (piece: string, token?: ComposerTokenData) => {
    if (seam) {
      if (text !== "") {
        text += " ";
        shown.push(" ");
      }
      seam = false;
    }
    text += piece;
    shown.push(
      token
        ? {
            kind: token.kind,
            id: token.id,
            label: token.label,
            ...(token.icon ? { icon: token.icon } : {}),
          }
        : piece,
    );
  };
  for (const s of normalize(segments)) {
    if (typeof s === "string") {
      let clean = withoutMarkers(s);
      if (seam) clean = clean.replace(/^\s+/, "");
      if (clean !== "") put(clean);
      continue;
    }
    if (s.kind === "skill") {
      skill ??= s.id;
      // the text before the skill gives up its trailing whitespace at the seam
      text = trimTrailingSeam(text, shown);
      seam = true;
      continue;
    }
    const token = messageToken(s);
    if (token === null) continue;
    tokens.push(token);
    put(TOKEN_MARKER, s);
  }
  // trimmed as the kernel stores it; the shown sentence loses the same edges
  trimShownEdges(text, shown);
  return { text: text.trim(), tokens, ...(skill !== undefined ? { skill } : {}), shown };
}

/** Nothing to send: no text, token, skill or upload (a lone "/" is the menu's trigger). */
export function isDraftEmpty(
  parts: ReturnType<typeof composerMessageParts>,
  filesCount: number,
): boolean {
  return (
    parts.skill === undefined &&
    parts.tokens.length === 0 &&
    (parts.text === "" || parts.text === "/") &&
    (filesCount === 0 || parts.text === "/")
  );
}

/**
 * The sentence after a typed `/name ` (an invocation's arguments): its first `cut` characters,
 * which are the command, leave the first text run.
 */
export function dropCommand(shown: readonly ComposerSegment[], cut: number): ComposerSegment[] {
  const [first, ...rest] = shown;
  if (typeof first !== "string") return [...shown];
  const kept = first.slice(cut).trimStart();
  return kept === "" ? rest : [kept, ...rest];
}

/**
 * A project-relative path as the kernel normalizes it (`./a//b/` -> `a/b`, `..` resolved), so a
 * refusal's path matches the token it came from.
 */
function normalizeProjectPath(path: string): string {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

/**
 * A token a send was refused for (composer inline tokens spec §3.4), by `(kind, id)`, with the
 * refusal's code and its `reason` detail (the copy is `errors.<code>[.<reason>]`).
 */
export type RefusedToken = { kind: ComposerTokenKind; id: string; code: string; reason?: string };

const detailsOf = (e: ApiClientError) =>
  e.rawDetails.map((d) =>
    typeof d === "object" && d !== null ? (d as Record<string, unknown>) : {},
  );
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

type RefusalMatcher = {
  kind: ComposerTokenKind;
  match(id: string): boolean;
  reason?: string;
};

function matchProjectFileRefusal(
  d: Record<string, unknown>,
  reason: string | undefined,
  extra: { reason?: string },
): RefusalMatcher[] {
  if (reason === "no_project") {
    // no project to reference files in: every project file token
    return [{ kind: "projectFile", match: () => true, ...extra }];
  }
  const path = str(d.path);
  if (path === undefined) return [];
  // a path clipped in the details ("…" at the end) matches by its prefix
  const cut = path.endsWith("…");
  const want = normalizeProjectPath(cut ? path.slice(0, -1) : path);
  return [
    {
      kind: "projectFile",
      match: (x) =>
        cut ? normalizeProjectPath(x).startsWith(want) : normalizeProjectPath(x) === want,
      ...extra,
    },
  ];
}

function matchConnectorResourceRefusal(code: string, d: Record<string, unknown>): RefusalMatcher[] {
  // a connector's resources the agent cannot read, or a connector gone: its resource
  // tokens (the one URI when named), and for a gone one its connector tokens too
  const id = str(d.connectorId);
  const uri = str(d.uri);
  if (id === undefined) return [];
  const out: RefusalMatcher[] = [
    {
      kind: "resource",
      match: (x) => (uri !== undefined ? x === resourceId(id, uri) : x.startsWith(`${id}:`)),
    },
  ];
  if (code === "connector.not_found" && uri === undefined) {
    out.push({ kind: "connector", match: (x) => x === id });
  }
  return out;
}

function matchRefusalDetail(code: string, d: Record<string, unknown>): RefusalMatcher[] {
  const reason = str(d.reason);
  const extra = reason !== undefined ? { reason } : {};
  switch (code) {
    case "conversation.connector_unavailable": {
      const id = str(d.connectorId);
      return id !== undefined ? [{ kind: "connector", match: (x) => x === id, ...extra }] : [];
    }
    case "connector.resources_disabled":
    case "connector.not_found":
      return matchConnectorResourceRefusal(code, d);
    case "connector.resource_unreadable": {
      const id = str(d.connectorId);
      const uri = str(d.uri);
      return id !== undefined && uri !== undefined
        ? [{ kind: "resource", match: (x) => x === resourceId(id, uri), ...extra }]
        : [];
    }
    case "conversation.project_file_unavailable":
    case "device.path_outside_project":
      return matchProjectFileRefusal(d, reason, extra);
    case "conversation.reference_unavailable":
    case "conversation.reference_self": {
      const id = str(d.id);
      return id !== undefined ? [{ kind: "conversation", match: (x) => x === id, ...extra }] : [];
    }
    default: {
      const id = str(d.fileId);
      return code.startsWith("file.") && id !== undefined
        ? [{ kind: "file", match: (x) => x === id, ...extra }]
        : [];
    }
  }
}

/**
 * The draft's tokens a refusal names, in draft order: a connector the agent cannot use
 * (`conversation.connector_unavailable`), a resource with nothing to read
 * (`connector.resource_unreadable`), a connector's resources the agent cannot read or a connector
 * gone (`connector.resources_disabled`, `connector.not_found` naming its `connectorId`), a project file not in the project
 * (`conversation.project_file_unavailable`, `device.path_outside_project`), a conversation that
 * cannot be referenced (`conversation.reference_unavailable`, `conversation.reference_self`), a
 * library file that is gone or not ready (`file.*` naming its `fileId`). None for another error.
 */
export function refusedTokens(e: unknown, segments: readonly ComposerSegment[]): RefusedToken[] {
  if (!(e instanceof ApiClientError)) return [];
  const named = detailsOf(e).flatMap((d) => matchRefusalDetail(e.code, d));
  const out: RefusedToken[] = [];
  for (const t of segments) {
    if (!isToken(t) || out.some((r) => r.kind === t.kind && r.id === t.id)) continue;
    const hit = named.find((n) => n.kind === t.kind && n.match(t.id));
    if (hit)
      out.push({
        kind: t.kind,
        id: t.id,
        code: e.code,
        ...(hit.reason !== undefined ? { reason: hit.reason } : {}),
      });
  }
  return out;
}

/** The draft without the tokens `drop` names, the space each one stood between kept once. */
export function withoutTokens(
  segments: readonly ComposerSegment[],
  drop: (t: ComposerTokenData) => boolean,
): ComposerSegment[] {
  const out: ComposerSegment[] = [];
  let gap = false;
  for (const s of segments) {
    if (isToken(s) && drop(s)) {
      const last = out[out.length - 1];
      gap = gap || last === undefined || (typeof last === "string" && /\s$/.test(last));
      continue;
    }
    out.push(gap && typeof s === "string" ? s.replace(/^[ \t]/, "") : s);
    gap = false;
  }
  return normalize(out);
}

/** What the composer sends: the message without the switch (the caller adds model / effort). */
export type ComposerMessage = Pick<
  MessageInput,
  "text" | "clientMessageId" | "tokens" | "files" | "skill" | "expectedLocalModeRevision"
> & {
  /**
   * What a pending bubble shows until the log has the message (never sent): the skill's chip
   * label, the sentence with its tokens and the uploads' names.
   */
  display?: {
    skill?: string;
    /** The sentence as text runs and tokens (absent: `text` has no tokens). */
    segments?: ComposerSegment[];
    /** `type`: the file's type badge, as the thread's chip shows it. */
    files: { name: string; kind: "image" | "file"; type?: string }[];
  };
  /**
   * The draft as it was sent, for a view that outlives this composer (the new conversation's
   * layout switch remounts it): a failed send gives it to the next composer's `initialDraft`.
   */
  draft?: ComposerDraft;
};

/**
 * A composer's draft handed from one composer to the next (composer inline tokens spec §2
 * "Drafts"): the text and tokens (`segments`, the skill token among them), the invoked skill as
 * listed, the uploads, the draft's id, and the tokens the failed send was refused for.
 */
export type ComposerDraft = {
  segments: ComposerSegment[];
  skill: InvocableSkill | null;
  files: DraftFile[];
  /** The draft's `clientMessageId`, kept for the retry (the kernel dedupes it). */
  id?: { key: string; id: string };
  /** Tokens the failed send was refused for (marked, with the Remove line). */
  refused?: RefusedToken[];
};

/** What a page may do to its composer from outside. */
export type ComposerControl = {
  /** Preserve edits made in the temporary composer while a conversation is being created. */
  snapshot?(): ComposerDraft;
  /**
   * Replaces the draft with `text` and focuses the input (not on a touch device: the keyboard
   * would pop up). The draft it replaced is one undo step.
   */
  fill(text: string): void;
  /** A follow-up always needs review. Preserve existing text, tokens and attachments. */
  prepareFollowUp(text: string): boolean;
  confirmIfDraft(id: string, name: string): boolean;
  /** Focuses the input (a new conversation's agent was picked). */
  focus(): void;
  /** Adds existing library references to the ready attachment strip. */
  addLibraryFiles(files: readonly LibraryFileView[]): void;
};

/** Resolves the listed skill matching the draft's skill token, if any. */
export function resolveCurrentSkill(
  skillToken: ComposerTokenData | undefined,
  pickedSkill: InvocableSkill | null,
  skills: readonly InvocableSkill[] | undefined,
): InvocableSkill | null {
  if (skillToken === undefined) return null;
  if (pickedSkill !== null && invokeName(pickedSkill) === skillToken.id) return pickedSkill;
  return (skills ?? []).find((s) => invokeName(s) === skillToken.id) ?? null;
}

/** A refusal's line for its token: the error's own copy (`errors.<code>[.<reason>]`). */
export function refusalCopy(r: RefusedToken, te: ErrorTranslator): string {
  if (!te.has(r.code)) return te("unknown");
  const copy: unknown = te.raw(r.code);
  if (typeof copy === "string") return te(r.code);
  const entries = (copy ?? {}) as Record<string, unknown>;
  if (r.reason !== undefined && typeof entries[r.reason] === "string")
    return te(`${r.code}.${r.reason}`);
  return typeof entries.default === "string" ? te(`${r.code}.default`) : te("unknown");
}

/** Applies refusal marks for tokens still present in the draft. */
export function applyRefusalMarks(
  segments: readonly ComposerSegment[],
  refused: readonly RefusedToken[],
  te: ErrorTranslator,
): {
  refusalOf: (x: ComposerTokenData) => RefusedToken | undefined;
  shownSegments: ComposerSegment[];
  refusedCount: number;
  firstRefused: ComposerTokenData | undefined;
} {
  const marked = segments.filter(isToken);
  const refusedNow = refused.filter((r) => marked.some((x) => x.kind === r.kind && x.id === r.id));
  const refusalOf = (x: ComposerTokenData) =>
    refusedNow.find((r) => r.kind === x.kind && r.id === x.id);
  const shownSegments = segments.map((s): ComposerSegment => {
    if (!isToken(s)) return s;
    const { state: _state, reason: _reason, ...plain } = s;
    const r = refusalOf(s);
    return r === undefined ? plain : { ...plain, state: "refused", reason: refusalCopy(r, te) };
  });
  const refusedCount = new Set(refusedNow.map((r) => `${r.kind}:${r.id}`)).size;
  const firstRefused = shownSegments.find(
    (s): s is ComposerTokenData => isToken(s) && s.state === "refused",
  );
  return { refusalOf, shownSegments, refusedCount, firstRefused };
}

/** Builds attachment strip items from draft files and their object-URL previews. */
export function buildAttachmentStripItems(
  files: readonly DraftFile[],
  previews: ReadonlyMap<string, string>,
  drafts: DraftFilesController,
): AttachmentStripItem[] {
  return files.map((f): AttachmentStripItem => {
    const type = f.file ? fileContentType(f.file) : (f.contentType ?? "");
    const src = previews.get(f.key);
    return {
      id: f.key,
      // a library image has no local preview: it shows as a file with its type mark
      kind: type.startsWith("image/") && f.status !== "error" && !f.library ? "image" : "file",
      name: f.name,
      contentType: type,
      size: f.size,
      ...(src !== undefined ? { src } : {}),
      ...(f.status === "uploading" ? { progress: f.progress } : {}),
      ...(f.status === "error" ? { error: drafts.errorText(f) } : {}),
      ...(drafts.canRetry(f) ? { onRetry: () => drafts.retry(f.key) } : {}),
      onRemove: () => drafts.remove(f.key),
    };
  });
}

/** Resolves the composer status hint line from the current run / wait state. */
export function resolveComposerHint(
  waiting: "skip" | "hold" | null | undefined,
  running: boolean,
  t: ChatTranslator,
): string | undefined {
  if (waiting === "skip") return t("waitingSkipHint");
  if (waiting === "hold") return t("waitingHint");
  if (running) return t("runningHint");
  return undefined;
}
