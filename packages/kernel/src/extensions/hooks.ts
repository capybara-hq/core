export { deepFreeze } from "./deep-freeze.js";
export {
  checkHookRegistration,
  clipText,
  errMsg,
  sanitizeDenyReason,
} from "./hooks/helpers.js";
export { HookRegistry } from "./hooks/registry.js";
export {
  DEFAULT_HOOK_TIMEOUT_MS,
  EMPTY_DENY_REASON,
  HOOK_DETAIL_MAX_CHARS,
  HOOK_REASON_MAX_CHARS,
  HookNeedsConfigError,
  type HookOutcome,
  type HookSource,
  type LifecycleHook,
  OBSERVE_INFLIGHT_MAX,
  type OrgQueuedHook,
  type QueuedHook,
  type RegisteredHook,
} from "./hooks/types.js";
