import {
  type AvailableHook,
  type ExtensionPointRef,
  HOOKS_AVAILABLE,
  type HookHandler,
  type HookOptions,
  type LIFECYCLE_HOOKS,
  type Logger,
  POLICY_HOOKS,
  type PolicyHook,
} from "@capybara-hq/plugin-sdk";
import type { IsolatedCapacity } from "../../config/capacity-presets.js";
import type { KernelConfig } from "../../config/schema.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import { type EffectiveConfig, NEEDS_CONFIG_REASON } from "../effective-config.js";
import type { InflightTracker } from "../inflight.js";

/** Default of `hooks.timeoutMs` (used when a host is built without kernel config, e.g. in tests). */
export const DEFAULT_HOOK_TIMEOUT_MS = 5000;

/**
 * Longest plugin-authored deny reason kept, in UTF-16 code units (the `hook_denied` event's limit;
 * the model-visible denial quotes it).
 */
export const HOOK_REASON_MAX_CHARS = 500;

/** In-flight observe calls allowed per plugin on one replica; overflow is dropped with a warning. */
export const OBSERVE_INFLIGHT_MAX = 64;

/** Reason used when a plugin denies with an empty (or whitespace-only) reason. */
export const EMPTY_DENY_REASON = "(no reason given)";

/** Longest raw error kept in `HookOutcome.detail` (characters). */
export const HOOK_DETAIL_MAX_CHARS = 2048;

/** Warnings about a plugin's hooks are logged at most once per plugin, mount and kind in this window. */
export const WARN_WINDOW_MS = 60_000;

export const AVAILABLE_HOOKS_SET: ReadonlySet<string> = new Set(HOOKS_AVAILABLE);
export const POLICY_HOOKS_SET: ReadonlySet<string> = new Set(POLICY_HOOKS);

/**
 * Model-visible reason and audit-only detail. Local titles suppress all plugin-authored text.
 */
export type HookOutcome =
  | { allowed: true }
  | {
      allowed: false;
      plugin: string;
      reason: string;
      cause: "deny" | "hook_error" | "timeout" | "release_queue_full";
      detail?: string;
      /**
       * R10: the hooks could not run at all (organization lookup, config read or payload copy
       * failed); `plugin` is only the first policy plugin on the mount, not the cause.
       */
      preflight?: true;
      /**
       * M-1: `plugin` declares a policy hook on this mount (`permissions.policyHooks`), is enabled and
       * approved, but is not loaded on this replica: the call fails closed without running any hook.
       */
      notLoaded?: true;
      /**
       * Layering spec A §6: `plugin` has a policy hook on this mount but its effective config is not
       * valid in the organization, so it behaves as if not loaded: the call fails closed without
       * running any policy hook.
       */
      needsConfig?: true;
    };

/**
 * Thrown by a `usage.report` handler wrapper (see {@link HookRegistry.handlers}) instead of calling
 * a handler whose extension's effective config is not valid in the payload's organization.
 */
export class HookNeedsConfigError extends Error {
  constructor(readonly plugin: string) {
    super(`extension ${plugin} ${NEEDS_CONFIG_REASON}`);
    this.name = "HookNeedsConfigError";
  }
}

/** A hook a plugin instance registered through `ctx.hooks.on` (kept on the instance, like tools). */
export interface RegisteredHook {
  mount: AvailableHook;
  handler: HookHandler<AvailableHook>;
  mode: HookOptions["mode"];
}

/** What the registry needs from a plugin instance (satisfied by `ExtensionInstance`). */
export interface HookSource {
  readonly name: string;
  readonly hooks: readonly RegisteredHook[];
  readonly inflight: InflightTracker;
  readonly provided?: ReadonlyMap<ExtensionPointRef, unknown>;
  readonly permissions?: { permissions: { hooks: readonly string[] } };
  /**
   * The instance's platform deployment config as the extension sees it (what lifecycle hooks are
   * called with): without the push credentials an in-process push provider leaves to the broker.
   */
  readonly extensionConfig?: unknown;
}

/** A lifecycle mount: an observe-only notice that a member, an agent or an org was removed. */
export type LifecycleHook = (typeof LIFECYCLE_HOOKS)[number];

/**
 * Mounts delivered by a queue (at least once, by plugin) instead of {@link HookRegistry.run}:
 * `usage.report`, `run.lifecycle` and the lifecycle mounts.
 */
export type QueuedHook = OrgQueuedHook | LifecycleHook;

/** Queued mounts called with the plugin's effective config for the payload's org. */
export type OrgQueuedHook = "usage.report" | "run.lifecycle";

export class PolicyReleaseRefusal extends Error {
  constructor(readonly kind: "timeout" | "release_queue_full") {
    super(kind);
  }
}

export interface HookDiagnostics {
  error: (e: unknown) => string;
  deny: (raw: string) => string;
}

export interface PolicyGroup {
  diagnostics: HookDiagnostics;
  mount: AvailableHook;
  src: HookSource;
  hooks: RegisteredHook[];
  payload: unknown;
  call: { config: unknown };
  signal: AbortSignal;
  timeoutMs: number;
  orgId: string;
  reboundDeadline?: number;
  releaseTurn?: true;
}

export type CallResult =
  | { kind: "ok"; deny?: string }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" };

export interface HookRegistryDeps {
  /** The host's active instances (read on every call). */
  instances(): readonly HookSource[];
  /** The active instance of a plugin (the current generation), if any. */
  current(plugin: string): HookSource | undefined;
  /**
   * Plugins that deployment state expects to run policy hooks on a mount point (M-1): enabled and
   * approved, with the deployed revision's live grant covering the policy hook. In-process
   * (refreshed by the host on every reconcile), so asking costs no
   * I/O. Absent: none.
   */
  expectedPolicy?(mount: PolicyHook): readonly string[];
  enabledPlugins(orgId: string): Promise<Set<string>>;
  /**
   * The effective deployment config of a plugin for an organization (`EffectiveConfigs.get`):
   * passed to every hook call, and no hook of the plugin runs for the organization when it is
   * not valid.
   */
  effectiveConfig(orgId: string, plugin: string): Promise<EffectiveConfig>;
  /** The warn-once markers (`lease`: set unless present, with a TTL). */
  locks: Pick<LockService, "lease">;
  releaseCapacity?: () => Pick<IsolatedCapacity, "preflightsPerOrg" | "maxQueuedPerOrg">;
  config: () => { hooks: Pick<KernelConfig["hooks"], "timeoutMs"> };
  log: Logger;
}
