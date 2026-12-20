/**
 * Setup checks (spec `2026-11-09-setup-guides-v2-design.md` §10): a check answers one question
 * about one target ("does this bot token work?") for a `::check` line of a setup guide. An
 * extension registers its checks in `setup` with `ctx.setup.check(id, def)`; each id must be
 * listed in `permissions.setupChecks`. The kernel runs a check only when a person or an agent asks
 * (never in the background), caches, single-flights and rate-limits it, and redacts the result.
 *
 * Contract rules (backed by review and kernel redaction, not by isolation: extensions are fully
 * trusted):
 * - A check never writes, at the third party or in Capybara, and stays cheap (one or two reads).
 * - Pass `signal` to every request; the kernel aborts it at {@link SETUP_CHECK_LIMITS}.timeoutMs.
 * - No retries inside the check: the person retries, retry policy is the kernel's.
 * - Never put a secret, or any part of one, in `reason` or `fix`: the result is shown to people
 *   and to models (the `Platform` tool returns it). The kernel replaces known secret values with
 *   `[REDACTED]` before caching or returning, but only as exact matches of whole values of 8
 *   characters or more: a prefix, suffix, shorter secret or transformed copy is not redacted.
 *
 * What a check receives is what the extension already receives for the same target, nothing more:
 * a channel connection's config (as `channel@1` `verify` and `connect` get it), a connector's
 * ids and OAuth client id, or the extension's own platform deployment config (as its `ctx.config`,
 * for the `extension-deployment` place, run only by a super admin). A check never gets the OAuth client secret or a member's token; those
 * stay with the kernel and the connector extension's `auth()` (decided 2026-11-09).
 */
import type { SetupGuidePlace } from "./setup-guide.js";

/**
 * `ok`: verified now. `failing`: verified wrong (needs a reason; should have a fix). `unknown`:
 * could not tell (third party down, rate limited, the check does not apply yet); never a failure
 * the person must act on.
 */
export type SetupCheckStatus = "ok" | "failing" | "unknown";

/** Plain text in English (required) and optionally Chinese; rendered as text, never Markdown. */
export interface SetupCheckText {
  readonly en: string;
  readonly zh?: string;
}

/**
 * The answer of a check. There is deliberately no structured details field: a result has nowhere
 * for a token to hide. {@link validateSetupCheckResult} refuses any other key.
 */
export interface SetupCheckResult {
  readonly status: SetupCheckStatus;
  /** Why, in a sentence. At most `reasonChars` per language. Required when `failing`. */
  readonly reason?: SetupCheckText;
  /** What to do when failing. At most `fixChars` per language. */
  readonly fix?: SetupCheckText;
}

/**
 * What a check is about. The kernel builds it field by field; it only ever names targets of the
 * check's own plugin (a channel connection on the plugin, a connector made from one of its
 * templates, the plugin's own deployment).
 */
export type SetupCheckTarget =
  | {
      readonly kind: "channel-connection";
      readonly connectionId: string;
      /** Only for a reviewed Slack check. The host selects the probe by the current check ID. */
      readonly probe?: (signal: AbortSignal) => Promise<{
        ok: boolean;
        botId?: string;
        error?:
          | "invalid_auth"
          | "not_authed"
          | "token_revoked"
          | "token_expired"
          | "account_inactive"
          | "missing_scope"
          | "not_allowed_token_type"
          | "ratelimited"
          | "unavailable";
        scopes?: readonly string[];
        teamId?: string;
        enterpriseInstall?: boolean;
      }>;
      /** Public connection config and presence flags for a brokered check. */
      readonly credentialPresent?: Readonly<Record<string, boolean>>;
      readonly config: unknown;
    }
  | {
      readonly kind: "connector";
      readonly connectorId: string;
      readonly templateId: string;
      /** The OAuth client id when the template uses a manual client; never the client secret. */
      readonly clientId: string | null;
      /** The viewing member's account, for member-audience checks; never their token. */
      readonly accountId: string | null;
    }
  | {
      readonly kind: "extension-deployment";
      /** The check's own plugin. */
      readonly plugin: string;
      /** The extension's platform deployment config as its `ctx.config` holds it, secrets included. */
      readonly config: unknown;
    };

/** What `run` receives. */
export interface SetupCheckArgs {
  /** Available only during a reviewed Ark listing or deployment check. */
  readonly arkDiscovery?: import("./vendor-region.js").ArkDiscovery;
  /** The org the check runs for; null for the `extension-deployment` place (the platform). */
  readonly orgId: string | null;
  /**
   * The extension's effective config for the org (platform config plus the org's copy); for the
   * `extension-deployment` place, its platform deployment config.
   */
  readonly config: unknown;
  readonly locale: "en" | "zh";
  /** The guide's mode (`long_connection`, `webhook`), or null when the place has none. */
  readonly mode: string | null;
  readonly target: SetupCheckTarget;
  /** Aborted at the kernel's timeout or when the extension is disposed. Pass it to every request. */
  readonly signal: AbortSignal;
}

/** A check registered with `ctx.setup.check`. */
export interface SetupCheckDefinition {
  /** The place whose guides may use the check; the kernel runs it only for targets of that place. */
  place: SetupGuidePlace;
  /** Never writes, passes `signal` on, does not retry, never puts a secret in the result. */
  run(args: SetupCheckArgs): Promise<SetupCheckResult>;
}

/**
 * A check id an extension declares and registers. Ids with `:` belong to the kernel
 * (`capybara:*`), so an extension cannot shadow a kernel check.
 */
export const SETUP_CHECK_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Limits of setup checks (spec §10.5). Characters are UTF-16 code units. */
export const SETUP_CHECK_LIMITS = Object.freeze({
  /** Per run; the kernel aborts `signal` and records `unknown`. */
  timeoutMs: 10_000,
  /** Characters of `reason`, per language. */
  reasonChars: 300,
  /** Characters of `fix`, per language. */
  fixChars: 500,
  /** A cached result stays fresh this long (and for the same input fingerprint). */
  freshMs: 300_000,
  /** A forced rerun of one check and target at most this often. */
  cooldownMs: 10_000,
  /** Concurrent runs per org across all replicas. */
  orgConcurrency: 8,
  /** Run requests per account per minute. */
  perAccountPerMinute: 30,
  /** Ids in `permissions.setupChecks`. */
  idsPerExtension: 32,
} as const);

const STATUSES: readonly unknown[] = ["ok", "failing", "unknown"];
const RESULT_KEYS: ReadonlySet<PropertyKey> = new Set(["status", "reason", "fix"]);
const TEXT_KEYS: ReadonlySet<PropertyKey> = new Set(["en", "zh"]);
// C0 controls except tab, LF, CR; DEL; C1 controls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
// Bidi embeddings, overrides and isolates reorder what a reader sees (Trojan Source); the marks
// (LRM, RLM, ALM) stay allowed, real right-to-left names carry them.
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069]/;
// Line and paragraph separators: invisible line breaks in plain text.
const SEPARATOR_RE = /[\u2028\u2029]/;
// A surrogate without its pair: not valid Unicode, and PostgreSQL jsonb refuses it.
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// A key short and plain enough to name in a problem; others are not echoed, because the problem is
// logged and a truncated echo of a secret-valued key would slip past value redaction.
const ECHO_KEY_RE = /^[A-Za-z0-9_-]{1,32}$/;

type Problem = { problem: string };

/**
 * Copies the own data properties of a plain object, or explains why it is not one. Accessors,
 * symbol keys, non-enumerable keys and keys outside `allowed` are refused, so nothing runs while
 * reading and nothing unlisted survives.
 */
function plainCopy(
  label: string,
  x: unknown,
  allowed: ReadonlySet<PropertyKey>,
): Record<string, unknown> | Problem {
  if (typeof x !== "object" || x === null || Array.isArray(x)) {
    return { problem: `${label} must be an object` };
  }
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) {
    return { problem: `${label} must be a plain object` };
  }
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(x)) {
    if (!allowed.has(key)) {
      const shown = typeof key === "string" && ECHO_KEY_RE.test(key) ? `"${key}"` : "(not shown)";
      return { problem: `${label} has an unknown key ${shown}` };
    }
    const d = Object.getOwnPropertyDescriptor(x, key);
    if (!d || !("value" in d) || !d.enumerable) {
      return { problem: `${label}.${String(key)} must be a plain data property` };
    }
    out[key as string] = d.value;
  }
  return out;
}

function text(label: string, x: unknown, max: number): SetupCheckText | Problem {
  const o = plainCopy(label, x, TEXT_KEYS);
  if ("problem" in o) return o as Problem;
  const out: { en: string; zh?: string } = { en: "" };
  for (const lang of ["en", "zh"] as const) {
    const v = o[lang];
    if (v === undefined && lang === "zh") continue;
    if (typeof v !== "string" || v === "") {
      return { problem: `${label}.${lang} must be a non-empty string` };
    }
    if (v.length > max) {
      return { problem: `${label}.${lang} is longer than ${max} characters` };
    }
    if (CONTROL_RE.test(v)) {
      return { problem: `${label}.${lang} contains control characters` };
    }
    if (BIDI_RE.test(v)) {
      return {
        problem: `${label}.${lang} contains bidi embedding, override or isolate characters`,
      };
    }
    if (SEPARATOR_RE.test(v)) {
      return { problem: `${label}.${lang} contains line or paragraph separators` };
    }
    if (LONE_SURROGATE_RE.test(v)) {
      return { problem: `${label}.${lang} is not well-formed UTF-16 (lone surrogate)` };
    }
    out[lang] = v;
  }
  return out;
}

/**
 * The result as a fresh plain object holding only `status`, `reason` and `fix`, or why it is
 * invalid (English). The kernel treats an invalid result as `unknown` and logs the problem. Run
 * kernel redaction on the returned copy, then validate again (redaction can change the length).
 */
export function validateSetupCheckResult(x: unknown): SetupCheckResult | Problem {
  // A proxy (revoked, or with throwing traps) can throw while being read: that is an invalid
  // result, never an exception the caller has to expect.
  try {
    return validateResult(x);
  } catch {
    return { problem: "result could not be read (a proxy or an object that throws when read)" };
  }
}

function validateResult(x: unknown): SetupCheckResult | Problem {
  const o = plainCopy("result", x, RESULT_KEYS);
  if ("problem" in o) return o as Problem;
  if (!STATUSES.includes(o.status)) {
    return { problem: `result.status must be one of ${STATUSES.join(", ")}` };
  }
  const out: { status: SetupCheckStatus; reason?: SetupCheckText; fix?: SetupCheckText } = {
    status: o.status as SetupCheckStatus,
  };
  if (o.reason !== undefined) {
    const r = text("result.reason", o.reason, SETUP_CHECK_LIMITS.reasonChars);
    if ("problem" in r) return r;
    out.reason = r;
  }
  if (o.fix !== undefined) {
    const f = text("result.fix", o.fix, SETUP_CHECK_LIMITS.fixChars);
    if ("problem" in f) return f;
    out.fix = f;
  }
  if (out.status === "failing" && !out.reason) {
    return { problem: "result.reason is required when status is failing" };
  }
  return out;
}
