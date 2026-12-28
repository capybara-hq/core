/**
 * The setup guide renderer (spec `2026-11-09-setup-guides-v2-design.md` §6, §7). It parses first
 * and substitutes into the tree, so a value never becomes Markdown syntax: section selection and
 * check markers (scanner), each known variable with a value as a private-use sentinel, a CommonMark +
 * GFM parse, substitution per node type (§6.2), sanitizing (§7.1), then cutting into blocks; prose
 * blocks are serialized back with `mdast-util-to-markdown`, which escapes text. Deterministic.
 */
import type { Link, Nodes, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import { gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import {
  SETUP_GUIDE_LIMITS,
  SETUP_GUIDE_PLACE_INFO,
  type SetupGuideAudience,
  type SetupGuidePlace,
  type SetupGuideVariableType,
} from "./setup-guide.js";
import {
  checkMarkerIndex,
  fenceTitle,
  lineSelected,
  nodeText,
  normalizeGuideSource,
  parseGuideMarkdown,
  preparedGuideText,
  revertSentinels,
  SETUP_GUIDE_VARIABLE_RE,
  scanGuide,
} from "./setup-guide-parse.js";

/** A block of a rendered guide: sanitized Markdown, a code block or a check row. */
export type SetupGuideBlock =
  | { kind: "markdown"; text: string }
  | { kind: "code"; language: string; title: string | null; text: string }
  | { kind: "check"; id: string; label: string };

/** A guide document rendered for one mode, audience and set of values. */
export interface RenderedSetupGuideDoc {
  title: string;
  /** The modes the document's sections use, in the place's order (empty: no mode switch). */
  modes: string[];
  /** The audiences the document has sections for, in the place's order. */
  audiences: SetupGuideAudience[];
  blocks: SetupGuideBlock[];
  /** The check rows, in document order. */
  checks: { id: string; label: string; source: "plugin" | "kernel" }[];
  /** Known variables without a value that the rendered text uses, in the place's order. */
  unresolved: string[];
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is replaced
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** What `JSON.stringify` leaves raw but a YAML parser may refuse or read as a line break. */
const JSON_RAW_RE = /[\u007f-\u009f\u2028\u2029]/g;
/** U+2060 WORD JOINER: invisible, and breaks a GFM autolink literal where it stands. */
const WORD_JOINER = "\u2060";
/** Whether GFM could link `text`: a URL start, or a word like `a@b.c`, looked at word by word. */
function autolinkable(text: string): boolean {
  if (/https?:\/\/|www\./i.test(text)) return true;
  return text.split(/\s/).some((word) => {
    const at = word.indexOf("@", 1);
    return at > 0 && word.lastIndexOf(".", word.length - 2) >= at + 2;
  });
}
const QUOTING_LANGUAGES = new Set(["yaml", "yml", "json"]);

interface Entry {
  name: string;
  value: string;
  type: SetupGuideVariableType;
}

const clean = (s: string) => s.replace(CONTROL_RE, " ");

/** A value as the inside of a JSON / YAML double-quoted string. */
const quoted = (s: string) =>
  JSON.stringify(s)
    .slice(1, -1)
    .replace(JSON_RAW_RE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * Text no GFM parser links (spec §7.1): a word joiner after the colon of `scheme://`, inside `www.`
 * and before `@`, the three places where a GFM autolink literal (URL, `www.` domain, email) starts.
 * Applied to every text node outside a link before serializing, so a name such as
 * `https://evil.example` stays text when the web parses the Markdown again, whoever consumes it.
 */
const breakAutolinks = (s: string) =>
  s
    .replace(/:(?=\/)/g, `:${WORD_JOINER}`)
    .replace(/(www)\./gi, `$1${WORD_JOINER}.`)
    .replace(/@/g, `${WORD_JOINER}@`);

/** Merges adjacent text nodes and breaks autolinks in every text node outside a link. */
function unlinkText(node: Nodes): void {
  if (node.type === "link" || !("children" in node)) return;
  const children = node.children as Nodes[];
  for (let i = children.length - 1; i > 0; i--) {
    const a = children[i - 1];
    const b = children[i];
    if (a?.type === "text" && b?.type === "text") {
      a.value += b.value;
      children.splice(i, 1);
    }
  }
  for (const c of children) {
    if (c.type === "text") c.value = breakAutolinks(c.value);
    else unlinkText(c);
  }
}

function httpUrl(url: string, allowHttp: boolean): boolean {
  if (!(allowHttp ? /^https?:\/\//i : /^https:\/\//i).test(url)) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

interface RenderState {
  entries: readonly Entry[];
  definitions: ReadonlyMap<string, string>;
  revert: (s: string) => string;
}

function substTextNode(
  entries: readonly Entry[],
  value: string,
  inLink: boolean,
): PhrasingContent[] {
  const out: PhrasingContent[] = [];
  const push = (s: string) => {
    if (s === "") return;
    const last = out.at(-1);
    if (last?.type === "text") last.value += s;
    else out.push({ type: "text", value: s });
  };
  let at = 0;
  for (const m of value.matchAll(/<(\d+)>|(\d+)/g)) {
    push(value.slice(at, m.index));
    at = m.index + m[0].length;
    const e = entries[Number(m[1] ?? m[2])];
    if (e === undefined) continue;
    if (!inLink && e.type === "url" && httpUrl(e.value, true)) {
      // a url variable in prose is an explicit link: the text around it never re-parses into one
      out.push({
        type: "link",
        url: e.value,
        children: [{ type: "text", value: clean(e.value) }],
      });
    } else if (m[1] !== undefined) {
      push(`<${clean(e.value)}>`);
    } else {
      push(clean(e.value));
    }
  }
  push(value.slice(at));
  return out;
}

function substCodeValue(entries: readonly Entry[], value: string, lang: string): string {
  return value.replace(/(\d+)/g, (whole, n: string) => {
    const e = entries[Number(n)];
    if (e === undefined) return whole;
    return QUOTING_LANGUAGES.has(lang) ? quoted(e.value) : clean(e.value);
  });
}

function substInlineValue(entries: readonly Entry[], value: string): string {
  return value.replace(/\uE000(\d+)\uE001/g, (whole, n: string) => {
    const e = entries[Number(n)];
    return e === undefined ? whole : clean(e.value);
  });
}

function finishLinkNode(
  state: RenderState,
  url: string,
  children: PhrasingContent[],
): PhrasingContent[] {
  let href: string | null = null;
  const m = /^(?:|%EE%80%80)(\d+)(?:|%EE%80%81)/i.exec(url);
  const rest = m === null ? url : url.slice(m[0].length);
  const restHasSentinel = state.revert(rest) !== rest;
  if (m !== null) {
    const e = state.entries[Number(m[1])];
    if (e !== undefined && e.type === "url" && !restHasSentinel && httpUrl(e.value + rest, true)) {
      href = e.value + rest;
    }
  } else if (!restHasSentinel && httpUrl(url, false)) {
    href = url;
  }
  if (href === null) {
    // a refused link renders as its text; text the web's GFM parser would link again
    // (an autolink's URL, `www.`, an email address) renders as inline code instead
    const t = children.map((c) => nodeText(c)).join("");
    return autolinkable(t) ? [{ type: "inlineCode", value: clean(t) }] : children;
  }
  const link: Link = { type: "link", url: href, children };
  return [link];
}

function transformImageNode(
  state: RenderState,
  node: Extract<Nodes, { type: "image" | "imageReference" }>,
  flow: boolean,
  inLink: boolean,
): RootContent[] {
  const alt = state.revert(node.alt ?? "");
  const url = node.type === "image" ? node.url : (state.definitions.get(node.identifier) ?? "");
  const altText: PhrasingContent[] = alt === "" ? [] : [{ type: "text", value: clean(alt) }];
  const out =
    !inLink && state.revert(url) === url && httpUrl(url, false)
      ? [
          {
            type: "link",
            url,
            children: altText.length > 0 ? altText : [{ type: "text", value: url }],
          } satisfies Link,
        ]
      : altText;
  return flow && out.length > 0 ? [{ type: "paragraph", children: out }] : out;
}

function transformGuideNode(
  state: RenderState,
  node: Nodes,
  depth: number,
  flow: boolean,
  inLink: boolean,
): RootContent[] {
  const asText = (value: string): RootContent[] => {
    const t = substTextNode(state.entries, value, true);
    if (t.length === 0) return [];
    return flow ? [{ type: "paragraph", children: t } satisfies Paragraph] : t;
  };
  if (depth > SETUP_GUIDE_LIMITS.depth) return asText(nodeText(node));
  const phrasing = (nodes: readonly Nodes[], nextInLink: boolean): PhrasingContent[] =>
    nodes.flatMap(
      (c) => transformGuideNode(state, c, depth + 1, false, nextInLink) as PhrasingContent[],
    );
  const flowChildren = (nodes: readonly Nodes[]): RootContent[] =>
    nodes.flatMap((c) => transformGuideNode(state, c, depth + 1, true, false));
  switch (node.type) {
    case "text":
      return substTextNode(state.entries, node.value, inLink);
    case "html":
      return asText(node.value);
    case "inlineCode":
      return [{ type: "inlineCode", value: substInlineValue(state.entries, node.value) }];
    case "code": {
      const lang = state.revert(node.lang ?? "");
      return [
        {
          type: "code",
          lang: lang === "" ? null : lang,
          meta: node.meta === null || node.meta === undefined ? null : state.revert(node.meta),
          value: substCodeValue(state.entries, node.value, lang.toLowerCase()),
        },
      ];
    }
    case "link": {
      const children = phrasing(node.children, true);
      return inLink ? children : finishLinkNode(state, node.url, children);
    }
    case "linkReference": {
      const children = phrasing(node.children, true);
      return inLink
        ? children
        : finishLinkNode(state, state.definitions.get(node.identifier) ?? "", children);
    }
    case "image":
    case "imageReference":
      return transformImageNode(state, node, flow, inLink);
    case "definition":
    case "footnoteDefinition":
    case "footnoteReference":
      return [];
    case "heading":
      return [
        {
          type: "heading",
          depth: Math.min(Math.max(node.depth, 2), 4) as 2 | 3 | 4,
          children: phrasing(node.children, inLink),
        },
      ];
    case "paragraph":
    case "emphasis":
    case "strong":
    case "delete":
    case "tableCell":
      return [{ type: node.type, children: phrasing(node.children, inLink) } as RootContent];
    case "blockquote":
      return [{ type: "blockquote", children: flowChildren(node.children) as never }];
    case "listItem":
      return [
        {
          type: "listItem",
          spread: node.spread ?? false,
          checked: node.checked ?? null,
          children: flowChildren(node.children) as never,
        },
      ];
    case "list":
      return [
        {
          type: "list",
          ordered: node.ordered ?? false,
          start: node.start ?? null,
          spread: node.spread ?? false,
          children: node.children.flatMap((c) =>
            transformGuideNode(state, c, depth + 1, false, inLink),
          ) as never,
        },
      ];
    case "table":
      return [
        {
          type: "table",
          align: node.align ?? null,
          children: node.children.flatMap((c) =>
            transformGuideNode(state, c, depth + 1, false, inLink),
          ) as never,
        },
      ];
    case "tableRow":
      return [
        {
          type: "tableRow",
          children: node.children.flatMap((c) =>
            transformGuideNode(state, c, depth + 1, false, inLink),
          ) as never,
        },
      ];
    case "thematicBreak":
      return [{ type: "thematicBreak" }];
    case "break":
      return [{ type: "break" }];
    default:
      return asText(nodeText(node));
  }
}

function buildRenderedBlocks(
  body: readonly RootContent[],
  scan: ReturnType<typeof scanGuide>,
  state: RenderState,
): SetupGuideBlock[] {
  const blocks: SetupGuideBlock[] = [];
  let group: RootContent[] = [];
  const flush = () => {
    if (group.length === 0) return;
    const root: Root = { type: "root", children: group };
    unlinkText(root);
    let md = toMarkdown(root, { extensions: [gfmToMarkdown()], bullet: "-" });
    while (md.endsWith("\n")) md = md.slice(0, -1);
    if (md.trim() !== "") blocks.push({ kind: "markdown", text: md });
    group = [];
  };
  for (const node of body) {
    const c = checkMarkerIndex(node);
    if (c !== undefined) {
      const check = scan.checks[c];
      if (check !== undefined) {
        flush();
        blocks.push({ kind: "check", id: check.id, label: check.label });
      }
      continue;
    }
    if (node.type === "code") {
      flush();
      const lang = state.revert(node.lang ?? "");
      blocks.push({
        kind: "code",
        language: lang,
        title: fenceTitle(state.revert(node.meta ?? "")).title,
        text: substCodeValue(state.entries, node.value, lang.toLowerCase()),
      });
      continue;
    }
    group.push(...transformGuideNode(state, node, 1, true, false));
  }
  flush();
  return blocks;
}

/**
 * Renders a guide document for a place, mode and audience (spec §6, §7): sections selected, known
 * variables with a value substituted and escaped for where they stand, unknown and unresolved ones
 * left as written, the tree sanitized (raw HTML as text, images as links or alt text, links only to
 * absolute https URLs or http(s) URLs built from a `url` variable, text kept from being auto-linked)
 * and cut into blocks. Pure and deterministic.
 */
export function renderSetupGuide(
  source: string,
  input: {
    place: SetupGuidePlace;
    mode: string | null;
    audience: SetupGuideAudience;
    values: Readonly<Record<string, string | null | undefined>>;
  },
): RenderedSetupGuideDoc {
  const info = SETUP_GUIDE_PLACE_INFO[input.place];
  const scan = scanGuide(normalizeGuideSource(source));
  const include = (i: number) => lineSelected(scan, i, input.mode, input.audience);
  const entries: Entry[] = [];
  const missing = new Set<string>();
  const text = preparedGuideText(scan, include, (t) =>
    t.replace(SETUP_GUIDE_VARIABLE_RE, (whole, name: string) => {
      const type = Object.hasOwn(info.variables, name) ? info.variables[name] : undefined;
      if (type === undefined) return whole;
      const value = Object.hasOwn(input.values, name) ? input.values[name] : undefined;
      if (value === null || value === undefined) {
        missing.add(name);
        return whole;
      }
      entries.push({ name, value, type });
      return `${entries.length - 1}`;
    }),
  );
  const names = entries.map((e) => e.name);
  const revert = (s: string) => revertSentinels(s, names);
  const tree = parseGuideMarkdown(text);

  const definitions = new Map<string, string>();
  for (const n of tree.children) {
    if (n.type === "definition") definitions.set(n.identifier, n.url);
  }
  const state: RenderState = { entries, definitions, revert };

  // the title: the leading level-1 heading, lifted out
  let title = "";
  let body = tree.children;
  const first = body[0];
  if (first?.type === "heading" && first.depth === 1) {
    title = first.children
      .flatMap((c) => transformGuideNode(state, c, 2, false, false) as PhrasingContent[])
      .map((n) => nodeText(n))
      .join("")
      .trim();
    body = body.slice(1);
  }

  const blocks = buildRenderedBlocks(body, scan, state);
  const usedModes = new Set<string>();
  const usedAudiences = new Set<string>();
  for (const s of scan.sections) (s.type === "mode" ? usedModes : usedAudiences).add(s.value);
  const checkSource = (id: string): "plugin" | "kernel" =>
    id.startsWith("capybara:") ? "kernel" : "plugin";
  return {
    title,
    modes: info.modes.filter((m) => usedModes.has(m)),
    audiences: info.audiences.filter((a) => usedAudiences.has(a)),
    blocks,
    checks: blocks.flatMap((b) =>
      b.kind === "check" ? [{ id: b.id, label: b.label, source: checkSource(b.id) }] : [],
    ),
    unresolved: Object.keys(info.variables).filter((n) => missing.has(n)),
  };
}
