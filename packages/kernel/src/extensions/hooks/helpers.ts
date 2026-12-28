import {
  type AvailableHook,
  HOOKS_AVAILABLE,
  type HookOptions,
  type HookPayloads,
  POLICY_HOOKS,
} from "@capybara-hq/plugin-sdk";
import { policyVerdict } from "../isolated/codecs/hooks.js";
import { SupersededBeforeAdmission } from "../isolated/rpc-frame.js";
import {
  AVAILABLE_HOOKS_SET,
  type CallResult,
  EMPTY_DENY_REASON,
  HOOK_DETAIL_MAX_CHARS,
  HOOK_REASON_MAX_CHARS,
  type HookDiagnostics,
  POLICY_HOOKS_SET,
  type RegisteredHook,
} from "./types.js";

/** Error text that never throws itself (a hostile `message` getter or `toString`). */
export function errMsg(e: unknown): string {
  try {
    return e instanceof Error ? String(e.message) : String(e);
  } catch {
    return "unprintable error";
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Sanitizes a plugin-authored deny reason for the model: control characters become spaces,
 * whitespace collapses, and the text is clipped to {@link HOOK_REASON_MAX_CHARS} UTF-16 code units
 * (never splitting a surrogate pair). An empty result becomes {@link EMPTY_DENY_REASON}.
 */
export function sanitizeDenyReason(raw: string): string {
  const s = raw.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  if (s === "") return EMPTY_DENY_REASON;
  return clipText(s, HOOK_REASON_MAX_CHARS);
}

/** Clips to at most `max` UTF-16 code units, ending in "…", without splitting a surrogate pair. */
export function clipText(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = "";
  for (const cp of s) {
    if (out.length + cp.length > max - 1) break;
    out += cp;
  }
  return `${out}…`;
}

export const clipDetail = (s: string): string => clipText(s, HOOK_DETAIL_MAX_CHARS);

export const failedReason = (plugin: string) => `The ${plugin} policy check failed`;
export const unavailableReason = (plugin: string) => `The ${plugin} policy check is unavailable`;
export const timeoutReason = (plugin: string) =>
  `The ${plugin} policy check did not respond in time`;

export function releaseRefusalReason(
  plugin: string,
  cause: "timeout" | "release_queue_full" | "hook_error",
): string {
  if (cause === "release_queue_full") {
    return `The ${plugin} policy check queue is full during an upgrade`;
  }
  if (cause === "timeout") return timeoutReason(plugin);
  return failedReason(plugin);
}

export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export const standardDiagnostics: HookDiagnostics = { error: errMsg, deny: sanitizeDenyReason };
export const localTitleDiagnostics: HookDiagnostics = {
  error: () => "Local title hook failed",
  deny: () => "Local title request denied by policy",
};

/** Validates a registration; throws a plain Error (permission checks happen in the ctx). */
export function checkHookRegistration(
  plugin: string,
  mount: string,
  handler: unknown,
  opts: HookOptions | undefined,
): void {
  if (!AVAILABLE_HOOKS_SET.has(mount)) {
    throw new Error(
      `plugin ${plugin}: hook "${mount}" is not available (available: ${HOOKS_AVAILABLE.join(", ")})`,
    );
  }
  if (typeof handler !== "function") {
    throw new Error(`plugin ${plugin}: hook "${mount}" handler must be a function`);
  }
  const mode = opts?.mode;
  if (mode !== "observe" && mode !== "policy") {
    throw new Error(`plugin ${plugin}: hook "${mount}" needs mode "observe" or "policy"`);
  }
  if (mode === "policy" && !POLICY_HOOKS_SET.has(mount)) {
    throw new Error(
      `plugin ${plugin}: hook "${mount}" cannot use mode "policy" (policy hooks: ${POLICY_HOOKS.join(", ")})`,
    );
  }
}

/**
 * A promise that rejects with the signal's reason once it aborts (never resolves otherwise), and a
 * cleanup that removes its listener (call it in a `finally`: callers reuse one signal for many runs).
 */
export const abortOf = (s: AbortSignal): { aborted: Promise<never>; cleanup: () => void } => {
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(s.reason);
    if (s.aborted) onAbort();
    else s.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  return { aborted, cleanup: () => s.removeEventListener("abort", onAbort) };
};

/**
 * Calls one handler with its own signal (aborted on timeout or when `s` aborts). Rejects with
 * `s.reason` when `s` aborts first, so callers can tell an abort from a hook failure.
 */
export async function invokeHookCall(
  hook: RegisteredHook,
  payload: unknown,
  call: { config: unknown },
  s: AbortSignal,
  timeoutMs: number,
): Promise<CallResult> {
  const deadline = performance.now() + timeoutMs;
  const ac = new AbortController();
  const onAbort = () => ac.abort(s.reason);
  if (s.aborted) onAbort();
  else s.addEventListener("abort", onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const abort = abortOf(s);
  try {
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const handled = Promise.resolve()
      .then(() =>
        hook.handler(payload as HookPayloads[AvailableHook], ac.signal, { config: call.config }),
      )
      .then(
        (v) => ({ v }),
        (err: unknown) => ({ err }),
      );
    const result = await Promise.race([handled, timedOut, abort.aborted]);
    if (result === "timeout" || performance.now() >= deadline) {
      ac.abort(new Error(`hook timed out after ${timeoutMs} ms`));
      return { kind: "timeout" };
    }
    if ("err" in result && result.err instanceof SupersededBeforeAdmission) throw result.err;
    if ("err" in result) return { kind: "error", error: result.err };
    return parseHookValue(hook.mode, result.v);
  } finally {
    clearTimeout(timer);
    abort.cleanup();
    s.removeEventListener("abort", onAbort);
  }
}

function parseHookValue(mode: RegisteredHook["mode"], v: unknown): CallResult {
  if (mode === "policy") {
    const verdict = policyVerdict(v);
    return verdict.kind === "allow" ? { kind: "ok" } : { kind: "ok", deny: verdict.reason };
  }
  if (typeof v === "object" && v !== null && typeof (v as { deny?: unknown }).deny === "string") {
    return { kind: "ok", deny: (v as { deny: string }).deny };
  }
  return { kind: "ok" };
}
