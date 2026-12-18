import type { Logger } from "@capybara-hq/plugin-sdk";
import { type DestinationStream, pino } from "pino";
import { prettyFactory } from "pino-pretty";
import { secretScalars } from "./config/fields.js";
import { logContext } from "./log-context.js";
import { createLokiStream, type LokiOptions } from "./log-loki.js";

/** 日志级别，按严重程度递增。 */
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
const LEVELS = LOG_LEVELS;
/** 日志级别。 */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** 内核 logger：在插件 Logger 之上增加 debug、运行时改级别与登记需打码的密钥值。 */
export interface KernelLogger extends Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  readonly level: LogLevel;
  /** 修改级别；非法级别抛错且保持原级别。 */
  setLevel(level: string): void;
  /**
   * 登记部署方（运维）给的密钥值：内核配置与插件部署级配置里的 secret 字段。此后日志消息与字段里出现这些值都替换为
   * `[REDACTED]`（顶层的 `time` / `level` 不打码）。字符串与数字（转成字符串）登记，布尔不登记；
   * 数组与对象递归展开其中的标量；短于 4 个字符的值不登记（会误伤普通文本）。
   * 数值字段的字符串形式等于已登记值时同样打码。
   */
  addSecrets(values: readonly unknown[]): void;
  /**
   * 登记组织级插件配置里的密钥值（来源是组织管理员，不完全可信）：只登记长度 ≥ 12 的值，
   * 放在单独的有界集合里（默认最多 10000 个，满了淘汰最早登记的），防止任一租户用 `info` 这类短值
   * 遮蔽其他租户的日志，也防止集合无限增长；只在字段里打码，不动顶层 `msg`。展开规则同 `addSecrets`。
   */
  addOrgSecrets(values: readonly unknown[]): void;
  /**
   * 按已登记的密钥（部署方与组织来源，同日志字段的规则）给一段文本打码；写到日志之外的地方（如 PG 里给后台看的
   * 报错说明）之前用。
   */
  redact(text: string): string;
  /** Waits until buffered records reached every output (Loki); never rejects. Call before exit. */
  flush(): Promise<void>;
  /**
   * A logger that adds `fields` to every record (e.g. `{ context: "RunWorker" }`); call fields cannot
   * overwrite them. It shares everything else with this logger: level, secrets, outputs.
   */
  child(fields: Record<string, string>): KernelLogger;
}

const REDACTED = "[REDACTED]";
const RESERVED = new Set(["time", "level", "msg"]);
/** 部署方密钥的最短登记长度：过短的值打码会误伤普通文本。 */
const MIN_SECRET_LEN = 4;
/** 组织来源密钥的最短登记长度。 */
const MIN_ORG_SECRET_LEN = 12;
/** 组织来源密钥集合的默认容量。 */
const ORG_SECRET_CAPACITY = 10_000;
/** 匹配器按前缀分桶的前缀长度（不超过两种最短登记长度）。 */
const PREFIX_LEN = MIN_SECRET_LEN;

/** Counts the candidate comparisons a matcher makes (tests). */
export interface MatcherProbes {
  count: number;
}

/**
 * The compiled redaction matcher. Values are bucketed by their first `PREFIX_LEN` characters; inside a
 * bucket, by length, one set per distinct length, longest first. At each position of the scanned
 * string it looks up the bucket once and probes each of its lengths once (a set lookup of the slice of
 * that length), keeping the longest hit; overlapping or adjacent hits merge and are replaced. The cost
 * grows with the string's length and the number of distinct lengths in a bucket, never with the
 * number of registered values: many secrets sharing a prefix (`sk-proj-`, `ghp_`) cost no more.
 */
function compileMatcher(values: Iterable<string>, probes?: MatcherProbes): (s: string) => string {
  const byPrefix = new Map<string, Map<number, Set<string>>>();
  for (const v of values) {
    const key = v.slice(0, PREFIX_LEN);
    let byLen = byPrefix.get(key);
    if (!byLen) {
      byLen = new Map();
      byPrefix.set(key, byLen);
    }
    const set = byLen.get(v.length);
    if (set) set.add(v);
    else byLen.set(v.length, new Set([v]));
  }
  if (byPrefix.size === 0) return (s) => s;
  const buckets = new Map<string, { lens: number[]; sets: Set<string>[] }>();
  for (const [key, byLen] of byPrefix) {
    const lens = [...byLen.keys()].sort((a, c) => c - a);
    buckets.set(key, { lens, sets: lens.map((l) => byLen.get(l) as Set<string>) });
  }
  const longest = (s: string, i: number): number => {
    const b = buckets.get(s.slice(i, i + PREFIX_LEN));
    if (!b) return 0;
    const room = s.length - i;
    for (let k = 0; k < b.lens.length; k++) {
      const len = b.lens[k] as number;
      if (len > room) continue;
      if (probes) probes.count++;
      if ((b.sets[k] as Set<string>).has(s.slice(i, i + len))) return len;
    }
    return 0;
  };
  return (s) => {
    if (s.length < PREFIX_LEN) return s;
    // Record the longest hit [i, i + len) at every position without skipping ahead (skipping would
    // let an earlier secret swallow the start of an overlapping later one and leave its rest in
    // clear text); overlapping or adjacent hits merge into one [REDACTED].
    let out = "";
    let last = 0;
    let runStart = -1;
    let runEnd = -1;
    for (let i = 0; i <= s.length - PREFIX_LEN; i++) {
      const len = longest(s, i);
      if (len === 0) continue;
      const end = i + len;
      if (runStart >= 0 && i <= runEnd) {
        if (end > runEnd) runEnd = end;
        continue;
      }
      if (runStart >= 0) {
        out += s.slice(last, runStart) + REDACTED;
        last = runEnd;
      }
      runStart = i;
      runEnd = end;
    }
    if (runStart < 0) return s;
    return out + s.slice(last, runStart) + REDACTED + s.slice(runEnd);
  };
}

/**
 * 用与 logger 相同的匹配器打码任意文本（工具结果等不经过日志的内容用）：展开规则同 `addOrgSecrets`
 * （URL 形式的值另登记 `user:password@` 片段），只取长度 ≥ `minLength` 的值（默认 12，同组织来源密钥；
 * 不得小于匹配器的分桶前缀长度 4）。没有可用的值时原样返回。
 */
export function createRedactor(
  values: readonly unknown[],
  minLength: number = MIN_ORG_SECRET_LEN,
): (s: string) => string {
  const min = Math.max(minLength, PREFIX_LEN);
  const set = new Set<string>();
  for (const v of secretScalars(values)) {
    for (const s of expandSecret(v)) if (s.length >= min) set.add(s);
  }
  return compileMatcher(set);
}

function isLevel(v: string): v is LogLevel {
  return (LEVELS as readonly string[]).includes(v);
}

function parseLevel(v: string): LogLevel {
  if (!isLevel(v)) throw new Error(`invalid log level "${v}" (expected ${LEVELS.join(", ")})`);
  return v;
}

/**
 * URL 形式的密钥（连接串）另外登记 `user:password@` 片段：同一凭据可能以别的 host / 参数出现。
 * 不单独登记裸密码——开发环境常见「密码 = 用户名 = 库名 = schema 名」，会把正常字段全部打码。
 */
function expandSecret(value: string): string[] {
  const out = [value];
  try {
    const u = new URL(value);
    if (u.password) out.push(`${u.username}:${u.password}@`);
  } catch {
    // 不是 URL
  }
  return out;
}

/** Console format: `pretty` (pino-pretty), `json`, or `auto` (pretty on a TTY). */
export const LOG_FORMATS = ["auto", "pretty", "json"] as const;
/** Console format. */
export type LogFormat = (typeof LOG_FORMATS)[number];

/** A minimal writable the console output goes to (`process.stdout` by default). */
export interface LogOutput {
  write(chunk: string): unknown;
  /** A stream's `error` event (EPIPE when its reader is gone). */
  on?(event: "error", listener: (err: unknown) => void): unknown;
}

/** Options of {@link createLogger}. */
export interface LoggerOptions {
  /**
   * Receives every record as one JSON line (no trailing newline) instead of the console; the
   * console format is ignored. Used by tests and embedders that collect records themselves.
   */
  write?: (line: string) => void;
  /** Console format; default `auto`. */
  format?: LogFormat;
  /** Console stream; default `process.stdout`. */
  out?: LogOutput;
  /** Whether the console is a terminal (picks `auto` and colors); default `process.stdout.isTTY`. */
  isTTY?: boolean;
  /**
   * Pretty output in colors; default: `FORCE_COLOR` (set and not `0`) turns them on, `NO_COLOR` off,
   * else a TTY. `pnpm dev:kernel` forces them, since its output goes through `tee`.
   */
  colors?: boolean;
  /** Also push every record to Loki. */
  loki?: LokiOptions;
  /** Fields on every record (e.g. `role`); log calls cannot overwrite them. */
  base?: Record<string, string>;
  /** Capacity of the org secret set (tests). */
  orgSecretCapacity?: number;
  /** Called on every matcher rebuild (tests). */
  onMatcherBuild?: () => void;
  /** Counts the candidate comparisons the matchers make (tests). */
  matcherProbes?: MatcherProbes;
}

/** Fields shown in the pretty prefix instead of the lines below, in this order. */
const PREFIX_FIELDS = ["traceId", "reqId", "queue", "jobId", "runId", "context", "plugin"] as const;
/**
 * pino-pretty's message format, the octok layout:
 * `[pid=…] - [traceId=…] [reqId=…] [context=…] msg`, each bracket only when present.
 */
function prettyMessage(log: Record<string, unknown>, messageKey: string): string {
  const parts = [`[pid=${process.pid}] -`];
  for (const k of PREFIX_FIELDS) {
    const v = log[k];
    if (typeof v === "string" || typeof v === "number") parts.push(`[${k}=${v}]`);
  }
  parts.push(String(log[messageKey] ?? ""));
  return parts.join(" ");
}

/** The HTTP access record (`http/app.ts`) as one sentence: method, path, status and duration. */
function foldAccessLine(log: Record<string, unknown>): Record<string, unknown> {
  if (log.msg !== "request" || typeof log.method !== "string" || typeof log.url !== "string") {
    return log;
  }
  const { method, url, status, ms, ...rest } = log;
  return { ...rest, msg: `${method} ${url} ${status} ${ms}ms` };
}

function colorsOn(opts: LoggerOptions, isTTY: boolean): boolean {
  if (opts.colors !== undefined) return opts.colors;
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== "0") return true;
  if (process.env.NO_COLOR) return false;
  return isTTY;
}

/**
 * Process-wide registry of console outputs that already carry our EPIPE guard, keyed by stream
 * object so repeated `createLogger` calls — including across module reloads in one worker process
 * — attach at most one `error` listener to a shared output such as `process.stdout`.
 */
const CONSOLE_OUTPUTS = Symbol.for("capybara.kernel.log.consoleOutputs");

interface ConsoleOutputState {
  broken: boolean;
}

function consoleOutputState(target: LogOutput): ConsoleOutputState {
  const host = globalThis as { [CONSOLE_OUTPUTS]?: WeakMap<LogOutput, ConsoleOutputState> };
  host[CONSOLE_OUTPUTS] ??= new WeakMap();
  const existing = host[CONSOLE_OUTPUTS].get(target);
  if (existing) return existing;
  const state: ConsoleOutputState = { broken: false };
  host[CONSOLE_OUTPUTS].set(target, state);
  // A console whose reader is gone (the `tee` of `pnpm dev:kernel` stopped by Ctrl-C, a closed
  // pipe) fails every write with EPIPE. Unhandled, each failure is an uncaught exception the
  // process guard logs, which writes again: an endless chain that starves the event loop. So the
  // first stream error ends console output for good (Loki, when configured, still gets records).
  target.on?.("error", () => {
    state.broken = true;
  });
  return state;
}

function consoleStream(opts: LoggerOptions): DestinationStream {
  if (opts.write) {
    const write = opts.write;
    // pino hands each record as one string ending in "\n"
    return { write: (s: string) => write(s.endsWith("\n") ? s.slice(0, -1) : s) };
  }
  const format = opts.format ?? "auto";
  if (!(LOG_FORMATS as readonly string[]).includes(format)) {
    throw new Error(`invalid log.format "${format}" (expected ${LOG_FORMATS.join(", ")})`);
  }
  const target = opts.out ?? process.stdout;
  const state = consoleOutputState(target);
  const out = {
    write: (s: string) => {
      if (!state.broken) target.write(s);
    },
  };
  const isTTY = opts.isTTY ?? process.stdout.isTTY === true;
  const pretty = format === "pretty" || (format === "auto" && isTTY);
  if (!pretty) return { write: (s: string) => out.write(s) };
  const colors = colorsOn(opts, isTTY);
  // In process (no worker thread): pino-pretty formats each record synchronously. The layout follows
  // octok's buildPinoPrettyOptions: full local time, colored level, the bracket prefix, and
  // the remaining fields as indented `key: value` lines below the message (errors with their stack).
  const format_ = prettyFactory({
    colorize: colors,
    colorizeObjects: colors,
    singleLine: false,
    translateTime: "SYS:standard",
    ignore: ["pid", "hostname", "role", "spanId", ...PREFIX_FIELDS].join(","),
    messageFormat: (log, messageKey) => prettyMessage(log, messageKey),
  });
  return {
    write: (s: string) => {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(s) as Record<string, unknown>;
      } catch {
        out.write(s);
        return;
      }
      out.write(format_(foldAccessLine(record)));
    },
  };
}

/**
 * Creates the kernel logger on pino. Each record is `{ time, level, msg, ...base, ...fields }` with
 * `level` the label and `time` ISO 8601; fields cannot overwrite time / level / msg or the base
 * fields; an Error becomes name / message / stack (and cause). Redaction happens before pino, so
 * every output sees the same redacted record: deployment secrets (`addSecrets`) in msg and every
 * field string, org secrets (`addOrgSecrets`) in fields only; level and time are never redacted.
 * The console gets pino-pretty or JSON lines per `opts.format`; `opts.write` replaces the console
 * with a JSON line sink.
 */
export function createLogger(level: string = "info", opts: LoggerOptions = {}): KernelLogger {
  let current = parseLevel(level);
  const base = opts.base ?? {};
  const reserved = new Set([...RESERVED, ...Object.keys(base)]);
  const orgCapacity = opts.orgSecretCapacity ?? ORG_SECRET_CAPACITY;
  /** 部署方密钥（数量由配置决定，不淘汰）。 */
  const secrets = new Set<string>();
  /** 组织来源密钥：Set 保持插入顺序，重复登记时移到末尾，满了从头淘汰（LRU）。 */
  const orgSecrets = new Set<string>();
  /** 字段用：两个集合的并集；任一集合变化后置空，下次打码时重建一次。 */
  let matcher: ((s: string) => string) | undefined;
  /** 顶层 msg 用：只含部署方密钥；部署方集合变化后置空。 */
  let deployMatcher: ((s: string) => string) | undefined;

  const redact = (s: string): string => {
    if (!matcher) {
      matcher = compileMatcher(new Set([...secrets, ...orgSecrets]), opts.matcherProbes);
      opts.onMatcherBuild?.();
    }
    return matcher(s);
  };
  /** 顶层 msg 只按部署方密钥打码：组织来源的值不能遮蔽日志消息。 */
  const redactMsg = (s: string): string => {
    if (!deployMatcher) {
      deployMatcher = compileMatcher(secrets, opts.matcherProbes);
      opts.onMatcherBuild?.();
    }
    return deployMatcher(s);
  };
  const isSecret = (v: string) => secrets.has(v) || orgSecrets.has(v);

  /** Redacts and serializes the fields to JSON (errors expanded, cycles cut). */
  const serialize = (entry: Record<string, unknown>): string => {
    const seen = new WeakSet<object>();
    return JSON.stringify(entry, (field, value: unknown) => {
      if (field === "viewerProof" || field.toLowerCase() === "sec-websocket-protocol")
        return REDACTED;
      if (typeof value === "string") return redact(value);
      if ((typeof value === "number" || typeof value === "bigint") && isSecret(String(value))) {
        return REDACTED;
      }
      if (value instanceof Error) {
        const e: Record<string, unknown> = {
          name: value.name,
          message: value.message,
          stack: value.stack,
        };
        if (value.cause !== undefined) e.cause = value.cause;
        return e;
      }
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      return value;
    });
  };

  const loki = opts.loki ? createLokiStream(opts.loki) : undefined;
  const sink = pino(
    {
      level: "debug",
      base,
      messageKey: "msg",
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      // request / job / trace fields of the current async context (log-context.ts)
      mixin: () => ({ ...logContext() }),
      // fields arrive already serialized: no pino serializers, no depth or size limits
      serializers: { err: (e: unknown) => e },
      depthLimit: Number.MAX_SAFE_INTEGER,
      edgeLimit: Number.MAX_SAFE_INTEGER,
    },
    // level filtering is ours (setLevel); every stream takes everything that got this far
    loki
      ? pino.multistream([
          { level: "debug", stream: consoleStream(opts) },
          { level: "debug", stream: loki },
        ])
      : consoleStream(opts),
  );

  const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (LEVELS.indexOf(lvl) < LEVELS.indexOf(current)) return;
    const entry: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields ?? {})) if (!reserved.has(k)) entry[k] = v;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(serialize(entry)) as Record<string, unknown>;
    } catch {
      obj = { logError: "unserializable fields" };
    }
    sink[lvl](obj, redactMsg(msg));
  };

  const root: KernelLogger = {
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    get level() {
      return current;
    },
    redact: (text) => redact(text),
    flush: async () => {
      await loki?.flush();
    },
    setLevel(l) {
      current = parseLevel(l);
    },
    addSecrets(values) {
      for (const v of secretScalars(values)) {
        for (const s of expandSecret(v)) {
          if (s.length >= MIN_SECRET_LEN && !secrets.has(s)) {
            secrets.add(s);
            matcher = undefined;
            deployMatcher = undefined;
          }
        }
      }
    },
    addOrgSecrets(values) {
      for (const v of secretScalars(values)) {
        for (const s of expandSecret(v)) {
          if (s.length < MIN_ORG_SECRET_LEN) continue;
          if (orgSecrets.has(s)) {
            // 刷新位置，不改变集合内容，无需重建匹配器
            orgSecrets.delete(s);
            orgSecrets.add(s);
            continue;
          }
          orgSecrets.add(s);
          while (orgSecrets.size > orgCapacity) {
            orgSecrets.delete(orgSecrets.values().next().value as string);
          }
          matcher = undefined;
        }
      }
    },
    // a method, so a wrapper of this logger (a test proxy) is the parent its children forward to
    child(fields) {
      return childLogger(this, fields);
    },
  };
  return root;
}

/**
 * A logger that adds `bound` to every record and forwards it to `parent`'s public methods (so a spy
 * on the parent sees its children's records); call fields cannot overwrite the bound ones.
 */
function childLogger(parent: KernelLogger, bound: Record<string, string>): KernelLogger {
  const merged = (fields?: Record<string, unknown>) => ({ ...fields, ...bound });
  const child: KernelLogger = {
    debug: (msg, fields) => parent.debug(msg, merged(fields)),
    info: (msg, fields) => parent.info(msg, merged(fields)),
    warn: (msg, fields) => parent.warn(msg, merged(fields)),
    error: (msg, fields) => parent.error(msg, merged(fields)),
    get level() {
      return parent.level;
    },
    setLevel: (level) => parent.setLevel(level),
    addSecrets: (values) => parent.addSecrets(values),
    addOrgSecrets: (values) => parent.addOrgSecrets(values),
    redact: (text) => parent.redact(text),
    flush: () => parent.flush(),
    child(fields) {
      return childLogger(this, fields);
    },
  };
  return child;
}
