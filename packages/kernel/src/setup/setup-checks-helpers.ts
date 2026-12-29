import {
  type SetupCheckResult,
  type SetupCheckText,
  type SetupGuidePlace,
  validateSetupCheckResult,
} from "@capybara-hq/plugin-sdk";
import type { OrgRole } from "../orgs/roles.js";
import type { KernelCheckTarget, SetupCheckState } from "./setup-check-registry.js";

/** Optional provider: the per-run time limit (ms) instead of `SETUP_CHECK_LIMITS.timeoutMs` (tests). */
export const SETUP_CHECK_TIMEOUT = Symbol("SETUP_CHECK_TIMEOUT");

/** The single-flight lock outlives the run's time limit, so it never expires under a live run. */
export const LOCK_TTL_MS = 15_000;
/** A slot of the org's concurrency semaphore frees itself after this (a crashed replica's). */
export const SLOT_TTL_MS = 15_000;
/** Runs per account and window, the HTTP route and the `Platform` tool together (spec §10.3). */
export const RUN_LIMIT = 30;
export const RUN_WINDOW_MS = 60_000;

/**
 * One atomic step of the per-account run counter: at the limit the attempt is refused and not
 * counted (the window ends on schedule); otherwise the counter is incremented and always carries
 * a TTL. KEYS[1] the counter; ARGV: window ms, limit. Returns 1 when allowed.
 */
export const RUN_RATE_LUA = `local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n >= tonumber(ARGV[2]) then
  if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
  return 0
end
redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return 1`;

/** Who asks: the org, their role in it and their account. */
export interface CheckCaller {
  orgId: string;
  role: OrgRole;
  accountId: string;
}

/** The guide the checks belong to: mode, audience and target, as the guide route takes them. */
export interface CheckSelection {
  mode?: string | undefined;
  audience?: "admin" | "member" | undefined;
  connectionId?: string | undefined;
  connectorId?: string | undefined;
}

const text = (en: string, zh: string): SetupCheckText => ({ en, zh });

/** The kernel's own reasons (results the kernel answers instead of a check; never extension text). */
export const REASONS = {
  unavailable: text(
    "Checks are temporarily unavailable; retry later.",
    "检查暂时不可用，请稍后重试。",
  ),
  notRunning: (plugin: string) =>
    text(
      `The ${plugin} plugin is not running on this server right now; retry later.`,
      `插件 ${plugin} 此刻没有在这台服务器上运行，请稍后重试。`,
    ),
  disabled: (plugin: string) =>
    text(
      `The ${plugin} plugin is not enabled in this organization; an org admin enables it under Plugins.`,
      `插件 ${plugin} 没有在本组织启用；组织管理员可以在「插件」里启用。`,
    ),
  notRunningDeployment: (plugin: string) =>
    text(
      `The ${plugin} extension is not running on this server; check its status and deployment config on this page.`,
      `扩展 ${plugin} 没有在这台服务器上运行；请在本页面查看它的状态和部署配置。`,
    ),
  channelPaused: text(
    "The platform has paused this channel provider. Ask a super admin to resume it.",
    "平台已暂停此渠道提供方。请联系超级管理员恢复。",
  ),
  needsConfig: (plugin: string) =>
    text(
      `The ${plugin} plugin needs configuration in this organization; an org admin configures it under Plugins.`,
      `插件 ${plugin} 需要在本组织完成配置；组织管理员可以在「插件」里配置。`,
    ),
  unregistered: text(
    "This check needs a newer version of the plugin.",
    "这项检查需要更新版本的插件。",
  ),
  withdrawn: text(
    "The permission for this check was revoked while it was running.",
    "这项检查运行时，其权限已被撤销。",
  ),
  otherPlace: text("This check does not apply on this page.", "这项检查不适用于本页面。"),
  failed: text("The check failed to run; retry later.", "检查运行失败，请稍后重试。"),
  timedOut: text("The check timed out.", "检查超时。"),
  invalid: text(
    "The check returned an invalid result; retry later or update the plugin.",
    "检查返回的结果无效；请稍后重试或更新插件。",
  ),
  targetGone: text(
    "The connection's stored settings could not be read; save them again.",
    "无法读取这个连接已保存的设置，请重新保存。",
  ),
} as const;

export const unknownState = (reason: SetupCheckText): SetupCheckState => ({
  status: "unknown",
  reason,
});

/** A cached result as stored in Redis. */
export interface CachedResult {
  result: SetupCheckResult;
  fingerprint: string;
  checkedAt: string;
}

/** The Redis keys of one check of one target (spec §10.7); every one is written with a TTL. */
export interface CheckKeys {
  result: string;
  cooldown: string;
  lock: string;
}

/** The cache scope of the `extension-deployment` place in Redis keys (an org id elsewhere). */
export const DEPLOYMENT_SCOPE = "deployment";

/** What a prepared request knows: the rendered guide and its target. */
export interface Prepared {
  /** The org of an org place; null for `extension-deployment` (the platform). */
  orgId: string | null;
  /** The caller (person or the agent's trigger account). */
  accountId: string;
  plugin: string;
  itemId: string;
  version: string;
  place: SetupGuidePlace;
  /** The connector template of a `connector-template` guide; null for other places. */
  template: string | null;
  mode: string | null;
  audience: "admin" | "member";
  /** The deployment's target is the plugin itself (`id` = the plugin name). */
  target: { kind: "channel-connection" | "connector" | "extension-deployment"; id: string };
  checks: string[];
  /** Cache keys carry the account (member audience: every member's own answer). */
  perAccount: boolean;
}

/**
 * Whether a check's cache keys and fingerprint carry the caller's account: every check of the
 * member audience, and every kernel check (it gets the caller's account whatever the audience,
 * so one admin's answer is never another admin's).
 */
export const accountScoped = (p: Prepared, checkId: string): boolean =>
  p.perAccount || checkId.startsWith("capybara:");

/** Target material loaded for one run (after authorization and the lock). */
export interface Material {
  secrets: string[];
  /** The connector's manual OAuth client id (connector targets). */
  clientId?: string | null;
  templateId?: string;
}

const copyText = (t: SetupCheckText): SetupCheckText => ({
  en: t.en,
  ...(t.zh !== undefined && { zh: t.zh }),
});

/** The fixed fields of a state: nothing else leaves the kernel. */
export function stateOf(
  r: SetupCheckResult,
  checkedAt?: string,
  cooldownUntil?: string,
): SetupCheckState {
  return {
    status: r.status,
    ...(r.reason !== undefined && { reason: copyText(r.reason) }),
    ...(r.fix !== undefined && { fix: copyText(r.fix) }),
    ...(checkedAt !== undefined && { checkedAt }),
    ...(cooldownUntil !== undefined && { cooldownUntil }),
  };
}

export const isValid = (r: SetupCheckResult | { problem: string }): r is SetupCheckResult =>
  !("problem" in r);

/** The kernel check's target: ids and the plugin only. */
export function kernelTarget(p: Prepared, m: Material): KernelCheckTarget {
  return p.target.kind === "channel-connection"
    ? Object.freeze({ kind: "channel-connection", connectionId: p.target.id, plugin: p.plugin })
    : Object.freeze({
        kind: "connector",
        connectorId: p.target.id,
        templateId: m.templateId ?? "",
        plugin: p.plugin,
      });
}

/**
 * Runs `fn` raced against `signal`: its value or error, or `onAbort()` when the signal aborts
 * first (a late settle of `fn` is swallowed). `fn` throwing synchronously counts as an error.
 */
export async function raceSignal<T extends string>(
  signal: AbortSignal,
  fn: () => Promise<unknown>,
  onAbort: () => T,
): Promise<{ value: unknown } | { error: unknown } | T> {
  let settle: (() => void) | undefined;
  const aborted = new Promise<T>((resolve) => {
    if (signal.aborted) {
      resolve(onAbort());
      return;
    }
    settle = () => resolve(onAbort());
    signal.addEventListener("abort", settle, { once: true });
  });
  const call = Promise.resolve()
    .then(fn)
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  try {
    return await Promise.race([call, aborted]);
  } finally {
    if (settle) signal.removeEventListener("abort", settle);
  }
}

/** A cached value, or null when absent or not of the stored shape (re-validated). */
export function parseCached(raw: string | null): CachedResult | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as Partial<CachedResult>;
    if (typeof v.fingerprint !== "string" || typeof v.checkedAt !== "string") return null;
    const r = validateSetupCheckResult(v.result);
    return isValid(r) ? { result: r, fingerprint: v.fingerprint, checkedAt: v.checkedAt } : null;
  } catch {
    return null;
  }
}
