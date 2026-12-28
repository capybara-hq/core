import type { Invocation } from "../lanes.js";
import {
  callLabels,
  LOG_INPUT_MAX,
  LOG_MESSAGE_MAX,
  LOG_METHODS,
  LOG_ORGS_PER_WINDOW,
  LOG_WINDOW_MS,
  refuse,
  SECRET_SENSITIVE_VALUES_PER_INVOCATION,
  SECRET_VALUE_MAX,
} from "./primitives.js";
import type { BrokerOptions } from "./types.js";

export interface BrokerLogger {
  protect(scope: Invocation, value: string): void;
  childLogText(scope: Invocation, message: string): string | undefined;
  handleLog(name: string, args: unknown[], scope: Invocation): void;
}

export function createBrokerLogger(options: BrokerOptions): BrokerLogger {
  const { ctx, observer } = options;
  const sensitive = new WeakMap<Invocation, Set<string> | true>();
  /**
   * The per-org log windows (epoch of each org's last line): one for the extension's own `log.*`
   * lines, one for the kernel's handler-failure warns, so an extension flooding its own log
   * cannot suppress the kernel's report of its failed calls.
   */
  const logWindows = {
    extension: new Map<string | undefined, number>(),
    failure: new Map<string | undefined, number>(),
  };

  const protect = (scope: Invocation, value: string) => {
    if (value === "") return;
    const known = sensitive.get(scope);
    if (known === true) return;
    if (
      value.length > SECRET_VALUE_MAX ||
      (known && known.size >= SECRET_SENSITIVE_VALUES_PER_INVOCATION)
    ) {
      sensitive.set(scope, true);
    } else if (known !== undefined) {
      known.add(value);
    } else {
      sensitive.set(scope, new Set([value]));
      scope.cleanup?.add(() => {
        sensitive.delete(scope);
        return undefined;
      });
    }
  };

  const redact = (scope: Invocation, message: string) => {
    const known = sensitive.get(scope);
    if (known === true || (known && [...known].some((value) => message.includes(value)))) {
      return "[REDACTED]";
    }
    return message;
  };

  /**
   * Child text as a kernel log line may hold it, or `undefined` when it must not be logged now:
   * the org's window of that kind is spent (one line per org a second, at most
   * {@link LOG_ORGS_PER_WINDOW} orgs a window; the extension's own lines and the handler-failure
   * warns each have their own windows), or the invocation is a private search. Then the
   * invocation's own sensitive values are redacted (what `protect` recorded: raw secrets read or
   * written, injected credentials, reference ids; past its bound the whole line), then the
   * revision's database and config secrets (`redactLog`), and control characters are removed.
   * `scope` is the BOUND invocation (`IsolatedLanes` binds it): the sensitive values are kept per
   * bound invocation, until its cleanup.
   */
  const logText = (
    loggedAt: Map<string | undefined, number>,
    scope: Invocation,
    message: string,
  ): string | undefined => {
    if (scope.privateSearch) {
      observer?.searchLogSuppressed(callLabels(scope));
      return undefined;
    }
    const org = scope.orgId;
    const now = performance.now();
    if (now - (loggedAt.get(org) ?? -Infinity) < LOG_WINDOW_MS) return undefined;
    for (const [loggedOrg, at] of loggedAt) {
      if (now - at < LOG_WINDOW_MS) break;
      loggedAt.delete(loggedOrg);
    }
    loggedAt.delete(org);
    if (loggedAt.size >= LOG_ORGS_PER_WINDOW) return undefined;
    loggedAt.set(org, now);
    const scopedText = redact(scope, message);
    const redacted = options.redactLog?.(scopedText, scope.config) ?? scopedText;
    return redacted.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, LOG_MESSAGE_MAX);
  };

  /** A failed call's child message, in the handler-failure window. */
  const childLogText = (scope: Invocation, message: string): string | undefined =>
    logText(logWindows.failure, scope, message);

  const handleLog = (name: string, args: unknown[], scope: Invocation): void => {
    if (scope.privateSearch) {
      observer?.searchLogSuppressed(callLabels(scope));
      return;
    }
    const [message] = args;
    if (typeof message !== "string" || message.length > LOG_INPUT_MAX || args.length > 2) {
      refuse();
    }
    const extensionMessage = logText(logWindows.extension, scope, message);
    if (extensionMessage === undefined) return;
    const level = LOG_METHODS[name as keyof typeof LOG_METHODS];
    // The logger redacts organization secrets in structured values. Keep child text under a
    // fixed field and discard arbitrary fields that could spoof kernel metadata.
    ctx.log[level]("Isolated extension log event", { extensionMessage });
  };

  return { protect, childLogText, handleLog };
}
