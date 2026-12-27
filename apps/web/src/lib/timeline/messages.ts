import type { ComposerSegment } from "@capybara-hq/design";
import type { ContentBlock, ConversationEvent, InlineEntry, MessageToken } from "../conversations";
import { refId, TOKEN_MARKER } from "../conversations";
import { joinText } from "./helpers";
import type { MessageFile } from "./types";

type UserMessagePayload = Extract<ConversationEvent, { type: "user_message" }>["payload"];

const FILE_LINE = /^\[file: [^\n]*\]$/;

const isFileBlock = (b: ContentBlock | undefined): boolean =>
  b?.type === "image" || b?.type === "document" || b?.type === "file";

/**
 * The content without the kernel's `[file: <name>]` lines (composer inline tokens spec §3.3): a
 * text block of that form right before a file's block names the file for the model, so the bubble,
 * which draws the file as a card, never shows it (an upload-only message then has no text). Older
 * messages have no such lines and keep their text.
 */
function withoutFileLines(content: readonly ContentBlock[]): ContentBlock[] {
  return content.filter(
    (b, i) => !(b.type === "text" && FILE_LINE.test(b.text) && isFileBlock(content[i + 1])),
  );
}

/** user_message image / document / file reference blocks (`base64` never reaches the log). */
export function messageFiles(content: ContentBlock[]): MessageFile[] {
  return content.flatMap((b): MessageFile[] =>
    (b.type === "image" || b.type === "document" || b.type === "file") && b.source.kind === "ref"
      ? [
          {
            attachmentId: refId(b.source),
            kind: b.type,
            mediaType: b.mediaType,
            name: b.name ?? refId(b.source),
            ...(b.size !== undefined ? { size: b.size } : {}),
          },
        ]
      : [],
  );
}

/**
 * The text a person typed. With inline tokens, `@` resources, project files or referenced
 * conversations only `content[0]` (the referenced blocks after it are the model's, drawn as tokens
 * or chips), and none when `content[0]` is the `[file: <name>]` line of a file block after it (an
 * upload-only message). Older messages (text, then bare file blocks) keep their text.
 */
export function personText(payload: UserMessagePayload): string {
  const referenced =
    (payload.attachments?.length ?? 0) > 0 ||
    (payload.projectFiles?.length ?? 0) > 0 ||
    (payload.conversationRefs?.length ?? 0) > 0 ||
    (payload.inline?.length ?? 0) > 0;
  const content = withoutFileLines(payload.content);
  return referenced ? joinText(content.slice(0, 1), "text") : joinText(content, "text");
}

export const userText = (e: Extract<ConversationEvent, { type: "user_message" }>): string =>
  personText(e.payload);

/** A logged token's id as the composer names it: a resource is `<connectorId>:<uri>`. */
function inlineTokenId(entry: InlineEntry): string {
  const ref = entry.ref;
  if ("fileId" in ref) return ref.fileId;
  if ("path" in ref) return ref.path;
  if ("id" in ref) return ref.id;
  return ref.uri !== undefined ? `${ref.connectorId}:${ref.uri}` : ref.connectorId;
}

/** A logged token as the send body names it. */
function inlineToken(entry: InlineEntry): MessageToken | null {
  const ref = entry.ref;
  switch (entry.kind) {
    case "connector":
      return "connectorId" in ref ? { type: "connector", connectorId: ref.connectorId } : null;
    case "resource":
      return "connectorId" in ref && ref.uri !== undefined
        ? { type: "resource", connectorId: ref.connectorId, uri: ref.uri }
        : null;
    case "file":
      return "fileId" in ref ? { type: "file", id: ref.fileId } : null;
    case "projectFile":
      return "path" in ref ? { type: "projectFile", path: ref.path } : null;
    case "conversation":
      return "id" in ref ? { type: "conversation", id: ref.id } : null;
  }
}

/** The entries that point inside `base`, in text order, without overlaps. */
function placedEntries(base: string, inline: readonly InlineEntry[]): InlineEntry[] {
  const out: InlineEntry[] = [];
  let at = 0;
  for (const e of [...inline].sort((a, b) => a.start - b.start)) {
    if (e.start < at || e.end <= e.start || e.end > base.length) continue;
    out.push(e);
    at = e.end;
  }
  return out;
}

/**
 * A message's text runs and tokens (composer inline tokens spec §3.5): each `inline` entry's
 * placeholder in `base` (`content[0]`, or an invocation's arguments) becomes its token, labelled
 * as logged. A file token's lead is its type mark from the name; a connector or resource token's
 * is its connector's icon (`connectorIcon`, from the logged connector id) over its initial, as in
 * the composer.
 */
export function inlineSegments(
  base: string,
  inline: readonly InlineEntry[],
  connectorIcon?: (connectorId: string) => string,
): ComposerSegment[] {
  const out: ComposerSegment[] = [];
  let at = 0;
  for (const e of placedEntries(base, inline)) {
    if (e.start > at) out.push(base.slice(at, e.start));
    const ref = e.ref;
    const connectorId =
      (e.kind === "connector" || e.kind === "resource") && "connectorId" in ref
        ? ref.connectorId
        : undefined;
    out.push({
      kind: e.kind,
      id: inlineTokenId(e),
      label: e.label,
      ...(connectorId !== undefined
        ? {
            icon: {
              initial: e.label,
              ...(connectorIcon ? { src: connectorIcon(connectorId) } : {}),
            },
          }
        : {}),
    });
    at = e.end;
  }
  if (at < base.length) out.push(base.slice(at));
  return out;
}

/** `base` with each placeholder back to its U+FFFC, and the tokens in order (what Retry sends). */
export function inlineRetry(
  base: string,
  inline: readonly InlineEntry[],
): { text: string; tokens: MessageToken[] } {
  // a literal U+FFFC in the text (an older message's) would count as a token's marker
  const run = (from: number, to: number) => base.slice(from, to).split(TOKEN_MARKER).join("");
  let text = "";
  const tokens: MessageToken[] = [];
  let at = 0;
  for (const e of placedEntries(base, inline)) {
    const token = inlineToken(e);
    if (token === null) continue;
    text += run(at, e.start) + TOKEN_MARKER;
    tokens.push(token);
    at = e.end;
  }
  return { text: text + run(at, base.length), tokens };
}

/** The file ids a message names through file tokens (drawn inline, never as cards). */
export const fileTokenIds = (inline: readonly InlineEntry[] | undefined): Set<string> =>
  new Set(
    (inline ?? []).flatMap((e) => (e.kind === "file" && "fileId" in e.ref ? [e.ref.fileId] : [])),
  );
