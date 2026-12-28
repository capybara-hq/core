import { type FormAnswer, type InputForm, type LocalizedText, validateInputForm } from "./tool.js";
import { isHttpUrl } from "./url.js";

/**
 * Channel-neutral IM cards: defined and produced by the kernel, rendered by channel plugins in each
 * IM's native format;
 * channels without card support fall back to text with {@link renderCardAsText}.
 */
export type ChannelCard =
  | {
      kind: "approval";
      id: string;
      title: string;
      toolName: string;
      appName?: string;
      agentName: string;
      /**
       * One line saying what the call does, as the web shows it: the tool's confirmation summary
       * (e.g. a Platform operation's), else the tool's title and key argument; may be empty.
       * Never the raw call input (it may hold a whole prompt, and a group sees the card); the
       * full input is behind `webUrl`. Plain text written by the kernel from model-controlled
       * values: render it as text, never as markup. The name is kept from when it held the input.
       */
      inputPreview: string;
      scopes: ("once" | "session" | "always")[];
      /**
       * The kernel's names for the scopes when they mean something other than the default (a
       * network ask: `once` = "Allow this time", `always` = "Always allow on this device"). Plain
       * text, 1 to 40 characters; a channel that does not know the field renders its default
       * scope labels. Kernel-written, never model-controlled.
       */
      scopeLabels?: Partial<Record<"once" | "session" | "always", string>>;
      expiresAt: string;
      /** `skipped`: the person sent a message instead of deciding (the run went on with it). */
      state: "pending" | "approved" | "denied" | "expired" | "cancelled" | "skipped";
      decidedBy?: string;
      /** A denied approval: the reason the person gave (plain text, never formatted). */
      denyReason?: string;
      /** Web link to the conversation that can decide this approval. */
      webUrl: string;
    }
  | {
      kind: "question";
      id: string;
      form: InputForm;
      /**
       * `skipped`: the person sent a message instead of answering (the run went on with it).
       * `woken`: a watched wait the tool's watcher ended (the condition it waited for held, or the
       * wait could no longer be watched); nobody answered.
       */
      state: "pending" | "answered" | "skipped" | "expired" | "cancelled" | "woken";
      answerSummary?: string;
      webUrl: string;
      /**
       * The person may answer by replying with text instead (pending cards only): `plain` in a DM
       * (any reply reaches the agent), `mention` in a group thread (the reply must mention the bot;
       * the kernel ignores group messages without it). Absent: only the card's own controls work
       * (a sub-agent's question). Render the hint with {@link questionTextReplyHint}.
       */
      textReply?: "plain" | "mention";
    }
  | { kind: "connect"; appName: string; url: string }
  | {
      kind: "bind";
      url: string;
      text: string;
      /** Omit for account linking. Use review for approval decisions, input for
       * fields to fill in and open for general web handoffs. */
      purpose?: "review" | "input" | "open";
    }
  | {
      /**
       * One edited progress card per run (kernel-produced; the channel edits the same message in
       * place). Sent natively only to a channel that declares `features.progress`; any other
       * channel gets {@link renderCardAsText} of it as a text message, edited in place. The title,
       * meta, pending texts and link text are written and localized by the kernel and rendered as
       * is; `status` (model narration) and `pinned` (extension Markdown) are rendered as Markdown,
       * like an answer; `steps` are built from tool labels that include model-written arguments,
       * so {@link renderCardAsText} puts each one in a code span.
       */
      kind: "progress";
      state: "running" | "waiting" | "finished" | "stopped" | "failed";
      /** The headline, e.g. "Working", "Waiting for your approval", "Worked for 2m 43s". */
      title: string;
      /** A short detail after the title, e.g. "Elapsed 0:42" or "Todo 4/4 · 12 tools". */
      meta?: string;
      /**
       * The latest model narration, its first line (cut short without breaking Markdown syntax):
       * model-written Markdown, rendered like an answer.
       */
      status?: string;
      /** The pinned card's Markdown text (a plan or todo list), written by an extension. */
      pinned?: string;
      /** The latest steps, at most 3, oldest first. May hold model-written arguments: plain text. */
      steps: string[];
      /**
       * Approvals or questions waiting on the person, each with its web link. `text` is the
       * kernel-written, localized handoff title (not model text), so it is rendered as is.
       */
      pending: { text: string; url: string }[];
      /** The run on the web. */
      url: string;
      /** The link text for `url`, e.g. "See the full process on the web". */
      urlText: string;
    };

/**
 * A user action on an IM card, parsed by the channel plugin and handed to the kernel through an
 * inbound event.
 */
export interface CardAction {
  cardKind: "approval" | "question";
  cardId: string;
  action: "approve" | "deny" | "answer";
  scope?: "once" | "session" | "always";
  answer?: FormAnswer;
}

/**
 * One message sent to an IM: `text` is Markdown (the channel plugin converts it to native rich
 * text); a card may be attached.
 */
export interface OutboundMessage {
  text: string;
  cards?: ChannelCard[];
}

const MAX_INLINE_SINGLE = 5;
const MAX_INLINE_MULTI = 10;

/**
 * Whether IM can draw the question's controls: exactly one enum field (single choice ≤ 5 options /
 * multi-select ≤ 10). A field with `allowOther` qualifies only when the card has `textReply`
 * (pass `{ textReply: card.textReply !== undefined }`): the Other path is then a plain reply, so
 * never draw an Other button. Otherwise the card only links to the web.
 */
export function questionRenderableInline(form: InputForm, opts?: { textReply?: boolean }): boolean {
  if (form.fields.length !== 1) return false;
  const f = form.fields[0];
  if (f?.choices !== undefined && f.choices.length > 0) return true;
  if (!f || (f.allowOther && opts?.textReply !== true)) return false;
  if (f.schema.type !== "string" || !("enum" in f.schema)) return false;
  const n = f.schema.enum.length;
  return f.multiSelect ? n <= MAX_INLINE_MULTI : n <= MAX_INLINE_SINGLE;
}

const pickText = (t: LocalizedText, locale: Locale): string =>
  typeof t === "string" ? t : (t[locale] ?? t.en);

/** One button of a question's `choices`, as {@link questionChoiceButtons} resolves it. */
export interface QuestionChoiceButton {
  /** The answer the button submits for the form's single field. */
  value: string | boolean;
  /** The label in the locale. */
  label: string;
  /** True for the first choice only. */
  primary: boolean;
}

/**
 * The buttons of a form with `choices` (core#867): one per choice in order, the first primary; a
 * click answers the form's single field `key` with the button's `value` at once. Undefined when
 * the form has no choices (use {@link questionRenderableInline} for the enum controls).
 */
export function questionChoiceButtons(
  form: InputForm,
  locale: Locale,
): { key: string; buttons: QuestionChoiceButton[] } | undefined {
  const f = form.fields[0];
  if (form.fields.length !== 1 || !f?.choices || f.choices.length === 0) return undefined;
  return {
    key: f.key,
    buttons: f.choices.map((c, i) => ({
      value: c.value,
      label: pickText(c.label, locale),
      primary: i === 0,
    })),
  };
}

/** The form's body text in the locale (the explanation under its title); undefined without one. */
export function questionBody(form: InputForm, locale: Locale): string | undefined {
  return form.body === undefined ? undefined : pickText(form.body, locale);
}

const KINDS = ["approval", "question", "connect", "bind", "progress"] as const;
const PROGRESS_STATES = ["running", "waiting", "finished", "stopped", "failed"] as const;
const SCOPES = ["once", "session", "always"] as const;
const APPROVAL_STATES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "cancelled",
  "skipped",
] as const;
const MAX_SCOPE_LABEL = 40;
const QUESTION_STATES = [
  "pending",
  "answered",
  "skipped",
  "expired",
  "cancelled",
  "woken",
] as const;
const TEXT_REPLY = ["plain", "mention"] as const;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const list = (xs: readonly string[]) => xs.map((x) => JSON.stringify(x)).join(", ");

interface CardCheckers {
  nonEmpty: (k: string) => void;
  optNonEmpty: (k: string) => void;
  oneOf: (k: string, xs: readonly string[]) => void;
  url: (k: string) => void;
}

function isValidScopeLabels(labels: unknown): boolean {
  if (labels === undefined) return true;
  if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return false;
  return Object.entries(labels).every(
    ([k, v]) =>
      (SCOPES as readonly string[]).includes(k) &&
      typeof v === "string" &&
      v.length > 0 &&
      v.length <= MAX_SCOPE_LABEL,
  );
}

function validateApprovalCard(
  c: Record<string, unknown>,
  out: string[],
  check: CardCheckers,
): string[] {
  for (const k of ["id", "title", "toolName", "agentName"]) check.nonEmpty(k);
  check.optNonEmpty("appName");
  if (typeof c.inputPreview !== "string") out.push("inputPreview must be a string");
  const s = c.scopes;
  if (
    !Array.isArray(s) ||
    s.length === 0 ||
    new Set(s).size !== s.length ||
    s.some((x) => !(SCOPES as readonly unknown[]).includes(x))
  ) {
    out.push(`scopes must be a non-empty array of ${list(SCOPES)} without duplicates`);
  }
  if (!isValidScopeLabels(c.scopeLabels)) {
    out.push(
      `scopeLabels must map ${list(SCOPES)} to strings of 1 to ${MAX_SCOPE_LABEL} characters`,
    );
  }
  if (
    typeof c.expiresAt !== "string" ||
    !ISO_8601.test(c.expiresAt) ||
    Number.isNaN(Date.parse(c.expiresAt))
  ) {
    out.push("expiresAt must be an ISO 8601 timestamp");
  }
  check.oneOf("state", APPROVAL_STATES);
  check.optNonEmpty("decidedBy");
  check.optNonEmpty("denyReason");
  check.url("webUrl");
  return out;
}

function validateQuestionCard(
  c: Record<string, unknown>,
  out: string[],
  check: CardCheckers,
): string[] {
  check.nonEmpty("id");
  check.oneOf("state", QUESTION_STATES);
  check.url("webUrl");
  if (c.answerSummary !== undefined && typeof c.answerSummary !== "string")
    out.push("answerSummary must be a string");
  if (c.textReply !== undefined) check.oneOf("textReply", TEXT_REPLY);
  // A form that cannot be answered inside the IM (see questionRenderableInline) is equally
  // valid: the channel renders only the web link.
  for (const p of validateInputForm(c.form as InputForm)) out.push(`form: ${p}`);
  return out;
}

function validateProgressCard(
  c: Record<string, unknown>,
  out: string[],
  check: CardCheckers,
): string[] {
  check.nonEmpty("title");
  check.nonEmpty("urlText");
  check.optNonEmpty("meta");
  check.optNonEmpty("status");
  check.optNonEmpty("pinned");
  check.oneOf("state", PROGRESS_STATES);
  check.url("url");
  if (!Array.isArray(c.steps) || c.steps.length > 3 || c.steps.some((x) => typeof x !== "string")) {
    out.push("steps must be an array of at most 3 strings");
  }
  const p = c.pending;
  const invalidPending =
    !Array.isArray(p) ||
    p.some(
      (x) =>
        typeof x !== "object" ||
        x === null ||
        typeof x.text !== "string" ||
        x.text === "" ||
        !isHttpUrl(x.url),
    );
  if (invalidPending) out.push("pending must be an array of { text, url } with an http(s) url");
  return out;
}

/** Validates the card structure and returns the list of problems (empty = valid). */
export function validateChannelCard(card: unknown): string[] {
  if (typeof card !== "object" || card === null || Array.isArray(card))
    return ["card must be an object"];
  const c = card as Record<string, unknown>;
  const out: string[] = [];
  const check: CardCheckers = {
    nonEmpty: (k) => {
      if (typeof c[k] !== "string" || c[k] === "") out.push(`${k} must be a non-empty string`);
    },
    optNonEmpty: (k) => {
      if (c[k] !== undefined) check.nonEmpty(k);
    },
    oneOf: (k, xs) => {
      if (typeof c[k] !== "string" || !xs.includes(c[k] as string))
        out.push(`${k} must be one of ${list(xs)}`);
    },
    url: (k) => {
      if (!isHttpUrl(c[k]))
        out.push(`${k} must be an absolute http(s) URL of at most 2000 characters`);
    },
  };

  switch (c.kind) {
    case "approval":
      return validateApprovalCard(c, out, check);
    case "question":
      return validateQuestionCard(c, out, check);
    case "connect":
      check.nonEmpty("appName");
      check.url("url");
      return out;
    case "bind":
      if (
        c.purpose !== undefined &&
        c.purpose !== "review" &&
        c.purpose !== "input" &&
        c.purpose !== "open"
      )
        out.push("purpose must be review, input or open");
      check.url("url");
      check.nonEmpty("text");
      return out;
    case "progress":
      return validateProgressCard(c, out, check);
    default:
      return [`kind must be one of ${list(KINDS)}`];
  }
}

/** A UI locale. */
export type Locale = "zh" | "en";

/**
 * Puts model-controllable values (approval title, call summary, question title, answer summary)
 * into code, so that in the fallback text they do not turn into links, emphasis or HTML:
 * single-line values use inline code, multi-line values a fenced code block (starting with a
 * newline); the delimiters are always longer than the longest backtick run in the value (CommonMark
 * 6.1 / 4.5).
 * Code is chosen over backslash-escaping punctuation because code is the only form CommonMark / GFM
 * guarantee to display content verbatim (a backslash does not stop GFM bare-URL
 * autolinks, and channel converters treat backslashes inconsistently).
 */
export function asCode(s: string): string {
  const v = s.replace(/\r\n?/g, "\n");
  const longest = Math.max(0, ...[...v.matchAll(/`+/g)].map((m) => m[0].length));
  if (v.includes("\n")) {
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `\n${fence}\n${v}\n${fence}`;
  }
  const d = "`".repeat(longest + 1);
  // When the value starts / ends with a backtick, or has spaces at both ends, add one space
  // (stripped when rendered); otherwise it would stick to the delimiter or lose its spaces
  const pad = /^`|`$/.test(v) || (v.startsWith(" ") && v.endsWith(" ")) ? " " : "";
  return `${d}${pad}${v}${pad}${d}`;
}

/**
 * Prefix + code: when the code is a fenced block (starting with a newline), drop the trailing space
 * of the prefix.
 */
const withCode = (prefix: string, code: string) =>
  code.startsWith("\n") ? `${prefix.trimEnd()}${code}` : `${prefix}${code}`;

const TEXT = {
  en: {
    sep: ": ",
    approval: "[Approval] ",
    question: "[Question] ",
    connect: (app: string) => `[Connect] ${app} needs to be connected.`,
    tool: "Tool",
    agent: "Agent",
    summary: "Summary",
    status: "Status",
    reason: "Reason",
    expires: "Expires",
    answer: "Answer",
    approveOnWeb: "Cards are not supported here. Approve or deny on the web",
    answerOnWeb: "Answer on the web",
    details: "Details",
    connectLink: "Connect",
    options: "Options",
    scopes: { once: "Once", session: "This session", always: "Always" },
    approvalStates: {
      pending: "Pending",
      approved: "Approved",
      denied: "Denied",
      expired: "Expired",
      cancelled: "Cancelled",
      skipped: "Skipped",
    },
    questionStates: {
      pending: "Pending",
      answered: "Answered",
      skipped: "Skipped (replied instead)",
      expired: "Expired",
      cancelled: "Cancelled",
      woken: "Wait ended",
    },
    textReply: {
      plain: "You can also just reply with text",
      mention: "You can also reply in this thread, mentioning me",
    },
  },
  zh: {
    sep: "：",
    approval: "【审批】",
    question: "【提问】",
    connect: (app: string) => `【连接】需要连接 ${app}。`,
    tool: "工具",
    agent: "Agent",
    summary: "摘要",
    status: "状态",
    reason: "原因",
    expires: "过期时间",
    answer: "回答",
    approveOnWeb: "此处不支持卡片，请到网页上批准或拒绝",
    answerOnWeb: "到网页上回答",
    details: "详情",
    connectLink: "连接",
    options: "选项",
    scopes: { once: "这次", session: "本会话", always: "一直" },
    approvalStates: {
      pending: "待审批",
      approved: "已批准",
      denied: "已拒绝",
      expired: "已过期",
      cancelled: "已取消",
      skipped: "已跳过",
    },
    questionStates: {
      pending: "待回答",
      answered: "已回答",
      skipped: "已跳过（已直接回复）",
      expired: "已过期",
      cancelled: "已取消",
      woken: "等待已结束",
    },
    textReply: {
      plain: "也可以直接回复文字",
      mention: "也可以在本话题 @我 回复文字",
    },
  },
} as const;

/** The hint line of a pending question card with `textReply`, as {@link renderCardAsText} writes it. */
export function questionTextReplyHint(mode: "plain" | "mention", locale: Locale): string {
  return (TEXT[locale] ?? TEXT.en).textReply[mode];
}

/**
 * The label of a question card's state, as {@link renderCardAsText} writes it. A state this SDK
 * does not know (a newer kernel) returns the state itself, never `undefined`.
 */
export function questionStateLabel(state: string, locale: Locale): string {
  const states: Record<string, string> = (TEXT[locale] ?? TEXT.en).questionStates;
  return states[state] ?? state;
}

type LocaleText = (typeof TEXT)[Locale];

function renderApprovalCard(
  card: Extract<ChannelCard, { kind: "approval" }>,
  t: LocaleText,
  line: (label: string, value: string) => string,
): string {
  const state = t.approvalStates[card.state];
  const lines = [
    withCode(t.approval, asCode(card.title)),
    line(t.tool, card.appName ? `${card.appName} / ${card.toolName}` : card.toolName),
    line(t.agent, card.agentName),
    ...(card.inputPreview !== "" ? [line(t.summary, asCode(card.inputPreview))] : []),
    line(t.status, card.decidedBy ? `${state} (${card.decidedBy})` : state),
  ];
  if (card.state === "denied" && card.denyReason)
    lines.push(line(t.reason, asCode(card.denyReason)));
  // the scopes are listed only when the kernel named them (a network ask): the default
  // approval text stays as it was
  if (card.state === "pending" && card.scopeLabels) {
    const labels = card.scopes.map((s) => card.scopeLabels?.[s] ?? t.scopes[s]);
    lines.push(line(t.options, labels.join(" / ")));
  }
  if (card.state === "pending")
    lines.push(line(t.expires, card.expiresAt), line(t.approveOnWeb, card.webUrl));
  else lines.push(line(t.details, card.webUrl));
  return lines.join("\n");
}

function renderQuestionCard(
  card: Extract<ChannelCard, { kind: "question" }>,
  locale: Locale,
  t: LocaleText,
  line: (label: string, value: string) => string,
): string {
  const title = typeof card.form.title === "string" ? card.form.title : card.form.title[locale];
  const lines = [
    withCode(t.question, asCode(title)),
    line(t.status, questionStateLabel(card.state, locale)),
  ];
  const body = questionBody(card.form, locale);
  if (body !== undefined) lines.push(withCode("", asCode(body)));
  const choices = card.state === "pending" ? questionChoiceButtons(card.form, locale) : undefined;
  if (choices) lines.push(line(t.options, choices.buttons.map((b) => asCode(b.label)).join(" / ")));
  if (card.answerSummary) lines.push(line(t.answer, asCode(card.answerSummary)));
  lines.push(line(card.state === "pending" ? t.answerOnWeb : t.details, card.webUrl));
  if (card.state === "pending" && card.textReply !== undefined)
    lines.push(questionTextReplyHint(card.textReply, locale));
  return lines.join("\n");
}

/**
 * The uniform fallback text for channels without card support (links included); the fixed phrases
 * are taken by locale, zh / en. The result is Markdown (put into
 * `OutboundMessage.text`, converted by the channel plugin): model-controllable fields go into code
 * (see `asCode`), so they never produce links.
 */
export function renderCardAsText(card: ChannelCard, locale: Locale): string {
  const t = TEXT[locale] ?? TEXT.en;
  const line = (label: string, value: string) => withCode(`${label}${t.sep}`, value);
  switch (card.kind) {
    case "approval":
      return renderApprovalCard(card, t, line);
    case "question":
      return renderQuestionCard(card, locale, t, line);
    case "connect":
      return `${t.connect(card.appName)}\n${line(t.connectLink, card.url)}`;
    case "bind":
      return `${card.text}\n${card.url}`;
    case "progress":
      return [
        card.meta ? `${card.title} · ${card.meta}` : card.title,
        ...(card.status ? [card.status] : []),
        ...(card.pinned ? [card.pinned] : []),
        ...card.steps.map((s) => withCode("- ", asCode(s))),
        ...card.pending.map((p) => `[${p.text}](${p.url})`),
        `[${card.urlText}](${card.url})`,
      ].join("\n");
  }
}
