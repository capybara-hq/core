import {
  type ChannelCard,
  type FormAnswer,
  type InputForm,
  type OutboundMessage,
  parseToolKey,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { FileCardDetail } from "../platform/file-ref.js";
import type { PermissionEscalation } from "../sandbox/permission-call-types.js";
import {
  escalationAskReason,
  quotedJustification,
} from "../sandbox/review/permission-candidate.js";
import {
  type ApprovalsService,
  type ApprovalView,
  type CommandAskDetail,
  type CommandNetworkAskDetail,
  type GitAskView,
  type LoopbackAskDetail,
  networkAskHosts,
  type ServiceNetworkAskDetail,
} from "../tools/approvals.service.js";
import { type ToolInfo, toolInfo } from "../tools/info.js";
import type { ToolRegistry } from "../tools/registry.js";
import { type ChannelLocale, type ChannelPhrase, phrase } from "./phrases.js";

/** The longest call line of an approval card (characters, the ellipsis included). */
export const CARD_SUMMARY_MAX = 300;

/** The longest key argument quoted in a call line without a summary (its first line). */
export const KEY_ARG_MAX = 120;

/** 打码后替换成的文本。 */
const MASK = "***";

/** 出现即视为凭据的整词。 */
const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "credential",
  "credentials",
  "cookie",
  "authorization",
  "apikey",
]);
/** 作为最后一个词时视为凭据（`access_token`、`authToken`；`max_tokens`、`token_count` 不算）。 */
const SECRET_LAST_WORDS = new Set(["token", "secret", "password"]);
/** 与 `key` / `id` 相邻构成凭据的前一个词（`api_key`、`private-key`、`session_id`）。 */
const KEY_PREFIXES = new Set(["api", "access", "private", "secret", "signing", "client"]);

/** 参数名拆成小写单词：驼峰与 `_` `-` `.` 空格都是分隔。 */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "");
}

/**
 * 看起来是凭据的参数名（按整词判断，避免误伤 `max_tokens` 这类键）：其值在 IM 卡片里打码。
 * 工具参数由模型生成，内核没有「本次注入的凭据」可比对（那是工具结果的打码方式，见 tools/redact.ts），
 * 这里按键名兜底，再由调用方按连接密钥的值打码——IM 消息会留在第三方平台上。
 */
export function isSecretKey(key: string): boolean {
  const ws = words(key);
  const last = ws[ws.length - 1];
  if (ws.some((w) => SECRET_WORDS.has(w))) return true;
  if (last !== undefined && SECRET_LAST_WORDS.has(last)) return true;
  for (let i = 1; i < ws.length; i++) {
    const w = ws[i] as string;
    const prev = ws[i - 1] as string;
    if (w === "key" && KEY_PREFIXES.has(prev)) return true;
    if (w === "id" && prev === "session") return true;
  }
  return false;
}

/** 递归复制，键名像凭据的值替换为 `***`。 */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = isSecretKey(k) ? MASK : maskSecrets(v);
    return out;
  }
  return value;
}

const cut = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

const firstLine = (s: string) =>
  s
    .split(/\r?\n/)
    .find((l) => l.trim() !== "")
    ?.trim() ?? "";

const valueText = (v: unknown): string => {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
};

/**
 * The key argument of a call, as the web's tool row picks it: the first declared key argument
 * present, else the first string input other than `description`. Credential-like keys are skipped
 * (see {@link isSecretKey}); the value's first line, cut to {@link KEY_ARG_MAX}.
 */
export function keyArgument(input: unknown, keyArgs: readonly string[]): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const rec = input as Record<string, unknown>;
  // a structured value is shown as compact JSON with nested credential-like keys masked
  const pick = (v: unknown) => {
    const line = firstLine(valueText(maskSecrets(v)));
    return line === "" ? undefined : cut(line, KEY_ARG_MAX);
  };
  for (const k of keyArgs) {
    if (Object.hasOwn(rec, k) && rec[k] !== undefined && !isSecretKey(k)) {
      const v = pick(rec[k]);
      if (v !== undefined) return v;
    }
  }
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string" && k !== "description" && !isSecretKey(k)) {
      const line = pick(v);
      if (line !== undefined) return line;
    }
  }
  return undefined;
}

/**
 * The approval card's one line about the call (maintainer decision 2026-11-08: what the web
 * shows, never the raw input, which may hold a whole prompt and is seen by everyone in a group):
 * the kernel-rendered summary in the card's language (Platform operations, per-call policies),
 * else the tool's declared title and key argument (`Title: arg`, either alone), else "". Redacted
 * by `redact` (the connection's secret values), cut to {@link CARD_SUMMARY_MAX}. The full input is
 * behind the card's web link.
 */
export function callSummary(
  v: Pick<ApprovalView, "summary" | "input">,
  display: Pick<ToolInfo, "title" | "keyArgs"> | undefined,
  locale: ChannelLocale,
  redact: (s: string) => string = (s) => s,
): string {
  let line: string;
  if (v.summary !== null) {
    line = v.summary[locale];
  } else {
    const title = display?.title?.trim() || undefined;
    const arg = keyArgument(v.input, display?.keyArgs ?? []);
    line = title !== undefined && arg !== undefined ? `${title}: ${arg}` : (title ?? arg ?? "");
  }
  return cut(redact(line), CARD_SUMMARY_MAX);
}

/** A byte count as people read it (`1.5 KB`). */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

/**
 * The approval card's line about the file a call takes in place of an upload (platform web parity
 * spec §5): name, size and the first 12 hex of the sha256, as text (IM shows no thumbnail). The
 * name is a person's file name: one line, no backticks, redacted, cut.
 */
export function fileLine(
  f: Pick<FileCardDetail, "name" | "size" | "sha256">,
  locale: ChannelLocale,
  redact: (s: string) => string = (s) => s,
): string {
  const name = cut(redact(f.name.replace(/[\r\n`]+/g, " ").trim()), 80);
  return phrase("approvalFile", locale)
    .replace("{name}", name)
    .replace("{size}", humanSize(f.size))
    .replace("{sha}", f.sha256.slice(0, 12));
}

/** 去掉末尾斜杠的 `http.publicUrl`；未配置返回 undefined。 */
export function webBase(publicUrl: string | undefined): string | undefined {
  return publicUrl ? publicUrl.replace(/\/+$/, "") : undefined;
}

/** 会话的网页链接（与审批详情的 `conversationPath` 一致：`/chat/<id>`，不含语言前缀）。 */
export const conversationUrl = (base: string, conversationId: string) =>
  `${base}/chat/${conversationId}`;

/** 个人连接页里某个连接器的位置（与网页 ConnectCard 的链接一致）。 */
export const connectUrl = (base: string, connectorId: string) =>
  `${base}/account/connections#connector-${encodeURIComponent(connectorId)}`;

const PLATFORM_KEY_PREFIX = "Platform:";

/**
 * The tool as the card names it (tool naming spec §7): a builtin by its name; a connector or
 * extension tool as `<display name> [<tool>]` (the connector's name, the plugin's display name in
 * the card's language), the way the web labels it.
 */
export function approvalToolName(
  v: Pick<ApprovalView, "toolKey" | "toolName" | "connector" | "extension">,
  locale: ChannelLocale,
): string {
  // a Platform call is keyed `Platform:<operation>`: the label names the operation
  if (v.toolKey.startsWith(PLATFORM_KEY_PREFIX)) {
    return `Platform [${v.toolKey.slice(PLATFORM_KEY_PREFIX.length)}]`;
  }
  // `toolName` is already the connector's own name for its tool
  if (v.connector) return `${v.connector.name} [${v.toolName}]`;
  const parsed = parseToolKey(v.toolKey);
  const tool = parsed && parsed.kind !== "builtin" ? parsed.tool : v.toolName;
  if (v.extension) return `${v.extension.displayName[locale]} [${tool}]`;
  return v.toolKey;
}

export interface CardDeps {
  db: KernelSchemaDb;
  approvals: Pick<ApprovalsService, "describe">;
  /** The tools' display metadata (title, key arguments) for a call without a summary. */
  registry: Pick<ToolRegistry, "builtinSpecs" | "extensionToolSpecs">;
}

/** 账号显示名；不存在返回 undefined。 */
async function displayName(
  db: KernelSchemaDb,
  accountId: string | null,
): Promise<string | undefined> {
  if (accountId === null) return undefined;
  const r = await db
    .selectFrom("accounts")
    .select("display_name")
    .where("id", "=", accountId)
    .executeTakeFirst();
  return r?.display_name || undefined;
}

/** What a network ask's card shows instead of a tool call (network ask-to-allow spec §6.4, §6.5). */
export interface NetworkCardText {
  title: string;
  inputPreview: string;
  scopeLabels: Partial<Record<"once" | "session" | "always", string>>;
}

/** What a network ask's card reads: a command's or a device service's view, its `appliesAt` optional. */
type NetworkCardDetail =
  | (Pick<CommandNetworkAskDetail, "kind" | "hosts" | "command" | "class"> &
      Partial<Pick<CommandNetworkAskDetail, "appliesAt">>)
  | (Pick<ServiceNetworkAskDetail, "kind" | "hosts" | "url"> &
      Partial<Pick<ServiceNetworkAskDetail, "appliesAt">>)
  | Pick<LoopbackAskDetail, "kind" | "port" | "url" | "database">;

/**
 * A network ask's card text (a loopback port ask's: its port and the session choice; a device
 * service's: browser use spec §7.1, its own title and a note
 * that open network mode stops the asks): the title names the host (or the number of hosts); the preview lists
 * the hosts, then the command clipped to {@link CARD_SUMMARY_MAX}, for several hosts that the
 * decision applies to all of them (an IM card has no per-host choice) and, when `scopes` offers
 * "add to this device's list", when that applies (device-provider spec §6.3). Model-controlled
 * values are redacted by `redact` (the connection's secret values); the description stays on the
 * web.
 */
export function networkCardText(
  detail: NetworkCardDetail,
  locale: ChannelLocale,
  redact: (s: string) => string = (s) => s,
  scopes: readonly string[] = [],
): NetworkCardText {
  // a loopback port ask: the port, then what it holds (a database port) or the page, and one
  // choice, for this conversation (browser loopback port grants)
  if (detail.kind === "loopback") {
    const preview = detail.database
      ? phrase("loopbackDatabase", locale)
      : cut(redact((detail.url ?? "").trim()), CARD_SUMMARY_MAX);
    return {
      title: phrase("loopbackTitle", locale).replace("{port}", String(detail.port)),
      inputPreview: preview,
      scopeLabels: { session: phrase("loopbackAllow", locale) },
    };
  }
  const service = detail.kind === "service";
  const hosts = [...new Set(networkAskHosts(detail).map(redact))];
  const title =
    hosts.length === 1
      ? phrase(service ? "networkServiceTitle" : "networkTitleOne", locale).replace(
          "{host}",
          hosts[0] as string,
        )
      : phrase("networkTitleMany", locale).replace("{n}", String(hosts.length));
  // Private command text belongs only in the signed-in review, even for an unfiltered input.
  const preview = detail.kind === "service" ? detail.url : detail.command;
  const command =
    detail.kind !== "service" && detail.class === "private"
      ? ""
      : cut(redact((preview ?? "").trim()), CARD_SUMMARY_MAX);
  const applies =
    scopes.includes("always") && detail.appliesAt !== undefined
      ? phrase("networkAppliesLine", locale)
          .replace("{label}", phrase("networkAddToDevice", locale))
          .replace("{applies}", phrase(`networkApplies.${detail.appliesAt}`, locale))
      : null;
  return {
    title,
    inputPreview: [
      ...hosts,
      ...(command !== "" ? ["", command] : []),
      ...(hosts.length > 1 ? ["", phrase("networkAllHosts", locale)] : []),
      ...(applies !== null ? ["", applies] : []),
      ...(service ? ["", phrase("networkServiceNote", locale)] : []),
    ].join("\n"),
    // what the device's provider enforces: a run grant, the device's own list, or both
    scopeLabels: {
      once: phrase("networkAllowOnce", locale),
      always: phrase("networkAddToDevice", locale),
    },
  };
}

/**
 * A git push ask's card text (sandbox git credentials spec §7): the title names the repository;
 * the preview is `<host>/<repo>`, the refs (`refs/heads/` dropped) and the command clipped to
 * {@link CARD_SUMMARY_MAX}. Model-controlled values are redacted by `redact`.
 */
export function gitCardText(
  detail: Pick<GitAskView, "host" | "repo" | "refs" | "command">,
  locale: ChannelLocale,
  redact: (s: string) => string = (s) => s,
): NetworkCardText {
  const repo = redact(detail.repo);
  const refs = detail.refs.map((r) => redact(r.replace(/^refs\/heads\//, "")));
  const command = cut(redact((detail.command ?? "").trim()), CARD_SUMMARY_MAX);
  return {
    title: phrase("gitTitle", locale).replace("{repo}", repo),
    inputPreview: [
      `${redact(detail.host)}/${repo}`,
      ...(refs.length > 0 ? [refs.join(", ")] : []),
      ...(command !== "" ? ["", command] : []),
    ].join("\n"),
    scopeLabels: {
      once: phrase("gitAllowOnce", locale),
      always: phrase("gitAllowAlways", locale),
    },
  };
}

/**
 * A command review ask's card text (auto mode spec §5.4): the title asks to run the command (a
 * write or read: to write or read the file), the preview is the review's reason (a directory
 * crossing of a file: a line in the card's language) and the held command clipped to
 * {@link CARD_SUMMARY_MAX} (a file ask: its target path). The scopes are the approval's; `session` is
 * labelled only when offered. Model-controlled values are redacted by `redact`.
 */
function escalationLines(
  escalation: PermissionEscalation,
  detail: { workingRoot?: string; reason: string },
  reason: string,
  locale: ChannelLocale,
  redact: (s: string) => string,
): string[] {
  const lines = [phrase("escalationLine", locale)];
  if (escalation.background === true) {
    lines.push(
      escalation.maxSeconds !== undefined
        ? phrase("escalationBackgroundLimit", locale).replace(
            "{minutes}",
            String(Math.ceil(escalation.maxSeconds / 60)),
          )
        : phrase("escalationBackground", locale),
    );
  }
  if (detail.workingRoot !== undefined) {
    lines.push(phrase("escalationCwd", locale).replace("{dir}", redact(detail.workingRoot)));
  }
  lines.push(
    phrase("escalationJustification", locale).replace(
      "{text}",
      cut(redact(quotedJustification(escalation.justification)), CARD_SUMMARY_MAX),
    ),
  );
  if (detail.reason.trim() !== escalationAskReason(escalation)) {
    lines.push(reason);
  }
  return lines;
}

function commandCardTitleKey(
  write: boolean,
  file: boolean,
  escalation: PermissionEscalation | undefined,
): ChannelPhrase {
  if (write) return "commandWriteTitle";
  if (file) return "commandReadTitle";
  if (escalation?.background === true) return "escalationBackgroundTitle";
  if (escalation) return "escalationTitle";
  return "commandTitle";
}

export function commandCardText(
  detail: Pick<CommandAskDetail, "kind" | "command" | "reason" | "permissionScope"> & {
    path?: string;
    escalation?: PermissionEscalation;
    workingRoot?: string;
  },
  scopes: readonly string[],
  locale: ChannelLocale,
  redact: (s: string) => string = (s) => s,
): NetworkCardText {
  const write = detail.kind === "write";
  // a file ask (write or read) names its target path; the command text there is the tool key
  const file = detail.kind !== "command";
  const text = file ? (detail.path ?? detail.command) : detail.command;
  const shown = cut(redact(text.trim()), CARD_SUMMARY_MAX);
  // a file crossing (a directory outside the scope) is worded from its kind in the card's
  // language; the kernel's English reason is model-facing text, kept for every other ask
  const reason =
    file && detail.permissionScope !== undefined
      ? phrase(write ? "commandWriteLine" : "commandReadLine", locale)
      : cut(redact(detail.reason.trim()), CARD_SUMMARY_MAX);
  const escalation = file ? undefined : detail.escalation;
  // an escalation states the crossing from its own facts, never from the reason alone (a review
  // model's ask may word the reason any way); the reason follows only when it adds something
  const lines = escalation ? escalationLines(escalation, detail, reason, locale, redact) : [reason];
  return {
    title: phrase(commandCardTitleKey(write, file, escalation), locale),
    inputPreview: [...lines, ...(shown !== "" ? ["", shown] : [])].join("\n"),
    scopeLabels: {
      ...(scopes.includes("once") ? { once: phrase("commandAllowOnce", locale) } : {}),
      ...(scopes.includes("session") ? { session: phrase("commandAllowSession", locale) } : {}),
    },
  };
}

/**
 * The web handoff for approvals with person fields and for site approvals. The channel gets a
 * link to the conversation and the sensitive request stays on the web.
 */
export async function personFieldsCard(
  d: CardDeps,
  approvalId: string,
  base: string,
  locale: ChannelLocale,
  product = "Capybara",
): Promise<Extract<ChannelCard, { kind: "bind" }> | undefined> {
  const v = await d.approvals.describe(approvalId);
  if (v?.status === "pending" && (v.command?.machineId || v.detail?.machineId)) {
    return {
      kind: "bind",
      purpose: "review",
      text: phrase("deviceApprovalOnWeb", locale, product),
      url: `${base}${v.conversationPath}${v.conversationPath.includes("?") ? "&" : "?"}approval=${encodeURIComponent(v.id)}`,
    };
  }
  if (v?.kind === "network" && v.detail?.kind === "site") {
    return {
      kind: "bind",
      purpose: "review",
      text: phrase("siteApprovalOnWeb", locale),
      url: `${base}${v.conversationPath}`,
    };
  }
  const n = v?.personFields?.length ?? 0;
  if (!v || n === 0) return undefined;
  return {
    kind: "bind",
    purpose: "input",
    text:
      n === 1
        ? phrase("personFieldOnWeb", locale)
        : phrase("personFieldsOnWeb", locale).replace("{count}", String(n)),
    url: `${base}${v.conversationPath}`,
  };
}

/**
 * The approval card in the approval's current state; undefined when the approval does not exist.
 * A role escalation offers only "once". A network ask names its hosts and command, labels its
 * scopes and says when "add to this device's list" applies ({@link networkCardText}); a command
 * review ask names the review's reason and the held command (a write: its path) and labels its
 * scopes ({@link commandCardText}). `webUrl` = `http.publicUrl` + the conversation path.
 */
function specialApprovalText(
  v: NonNullable<Awaited<ReturnType<CardDeps["approvals"]["describe"]>>>,
  locale: ChannelLocale,
  redact?: (s: string) => string,
): NetworkCardText | null {
  if (v.kind === "network" && v.detail !== null && v.detail.kind !== "site") {
    return networkCardText(v.detail, locale, redact, v.scopes);
  }
  if (v.kind === "git" && v.git != null) {
    return gitCardText(v.git, locale, redact);
  }
  if (v.kind === "command" && v.command !== null) {
    return commandCardText(v.command, v.scopes, locale, redact);
  }
  return null;
}

export async function approvalCard(
  d: CardDeps,
  approvalId: string,
  base: string,
  locale: ChannelLocale,
  redact?: (s: string) => string,
): Promise<Extract<ChannelCard, { kind: "approval" }> | undefined> {
  const v = await d.approvals.describe(approvalId);
  // Web-only approvals use the bind link from personFieldsCard.
  if (
    !v ||
    v.kind === "secure_input" ||
    v.detail?.kind === "site" ||
    (v.status === "pending" && (v.command?.machineId || v.detail?.machineId))
  )
    return undefined;
  const decidedBy = await displayName(d.db, v.decidedBy);
  // a network, git or command ask names what it asks about instead of a tool call (same shape)
  const special = specialApprovalText(v, locale, redact);
  const serviceAsk =
    v.kind === "network" && (v.detail?.kind === "service" || v.detail?.kind === "loopback");
  const display =
    v.summary === null && special === null
      ? (await toolInfo({ db: d.db, registry: d.registry }, v.orgId, [v.toolKey]))[0]
      : undefined;
  let denyReason: string | undefined;
  if (v.status === "denied" && v.denyReason !== null && v.denyReason !== "") {
    denyReason = redact ? redact(v.denyReason) : v.denyReason;
  }
  return {
    kind: "approval",
    id: v.id,
    title: special?.title ?? phrase("approvalTitle", locale),
    // the label carries the source, so no separate appName (renderers would repeat it); a
    // command's network ask and a command ask ran in Bash, a device service's ask (network or
    // loopback port) names the extension's tool that asked
    toolName: special !== null && !serviceAsk ? "Bash" : approvalToolName(v, locale),
    agentName: v.agent?.name ?? phrase("directChat", locale),
    // the field keeps its contract name; it carries the call line (a network ask's hosts and
    // command, a command ask's reason and command), never the raw input
    inputPreview:
      special?.inputPreview ??
      [
        callSummary(v, display, locale, redact),
        ...(v.file !== undefined ? [fileLine(v.file, locale, redact)] : []),
      ]
        .filter((l) => l !== "")
        .join("\n"),
    // the scopes the approval allows (the kernel stores them for per-call policies); a network,
    // git or command ask offers only those it labels
    scopes:
      special !== null ? v.scopes.filter((k) => Object.hasOwn(special.scopeLabels, k)) : v.scopes,
    // the labels of the scopes offered only
    ...(special !== null && {
      scopeLabels: Object.fromEntries(
        Object.entries(special.scopeLabels).filter(([k]) => (v.scopes as string[]).includes(k)),
      ),
    }),
    expiresAt: v.expiresAt,
    state: v.status === "superseded" ? "cancelled" : v.status,
    ...(decidedBy !== undefined && { decidedBy }),
    // a denial's reason, as the web shows it (UI refresh B); redacted like the input
    ...(denyReason !== undefined && { denyReason }),
    webUrl: `${base}${v.conversationPath}`,
  };
}

/** 答案摘要：每个字段的值（多选用逗号连接），多个字段用分号分隔。 */
export function answerSummary(answer: FormAnswer | null): string | undefined {
  if (answer === null) return undefined;
  const parts = Object.values(answer).map((v) => (Array.isArray(v) ? v.join(", ") : String(v)));
  return parts.length === 0 ? undefined : parts.join("; ");
}

/** 提问卡片。不能在 IM 内作答的表单（`questionRenderableInline` 为 false）由渠道只渲染网页链接。 */
export function questionCard(
  questionId: string,
  form: InputForm,
  state: Extract<ChannelCard, { kind: "question" }>["state"],
  webUrl: string,
  answer: FormAnswer | null = null,
  /** A pending card of the delivered conversation's own run: a text reply also works (§10.2). */
  textReply?: "plain" | "mention",
): Extract<ChannelCard, { kind: "question" }> {
  const summary = answerSummary(answer);
  return {
    kind: "question",
    id: questionId,
    form,
    state,
    ...(summary !== undefined && { answerSummary: summary }),
    webUrl,
    ...(state === "pending" && textReply !== undefined && { textReply }),
  };
}

/** Present pending approvals as web links and retain inline question forms. */
export function cardMessage(text: string, card: ChannelCard): OutboundMessage {
  if (card.kind === "approval" && card.state === "pending") {
    const separator = card.webUrl.includes("?") ? "&" : "?";
    const url = `${card.webUrl}${separator}${card.kind}=${encodeURIComponent(card.id)}`;
    return { text, cards: [{ kind: "bind", purpose: "review", text, url }] };
  }
  return { text, cards: [card] };
}
