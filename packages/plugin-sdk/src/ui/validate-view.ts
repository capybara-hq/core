import { type InputForm, validateInputForm } from "../tool.js";
import { isHttpUrl } from "../url.js";
import { UI_LIMITS } from "./types.js";

const BADGE_MAX = 32;
/** Longest item / block `id` and open target `item`. */
const ITEM_ID_MAX = 200;
/** A ui contribution id (same rule as the manifest's). */
const OPEN_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const CHECK_STATUSES = ["pending", "in_progress", "completed"] as const;
const CHART_KINDS = ["bar", "line"] as const;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const MD_INLINE_LINK = /\]\(\s*<?([^\s)>]*)/g;
const MD_REF_DEF = /^ {0,3}\[[^\]\n]+\]:[ \t]*<?([^\s>]*)/gm;
const MD_AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^<>\s]*)>/g;

/** Link / image targets in Markdown (inline, reference definitions, angle-bracket autolinks). */
function markdownLinks(md: string): string[] {
  const out: string[] = [];
  for (const re of [MD_INLINE_LINK, MD_REF_DEF, MD_AUTOLINK]) {
    for (const m of md.matchAll(re)) out.push(m[1] ?? "");
  }
  return out;
}

/** UTF-8 bytes after JSON serialization; undefined when not serializable. */
function jsonBytes(v: unknown): number | undefined {
  try {
    const s = JSON.stringify(v);
    return typeof s === "string" ? new TextEncoder().encode(s).length : undefined;
  } catch {
    return undefined;
  }
}

const JSON_KINDS = "null, booleans, finite numbers, strings, arrays, plain objects";

/**
 * The first part of `v` (`at` is its path) that JSON would not carry as is, or undefined: a value
 * `JSON.stringify` drops, rewrites or throws on (a function, symbol or bigint, NaN or ±Infinity,
 * `undefined` in an array, an object that is not plain such as a Map or a Date, a cycle). A plain
 * object's `undefined` property is accepted: JSON drops it, which reads as an absent optional field.
 */
function jsonProblem(v: unknown, at: string, seen: Set<object> = new Set()): string | undefined {
  if (v === null || typeof v === "boolean" || typeof v === "string") return undefined;
  if (typeof v === "number") return Number.isFinite(v) ? undefined : `${at} is ${v}`;
  if (v === undefined) return `${at} is undefined`;
  if (typeof v !== "object") return `${at} is a ${typeof v}`;
  if (seen.has(v)) return `${at} is a cycle`;
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const p = jsonProblem(v[i], `${at}[${i}]`, seen);
        if (p !== undefined) return p;
      }
      return undefined;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) {
      return `${at} is a ${(proto as { constructor?: { name?: string } }).constructor?.name || "non-plain object"}`;
    }
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      const p = jsonProblem(x, `${at}.${k}`, seen);
      if (p !== undefined) return p;
    }
    return undefined;
  } finally {
    seen.delete(v);
  }
}

interface ViewValidator {
  out: string[];
  chars: number;
  text: (at: string, s: unknown, nonEmpty?: boolean) => void;
  actionId: (at: string, id: unknown) => void;
  openTarget: (at: string, o: unknown) => void;
  anchor: (at: string, it: Record<string, unknown>) => void;
  list: (at: string, xs: unknown, max: number) => unknown[];
}

function createViewValidator(): ViewValidator {
  const out: string[] = [];
  const actionIds = new Set<string>();
  const ctx: ViewValidator = {
    out,
    chars: 0,
    text(at, s, nonEmpty = false) {
      if (typeof s !== "string" || (nonEmpty && s === "")) {
        out.push(`${at} must be a ${nonEmpty ? "non-empty " : ""}string`);
        return;
      }
      ctx.chars += s.length;
    },
    actionId(at, id) {
      ctx.text(at, id, true);
      if (typeof id !== "string" || id === "") return;
      if (actionIds.has(id)) out.push(`${at} is a duplicate actionId "${id}" in this view`);
      actionIds.add(id);
    },
    openTarget(at, o) {
      if (!isObj(o)) {
        out.push(`${at} must be an object`);
        return;
      }
      if (typeof o.contribution !== "string" || !OPEN_ID_RE.test(o.contribution)) {
        out.push(`${at}.contribution must be a ui contribution id`);
      } else {
        ctx.chars += o.contribution.length;
      }
      if (o.item !== undefined) {
        if (typeof o.item !== "string" || o.item === "" || o.item.length > ITEM_ID_MAX) {
          out.push(`${at}.item must be a non-empty string of at most ${ITEM_ID_MAX} characters`);
        } else {
          ctx.chars += o.item.length;
        }
      }
    },
    anchor(at, it) {
      if (it.id !== undefined) {
        if (typeof it.id !== "string" || it.id === "" || it.id.length > ITEM_ID_MAX) {
          out.push(`${at}.id must be a non-empty string of at most ${ITEM_ID_MAX} characters`);
        } else {
          ctx.chars += it.id.length;
        }
      }
      if (it.open !== undefined) ctx.openTarget(`${at}.open`, it.open);
    },
    list(at, xs, max) {
      if (!Array.isArray(xs)) {
        out.push(`${at} must be an array`);
        return [];
      }
      if (xs.length > max) out.push(`${at} must have at most ${max} entries`);
      return xs;
    },
  };
  return ctx;
}

function validateViewData(data: unknown, component: boolean | undefined, out: string[]): void {
  if (data === undefined) return;
  if (component !== true) {
    out.push("view data is only allowed for component views");
    return;
  }
  const problem = jsonProblem(data, "data");
  if (problem !== undefined) {
    out.push(`view data must be JSON (${JSON_KINDS}): ${problem}`);
    return;
  }
  const n = jsonBytes(data) ?? 0;
  if (n > UI_LIMITS.componentDataBytes) {
    out.push(`view data is ${n} bytes; the limit is ${UI_LIMITS.componentDataBytes}`);
  }
}

function validateChecklistBlock(at: string, b: Record<string, unknown>, ctx: ViewValidator): void {
  ctx.list(`${at}.items`, b.items, UI_LIMITS.checklistItems).forEach((it, j) => {
    const iat = `${at}.items[${j}]`;
    if (!isObj(it)) {
      ctx.out.push(`${iat} must be an object`);
      return;
    }
    ctx.text(`${iat}.text`, it.text, true);
    if (!(CHECK_STATUSES as readonly unknown[]).includes(it.status)) {
      ctx.out.push(`${iat}.status must be one of ${CHECK_STATUSES.join(", ")}`);
    }
    ctx.anchor(iat, it);
  });
}

function validateKeyValueBlock(at: string, b: Record<string, unknown>, ctx: ViewValidator): void {
  ctx.list(`${at}.items`, b.items, UI_LIMITS.tableRows).forEach((it, j) => {
    const iat = `${at}.items[${j}]`;
    if (!isObj(it)) {
      ctx.out.push(`${iat} must be an object`);
      return;
    }
    ctx.text(`${iat}.label`, it.label);
    ctx.text(`${iat}.value`, it.value);
    ctx.anchor(iat, it);
  });
}

function validateTableBlock(at: string, b: Record<string, unknown>, ctx: ViewValidator): void {
  const keys = new Set<string>();
  ctx.list(`${at}.columns`, b.columns, UI_LIMITS.tableRows).forEach((c, j) => {
    const cat = `${at}.columns[${j}]`;
    if (!isObj(c) || typeof c.key !== "string" || c.key === "") {
      ctx.out.push(`${cat}.key must be a non-empty string`);
      return;
    }
    if (keys.has(c.key)) ctx.out.push(`${cat}.key "${c.key}" is a duplicate`);
    keys.add(c.key);
    ctx.text(`${cat}.key`, c.key);
    ctx.text(`${cat}.label`, c.label);
  });
  const rows = ctx.list(`${at}.rows`, b.rows, UI_LIMITS.tableRows);
  rows.forEach((r, j) => {
    const rat = `${at}.rows[${j}]`;
    if (!isObj(r)) {
      ctx.out.push(`${rat} must be an object`);
      return;
    }
    for (const [k, cell] of Object.entries(r)) {
      if (!keys.has(k)) ctx.out.push(`${rat} has unknown column "${k}"`);
      ctx.text(`${rat}.${k}`, cell);
    }
  });
  if (b.open !== undefined) {
    const opens = ctx.list(`${at}.open`, b.open, rows.length);
    opens.forEach((o, j) => {
      if (o !== null) ctx.openTarget(`${at}.open[${j}]`, o);
    });
  }
}

function validateChartBlock(at: string, b: Record<string, unknown>, ctx: ViewValidator): void {
  if (!(CHART_KINDS as readonly unknown[]).includes(b.kind)) {
    ctx.out.push(`${at}.kind must be one of ${CHART_KINDS.join(", ")}`);
  }
  ctx.list(`${at}.series`, b.series, UI_LIMITS.tableRows).forEach((p, j) => {
    const pat = `${at}.series[${j}]`;
    if (!isObj(p)) {
      ctx.out.push(`${pat} must be an object`);
      return;
    }
    ctx.text(`${pat}.label`, p.label);
    if (typeof p.value !== "number" || !Number.isFinite(p.value)) {
      ctx.out.push(`${pat}.value must be a finite number`);
    }
  });
}

function validateActionsBlock(at: string, b: Record<string, unknown>, ctx: ViewValidator): void {
  const buttons = ctx.list(`${at}.buttons`, b.buttons, UI_LIMITS.tableRows);
  if (Array.isArray(b.buttons) && buttons.length === 0) {
    ctx.out.push(`${at}.buttons must not be empty`);
  }
  buttons.forEach((btn, j) => {
    const bat = `${at}.buttons[${j}]`;
    if (!isObj(btn)) {
      ctx.out.push(`${bat} must be an object`);
      return;
    }
    ctx.actionId(`${bat}.actionId`, btn.actionId);
    ctx.text(`${bat}.label`, btn.label, true);
    if (btn.danger !== undefined && typeof btn.danger !== "boolean") {
      ctx.out.push(`${bat}.danger must be a boolean`);
    }
    if (btn.payload !== undefined) {
      const n = jsonBytes(btn.payload);
      if (n === undefined) ctx.out.push(`${bat}.payload must be JSON-serializable`);
      else if (n > UI_LIMITS.payloadBytes) {
        ctx.out.push(`${bat}.payload must be at most ${UI_LIMITS.payloadBytes} bytes as JSON`);
      }
    }
  });
}

function validateFormBlock(at: string, b: Record<string, unknown>, ctx: ViewValidator): void {
  if (!isObj(b.form)) {
    ctx.out.push(`${at}.form must be an object`);
  } else {
    for (const p of validateInputForm(b.form as unknown as InputForm)) {
      ctx.out.push(`${at}.form: ${p}`);
    }
    ctx.chars += jsonBytes(b.form) === undefined ? 0 : JSON.stringify(b.form).length;
  }
  ctx.actionId(`${at}.actionId`, b.actionId);
  ctx.text(`${at}.submitLabel`, b.submitLabel, true);
}

function validateUiBlock(b: unknown, i: number, ctx: ViewValidator): void {
  const at = `blocks[${i}]`;
  if (!isObj(b)) {
    ctx.out.push(`${at} must be an object`);
    return;
  }
  switch (b.type) {
    case "heading":
      ctx.text(`${at}.text`, b.text, true);
      return;
    case "text":
      ctx.text(`${at}.markdown`, b.markdown);
      if (typeof b.markdown === "string") {
        for (const link of markdownLinks(b.markdown)) {
          if (!isHttpUrl(link)) {
            ctx.out.push(`${at}.markdown has a link that is not an absolute http(s) URL`);
          }
        }
      }
      return;
    case "checklist":
      validateChecklistBlock(at, b, ctx);
      return;
    case "keyValue":
      validateKeyValueBlock(at, b, ctx);
      return;
    case "table":
      validateTableBlock(at, b, ctx);
      return;
    case "code":
      if (b.language !== undefined) ctx.text(`${at}.language`, b.language, true);
      ctx.text(`${at}.text`, b.text);
      return;
    case "image":
      if (!isHttpUrl(b.url)) {
        ctx.out.push(`${at}.url must be an absolute http(s) URL of at most 2000 characters`);
      } else {
        ctx.chars += (b.url as string).length;
      }
      ctx.text(`${at}.alt`, b.alt);
      return;
    case "chart":
      validateChartBlock(at, b, ctx);
      return;
    case "actions":
      validateActionsBlock(at, b, ctx);
      return;
    case "form":
      validateFormBlock(at, b, ctx);
      return;
    default:
      ctx.out.push(`${at}.type ${JSON.stringify(b.type)} is not a known block type`);
  }
}

/**
 * Validates the view a plugin returns and returns the list of problems (empty = valid). Links and
 * images may only be absolute http(s) addresses;
 * the Markdown check is defense in depth, and web rendering must still accept only http(s) links
 * and not render native HTML.
 * The `actionId` of buttons and forms is unique within the whole view (action callbacks tell the
 * source by it).
 * `data` is accepted only with `opts.component` (the view of a component contribution): JSON as is
 * (nothing JSON would drop or rewrite, see `jsonProblem`), up to `UI_LIMITS.componentDataBytes`
 * bytes of UTF-8.
 */
export function validateUiView(v: unknown, opts: { component?: boolean } = {}): string[] {
  if (!isObj(v)) return ["view must be an object"];
  const ctx = createViewValidator();
  validateViewData(v.data, opts.component, ctx.out);
  if (v.badge !== undefined) {
    if (typeof v.badge !== "string" || v.badge.length > BADGE_MAX) {
      ctx.out.push(`badge must be a string of at most ${BADGE_MAX} characters`);
    } else {
      ctx.chars += v.badge.length;
    }
  }
  if (v.open !== undefined) ctx.openTarget("open", v.open);
  const blocks = ctx.list("blocks", v.blocks, UI_LIMITS.blocks);
  blocks.forEach((b, i) => {
    validateUiBlock(b, i, ctx);
  });
  if (ctx.chars > UI_LIMITS.textChars) {
    ctx.out.push(`view text must be at most ${UI_LIMITS.textChars} characters in total`);
  }
  return ctx.out;
}
