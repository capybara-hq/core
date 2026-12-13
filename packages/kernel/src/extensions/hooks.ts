import {
  type AvailableHook,
  type ExtensionPointRef,
  HOOKS_AVAILABLE,
  type HookHandler,
  type HookOptions,
  type HookPayloads,
  type LIFECYCLE_HOOKS,
  type Logger,
  POLICY_HOOKS,
  type PolicyHook,
  USAGE_COUNTER_EXTENSION_POINT,
  type UsageReportPayload,
} from "@capybara-hq/plugin-sdk";
import { type IsolatedCapacity, STANDARD_CAPACITY } from "../config/capacity-presets.js";
import type { KernelConfig } from "../config/schema.js";
import type { LockService } from "../infra/lock/lock.service.js";
import { linkSignals } from "../linked-signal.js";
import { untilAborted } from "../until-aborted.js";
import { deepFreeze } from "./deep-freeze.js";
import { type EffectiveConfig, NEEDS_CONFIG_REASON } from "./effective-config.js";
import { type InflightTracker, registrationKeys } from "./inflight.js";
import type { CounterReportAdapter } from "./isolated/codecs/counter.js";
import { policyVerdict } from "./isolated/codecs/hooks.js";
import { PreflightSlots } from "./isolated/preflight-slots.js";
import { SupersededBeforeAdmission } from "./isolated/rpc-frame.js";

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

/** Warnings about a plugin's hooks are logged at most once per plugin, mount and kind in this window. */
const WARN_WINDOW_MS = 60_000;

/**
 * Result of running the policy hooks of a mount point. `reason` is model-visible: the plugin's own
 * (sanitized) text for `deny`, a generic sentence for host failures. `detail` is the raw
 * error for logs and audit only, never for the model.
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

const AVAILABLE: ReadonlySet<string> = new Set(HOOKS_AVAILABLE);
const POLICY: ReadonlySet<string> = new Set(POLICY_HOOKS);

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

const failedReason = (plugin: string) => `The ${plugin} policy check failed`;
const unavailableReason = (plugin: string) => `The ${plugin} policy check is unavailable`;
const timeoutReason = (plugin: string) => `The ${plugin} policy check did not respond in time`;

export { deepFreeze } from "./deep-freeze.js";

/** Validates a registration; throws a plain Error (permission checks happen in the ctx). */
export function checkHookRegistration(
  plugin: string,
  mount: string,
  handler: unknown,
  opts: HookOptions | undefined,
): void {
  if (!AVAILABLE.has(mount)) {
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
  if (mode === "policy" && !POLICY.has(mount)) {
    throw new Error(
      `plugin ${plugin}: hook "${mount}" cannot use mode "policy" (policy hooks: ${POLICY_HOOKS.join(", ")})`,
    );
  }
}

class PolicyReleaseRefusal extends Error {
  constructor(readonly kind: "timeout" | "release_queue_full") {
    super(kind);
  }
}

interface PolicyGroup {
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

type CallResult =
  | { kind: "ok"; deny?: string }
  | { kind: "error"; message: string }
  | { kind: "timeout" };

/**
 * A promise that rejects with the signal's reason once it aborts (never resolves otherwise), and a
 * cleanup that removes its listener (call it in a `finally`: callers reuse one signal for many runs).
 */
const abortOf = (s: AbortSignal): { aborted: Promise<never>; cleanup: () => void } => {
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(s.reason);
    if (s.aborted) onAbort();
    else s.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  return { aborted, cleanup: () => s.removeEventListener("abort", onAbort) };
};

/** Longest raw error kept in `HookOutcome.detail` (characters). */
export const HOOK_DETAIL_MAX_CHARS = 2048;

const clipDetail = (s: string): string => clipText(s, HOOK_DETAIL_MAX_CHARS);

/**
 * Runs the hooks of this process's **active** plugin instances (one registry per replica, like
 * tools). Hooks live on each instance (`ctx.hooks.on` records them in the instance ledger), and the
 * registry resolves them from the host's active instances on every call: after an upgrade only the
 * new generation fires, and unloading or disabling an instance stops its hooks. Every hook call runs
 * through the instance's `inflight.run`, so revocation drains it (up to `extensionHost.drainSeconds`).
 *
 * {@link run} (Ruling R11):
 * 1. If the caller's signal is aborted, throw its reason (an abort is never a deny).
 * 2. Resolve the organization's enabled plugins (every run, not cached) and make one deep-frozen
 *    `structuredClone` of the payload. If either throws (Ruling R10): with any policy hook on the
 *    mount, deny with a generic reason (`hook_error`); with only observe hooks, allow and warn.
 *    If a plugin the organization enabled is expected to run policy hooks on the mount (deployment
 *    state, `expectedPolicy`) but is not loaded on this replica, deny with a generic reason
 *    (`hook_error`, `notLoaded`) without running any policy hook (M-1: fail closed). Observe hooks
 *    of plugins that are not loaded are simply missing. Then each enabled plugin with a hook on the
 *    mount gets its effective config for the organization (layering spec A §6; one read per plugin
 *    and call, failing like the lookup above). A plugin whose config is not valid behaves as one
 *    that is not loaded: with a policy hook on the mount the call is denied (`hook_error`,
 *    `needsConfig`) without running any policy hook, and its observe hooks are skipped. Every
 *    hook is called with `{ config }` as its third argument.
 * 3. Policy hooks run serially by plugin name (registration order within a plugin), each limited
 *    by `hooks.timeoutMs` (read on every run, hot). `{ deny }`, an error or a timeout stops the chain
 *    and denies (including release queue overload). A revoked decision denies without retrying.
 * 4. Observe hooks (resolved again from the active instances) are then dispatched concurrently, fire-and-forget, whether or not the call was
 *    denied (never awaited on the call path). At most {@link OBSERVE_INFLIGHT_MAX} run per plugin on
 *    this replica; overflow is dropped. Their verdicts are ignored; errors, timeouts and drops are
 *    logged at most once per plugin and mount per minute (Redis counter with a TTL, shared by
 *    replicas).
 *
 * The in-flight observe counter is per replica on purpose (it bounds this process's work); it is not
 * cross-request state anybody reads back. Callers fire hooks only for chat conversations, never in
 * eval replays, and skip building the payload when {@link has} is false.
 */
export class HookRegistry {
  /** In-flight observe calls per plugin on this replica (see {@link OBSERVE_INFLIGHT_MAX}). */
  private readonly observing = new Map<string, number>();

  constructor(
    private readonly d: {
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
    },
  ) {}

  /**
   * Whether calls on the mount point need {@link run}: an active instance has a hook on it, or a plugin
   * expected to run policy hooks on it is not loaded here (M-1). In-process only (regardless of
   * organization), so callers skip building payloads and log lookups when it is false.
   */
  has(mount: AvailableHook): boolean {
    return (
      this.d.instances().some((i) => i.hooks.some((h) => h.mount === mount)) ||
      this.unloadedPolicy(mount).length > 0
    );
  }

  /**
   * Expected policy plugins with no active policy handler on this mount, sorted by name.
   * An observer on a loaded instance does not satisfy a policy declaration.
   */
  private unloadedPolicy(mount: AvailableHook): string[] {
    if (!POLICY.has(mount) || !this.d.expectedPolicy) return [];
    return this.d
      .expectedPolicy(mount as PolicyHook)
      .filter(
        (p) => !this.d.current(p)?.hooks.some((h) => h.mount === mount && h.mode === "policy"),
      )
      .sort();
  }

  /**
   * `usage.report` and `run.lifecycle` handlers by plugin name (delivered by the usage queue and
   * the lifecycle queue, not by {@link run}); each
   * call runs through the instance's `inflight.run` with the plugin's effective config for the
   * payload's organization, and throws {@link HookNeedsConfigError} without calling the handler
   * when that config is not valid (layering spec A §6).
   */
  handlers<K extends OrgQueuedHook>(mount: K): { plugin: string; handler: HookHandler<K> }[] {
    return this.d
      .instances()
      .flatMap((src) => {
        const adapt = (
          handler: (
            payload: HookPayloads[K],
            signal: AbortSignal,
            config: unknown,
            deadline: number,
          ) => unknown,
          keys: string[],
        ) => ({
          plugin: src.name,
          handler: (payload: HookPayloads[K], signal: AbortSignal) => {
            const deadline = performance.now() + this.d.config().hooks.timeoutMs;
            return src.inflight.run(
              signal,
              async (s) => {
                const effective = await this.d.effectiveConfig(payload.orgId, src.name);
                if (!effective.ok) throw new HookNeedsConfigError(src.name);
                await handler(payload, s, effective.config, deadline);
              },
              keys,
            );
          },
        });
        const reporter =
          mount === "usage.report" && src.permissions?.permissions.hooks.includes(mount)
            ? (src.provided?.get(USAGE_COUNTER_EXTENSION_POINT) as CounterReportAdapter | undefined)
            : undefined;
        // Select the report entry and hooks from the same instance, which represents one revision.
        if (typeof reporter?.report === "function") {
          return [
            adapt(
              (payload, signal, config, deadline) => {
                signal.throwIfAborted();
                return reporter.report(payload as UsageReportPayload, signal, { config }, deadline);
              },
              [
                ...registrationKeys.provider(USAGE_COUNTER_EXTENSION_POINT),
                ...registrationKeys.hook(mount, "observe"),
              ],
            ),
          ];
        }
        return src.hooks
          .filter((hook) => hook.mount === mount)
          .map((hook) =>
            adapt(
              (payload, signal, config) => hook.handler(payload, signal, { config }),
              registrationKeys.hook(hook.mount, hook.mode),
            ),
          );
      })
      .sort((a, b) => (a.plugin < b.plugin ? -1 : a.plugin > b.plugin ? 1 : 0));
  }

  /**
   * Lifecycle handlers by plugin name (delivered by the lifecycle queue, `lifecycle-hooks.ts`, not
   * by {@link run}). Each call runs through the instance's `inflight.run` with the plugin's platform
   * deployment config, never an org's copy: cleanup goes out whether or not the org's effective
   * config is valid (or the org still exists).
   */
  lifecycleHandlers<K extends LifecycleHook>(
    mount: K,
  ): { plugin: string; handler: HookHandler<K> }[] {
    return this.entries(mount).map(({ src, hook }) => ({
      plugin: src.name,
      handler: (payload, signal) =>
        src.inflight.run(
          signal,
          async (s) => {
            await hook.handler(payload, s, { config: src.extensionConfig });
          },
          registrationKeys.hook(hook.mount, hook.mode),
        ),
    }));
  }

  /** Runs the hooks of a mount point (see the class comment); queue-delivered mounts excluded. */
  async run<K extends Exclude<AvailableHook, QueuedHook>>(
    mount: K,
    payload: HookPayloads[K],
    signal: AbortSignal,
    options: { policyOnly?: boolean } = {},
  ): Promise<HookOutcome> {
    if (signal.aborted) throw signal.reason;
    const entries = this.entries(mount);
    const all = options.policyOnly
      ? entries.filter((entry) => entry.hook.mode === "policy")
      : entries;
    const unloaded = this.unloadedPolicy(mount);
    if (all.length === 0 && unloaded.length === 0) return { allowed: true };
    let enabled: Set<string>;
    let frozen: HookPayloads[K];
    let missing: string[];
    /** Effective config per enabled plugin with a hook here; null = not valid in the org. */
    const configs = new Map<string, { config: unknown } | null>();
    try {
      const abort = abortOf(signal);
      try {
        enabled = await Promise.race([this.d.enabledPlugins(payload.orgId), abort.aborted]);
      } finally {
        abort.cleanup();
      }
      missing = unloaded.filter((p) => enabled.has(p));
      // M-1: an enabled policy plugin is not loaded on this replica: fail closed (R10 stance);
      // observe hooks, if any, still see the denied call (below)
      if (
        missing.length > 0 &&
        !all.some((e) => e.hook.mode === "observe" && enabled.has(e.src.name))
      ) {
        return this.notLoadedDenial(mount, missing);
      }
      if (!all.some((e) => enabled.has(e.src.name))) return { allowed: true };
      for (const name of new Set(all.map((e) => e.src.name).filter((n) => enabled.has(n)))) {
        const abortCfg = abortOf(signal);
        try {
          const e = await Promise.race([
            this.d.effectiveConfig(payload.orgId, name),
            abortCfg.aborted,
          ]);
          configs.set(name, e.ok ? { config: e.config } : null);
        } finally {
          abortCfg.cleanup();
        }
      }
      // Cost: one clone + deep-freeze per call. The model.request payload carries no media bytes
      // (hookRequestOf, I-3), so it stays small. Freezing in place would freeze the logged object.
      // The clone is skipped when has() is false or no enabled plugin has a hook on this mount.
      frozen = deepFreeze(structuredClone(payload));
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      const raw = errMsg(err);
      const firstPolicy = all.find((e) => e.hook.mode === "policy")?.src.name ?? unloaded[0];
      if (firstPolicy !== undefined) {
        // R10: no plugin ran; the named plugin is only the first policy plugin on this mount, so
        // the detail says so instead of blaming it
        const detail = clipDetail(
          `Hooks could not run (organization lookup, config read or payload copy failed) before any plugin was called; ${firstPolicy} is named only as the first policy plugin on ${mount}: ${raw}`,
        );
        this.d.log.warn("plugin hooks could not run; denying the call", {
          mount,
          firstPolicyPlugin: firstPolicy,
          error: raw,
        });
        return {
          allowed: false,
          plugin: firstPolicy,
          reason: failedReason(firstPolicy),
          cause: "hook_error",
          detail,
          preflight: true,
        };
      }
      for (const name of new Set(all.map((e) => e.src.name))) {
        void this.warnOnce(name, mount, "prepare", "plugin observe hooks skipped", raw);
      }
      return { allowed: true };
    }
    const active = all.filter((e) => enabled.has(e.src.name) && configs.get(e.src.name));
    const timeoutMs = this.d.config().hooks.timeoutMs;
    // spec A §6: a policy plugin without a valid config in the org behaves as one not loaded
    const needy = [
      ...new Set(
        all
          .filter((e) => e.hook.mode === "policy" && configs.get(e.src.name) === null)
          .map((e) => e.src.name),
      ),
    ];
    let outcome: HookOutcome =
      missing.length > 0
        ? this.notLoadedDenial(mount, missing)
        : needy.length > 0
          ? this.needsConfigDenial(mount, needy)
          : { allowed: true };
    // policy hooks grouped per plugin (entries are sorted, so groups are contiguous)
    const groups: { src: HookSource; hooks: RegisteredHook[] }[] = [];
    for (const e of active) {
      if (e.hook.mode !== "policy") continue;
      const last = groups[groups.length - 1];
      if (last && last.src === e.src) last.hooks.push(e.hook);
      else groups.push({ src: e.src, hooks: [e.hook] });
    }
    for (const g of outcome.allowed ? groups : []) {
      const call = configs.get(g.src.name) as { config: unknown };
      const denied = await this.runPolicies({
        ...g,
        mount,
        payload: frozen,
        call,
        signal,
        timeoutMs,
        orgId: payload.orgId,
      });
      if (denied) {
        outcome = denied;
        break;
      }
    }
    if (options.policyOnly) return outcome;
    // observe hooks are resolved again now: if the plugin was upgraded while the policy hooks ran,
    // the current generation observes (the retiring one no longer accepts calls)
    for (const e of this.entries(mount)) {
      const call = configs.get(e.src.name);
      // no config read for it (not valid in the org, or a plugin that appeared meanwhile): skipped
      if (e.hook.mode === "observe" && enabled.has(e.src.name) && call) {
        this.dispatchObserve(mount, e.src, e.hook, frozen, call, signal);
      }
    }
    return outcome;
  }

  /**
   * The M-1 denial: `missing` (sorted) are enabled policy plugins that are not loaded on this replica.
   * The model-visible reason is generic; the detail and a throttled warning name the plugin for the
   * admin.
   */
  private notLoadedDenial(mount: AvailableHook, missing: string[]): HookOutcome {
    const plugin = missing[0] as string;
    const detail = `extension ${missing.join(", ")} declares a policy hook on ${mount} (permissions.policyHooks) and is enabled, but is not loaded on this replica; the call was denied without running any hook`;
    for (const p of missing) {
      void this.warnOnce(
        p,
        mount,
        "not-loaded",
        "policy extension not loaded on this replica; denying calls (check the extension's status in the admin console)",
        "not loaded",
      );
    }
    return {
      allowed: false,
      plugin,
      reason: unavailableReason(plugin),
      cause: "hook_error",
      detail,
      notLoaded: true,
    };
  }

  /**
   * The layering spec A §6 denial: `needy` (sorted) are enabled policy plugins whose effective
   * config is not valid in the organization. Generic model-visible reason, as for M-1.
   */
  private needsConfigDenial(mount: AvailableHook, needy: string[]): HookOutcome {
    const plugin = needy[0] as string;
    return {
      allowed: false,
      plugin,
      reason: unavailableReason(plugin),
      cause: "hook_error",
      detail: `extension ${needy.join(", ")} declares a policy hook on ${mount} but ${NEEDS_CONFIG_REASON}; the call was denied without running any policy hook`,
      needsConfig: true,
    };
  }

  /** Active entries of a mount point, sorted by plugin name (stable: registration order within). */
  private entries(mount: AvailableHook): { src: HookSource; hook: RegisteredHook }[] {
    return this.d
      .instances()
      .flatMap((src) => src.hooks.filter((h) => h.mount === mount).map((hook) => ({ src, hook })))
      .sort((a, b) => (a.src.name < b.src.name ? -1 : a.src.name > b.src.name ? 1 : 0));
  }

  // Hook ordinals are local to a revision. Finish a started group on A before
  // freezing its lanes. Restarting at hook one could repeat a side effect, and
  // continuing at the same ordinal on B could skip a newly inserted policy.
  private readonly chains = new WeakMap<HookSource, Set<Promise<HookOutcome | undefined>>>();
  private readonly paused = new WeakMap<HookSource, Promise<void>>();

  async pausePolicyGroups(src: HookSource, signal: AbortSignal) {
    if (this.paused.has(src)) throw new Error("Policy groups already paused");
    signal.throwIfAborted();
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => {
      resume = resolve;
    });
    this.paused.set(src, pause);
    const release = () => {
      if (this.paused.get(src) !== pause) return;
      signal.removeEventListener("abort", release);
      this.paused.delete(src);
      resume();
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const active = this.chains.get(src);
      if (active?.size) await untilAborted(Promise.allSettled(active), signal);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  // The freeze collects steady traffic into a burst. Pace its release per plugin
  // and org at the service principal's share, before the real 50 ms preflight.
  // No grant, lane or preflight slot is held while waiting here.
  private readonly releasing = new Map<string, number>();
  private readonly releaseSlots = new PreflightSlots(
    (_limit, reason) =>
      new PolicyReleaseRefusal(reason === "full" ? "release_queue_full" : "timeout"),
    {
      // A freeze can collect 200 calls at 40/s in five seconds. Use the org lane
      // queue's memory bound (256 by default) for this separate backlog. Only
      // the hook deadline limits time here, unlike the short preflight queue.
      maxWaitMs: Infinity,
      maxWaiters: () => (this.d.releaseCapacity?.() ?? STANDARD_CAPACITY).maxQueuedPerOrg,
    },
  );

  private async runPolicies(group: PolicyGroup): Promise<HookOutcome | undefined> {
    const { src, signal, orgId, timeoutMs, reboundDeadline } = group;
    // A call that crossed the freeze inside authorization has no turn yet.
    // A call already queued here keeps its turn through the one permitted rebind.
    if (group.releaseTurn) return this.runGroup(group, reboundDeadline);
    const frozen =
      reboundDeadline !== undefined || !!src.inflight.installGate || this.paused.has(src);
    if (!frozen && !this.releasing.size) return this.runGroup(group);
    const key = JSON.stringify([src.name, orgId]);
    if (!frozen && !this.releasing.has(key)) return this.runGroup(group);
    if (frozen) this.releasing.set(key, (this.releasing.get(key) ?? 0) + 1);
    const deadline = reboundDeadline ?? performance.now() + timeoutMs;
    let release: (() => void) | undefined;
    try {
      try {
        release = await this.releaseSlots.acquire(
          key,
          "service",
          () => (this.d.releaseCapacity?.() ?? STANDARD_CAPACITY).preflightsPerOrg,
          signal,
          deadline,
        );
      } catch (error) {
        signal.throwIfAborted();
        // Timers can fire just before the clock reaches the requested deadline.
        // Classify the actual refusal instead of sampling the clock again.
        const cause = error instanceof PolicyReleaseRefusal ? error.kind : "hook_error";
        return {
          allowed: false,
          plugin: src.name,
          reason:
            cause === "release_queue_full"
              ? `The ${src.name} policy check queue is full during an upgrade`
              : cause === "timeout"
                ? timeoutReason(src.name)
                : failedReason(src.name),
          cause,
        };
      }
      signal.throwIfAborted();
      return await this.runGroup({ ...group, releaseTurn: true }, deadline);
    } finally {
      release?.();
      if (frozen) {
        const left = (this.releasing.get(key) ?? 1) - 1;
        if (left) this.releasing.set(key, left);
        else this.releasing.delete(key);
      }
    }
  }

  /** One plugin's policy hooks in registration order. */
  private async runGroup(
    group: PolicyGroup,
    firstDeadline?: number,
  ): Promise<HookOutcome | undefined> {
    const { src, hooks, signal, timeoutMs } = group;
    if (hooks.length === 1) return this.runChain(group, firstDeadline);
    for (let pause = this.paused.get(src); pause; pause = this.paused.get(src)) {
      firstDeadline ??= performance.now() + timeoutMs;
      const wait = linkSignals([signal]);
      wait.deadline(firstDeadline - performance.now());
      try {
        await untilAborted(pause, wait.signal);
      } catch {
        signal.throwIfAborted();
        return {
          allowed: false,
          plugin: src.name,
          reason: timeoutReason(src.name),
          cause: "timeout",
        };
      } finally {
        wait.dispose();
      }
    }
    const run = this.runChain(group, firstDeadline);
    let active = this.chains.get(src);
    if (!active) {
      active = new Set();
      this.chains.set(src, active);
    }
    active.add(run);
    try {
      return await run;
    } finally {
      active.delete(run);
    }
  }

  private async runChain(
    group: PolicyGroup,
    firstDeadline?: number,
  ): Promise<HookOutcome | undefined> {
    const { src, hooks, mount, payload, call, signal, timeoutMs, orgId, reboundDeadline } = group;
    const plugin = src.name;
    for (const [index, hook] of hooks.entries()) {
      const deadline =
        reboundDeadline ??
        (index === 0 ? firstDeadline : undefined) ??
        performance.now() + timeoutMs;
      if (signal.aborted) throw signal.reason;
      let r: CallResult;
      try {
        if (src.inflight.installGate) await src.inflight.installGate.wait(signal, deadline);
        signal.throwIfAborted();
        if (performance.now() >= deadline) r = { kind: "timeout" };
        else
          r = await src.inflight.run(
            signal,
            (s) => this.call(hook, payload, call, s, deadline - performance.now()),
            registrationKeys.hook(hook.mount, hook.mode),
          );
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        let failureReason = err;
        // Never replay an earlier policy in this group. Re-resolve the entire mount on
        // the exact published successor, including org enablement and effective config.
        if (!index && reboundDeadline === undefined && err instanceof SupersededBeforeAdmission) {
          const next = this.d.current(plugin);
          if (
            next &&
            src.inflight.canRebind(err, next.inflight, signal) &&
            performance.now() < deadline
          ) {
            const budget = linkSignals([signal]);
            budget.deadline(deadline - performance.now());
            try {
              const enabled = await untilAborted(this.d.enabledPlugins(orgId), budget.signal);
              if (!enabled.has(plugin)) throw err;
              const effective = await untilAborted(
                this.d.effectiveConfig(orgId, plugin),
                budget.signal,
              );
              const policies = next.hooks.filter((h) => h.mount === mount && h.mode === "policy");
              if (
                !effective.ok ||
                !policies.length ||
                this.d.current(plugin) !== next ||
                budget.signal.aborted
              )
                throw err;
              // Observers resolved after the decision must see the new config too.
              call.config = effective.config;
              return await this.runPolicies({
                ...group,
                src: next,
                hooks: policies,
                reboundDeadline: deadline,
              });
            } catch (failure) {
              if (signal.aborted) throw signal.reason;
              failureReason = failure;
            } finally {
              budget.dispose();
            }
          }
        }
        r = { kind: "error", message: errMsg(failureReason) };
      }
      if (signal.aborted) throw signal.reason;
      if (r.kind === "error") {
        this.d.log.warn("plugin policy hook failed; denying the call", {
          plugin,
          mount,
          error: r.message,
        });
        return {
          allowed: false,
          plugin,
          reason: failedReason(plugin),
          cause: "hook_error",
          detail: clipDetail(r.message),
        };
      }
      if (r.kind === "timeout") {
        const detail = `did not finish within ${timeoutMs} ms`;
        this.d.log.warn("plugin policy hook timed out; denying the call", {
          plugin,
          mount,
          timeoutMs,
        });
        return { allowed: false, plugin, reason: timeoutReason(plugin), cause: "timeout", detail };
      }
      if (r.deny !== undefined) {
        return { allowed: false, plugin, reason: sanitizeDenyReason(r.deny), cause: "deny" };
      }
    }
    return undefined;
  }

  /** Fire-and-forget observe call through the instance's in-flight tracker, capped per plugin. */
  private dispatchObserve(
    mount: AvailableHook,
    src: HookSource,
    hook: RegisteredHook,
    payload: unknown,
    call: { config: unknown },
    signal: AbortSignal,
  ): void {
    const plugin = src.name;
    const n = this.observing.get(plugin) ?? 0;
    if (n >= OBSERVE_INFLIGHT_MAX) {
      void this.warnOnce(
        plugin,
        mount,
        "overflow",
        "plugin observe hook dropped: too many calls in flight",
        `limit ${OBSERVE_INFLIGHT_MAX}`,
      );
      return;
    }
    const timeoutMs = this.d.config().hooks.timeoutMs;
    this.observing.set(plugin, n + 1);
    void (async () => {
      try {
        const r = await src.inflight.run(
          signal,
          (s) => this.call(hook, payload, call, s, timeoutMs),
          registrationKeys.hook(hook.mount, hook.mode),
        );
        if (r.kind === "error" || r.kind === "timeout") {
          await this.warnOnce(
            plugin,
            mount,
            "failed",
            "plugin observe hook failed; the call continued",
            r.kind === "timeout" ? `timed out after ${timeoutMs} ms` : r.message,
          );
        }
      } catch (err) {
        // the caller aborted or the instance was revoked: nothing to report to anyone
        this.d.log.info("plugin observe hook cut off", { plugin, mount, reason: errMsg(err) });
      } finally {
        const left = (this.observing.get(plugin) ?? 1) - 1;
        if (left <= 0) this.observing.delete(plugin);
        else this.observing.set(plugin, left);
      }
    })();
  }

  /**
   * Calls one handler with its own signal (aborted on timeout or when `s` aborts). Rejects with
   * `s.reason` when `s` aborts first, so callers can tell an abort from a hook failure.
   */
  private async call(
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
      if ("err" in result) return { kind: "error", message: errMsg(result.err) };
      const v = result.v as unknown;
      if (hook.mode === "policy") {
        const verdict = policyVerdict(v);
        return verdict.kind === "allow" ? { kind: "ok" } : { kind: "ok", deny: verdict.reason };
      }
      if (
        typeof v === "object" &&
        v !== null &&
        typeof (v as { deny?: unknown }).deny === "string"
      ) {
        return { kind: "ok", deny: (v as { deny: string }).deny };
      }
      return { kind: "ok" };
    } finally {
      clearTimeout(timer);
      abort.cleanup();
      s.removeEventListener("abort", onAbort);
    }
  }

  /** Logs a warning at most once per plugin, mount and kind per minute (counter in Redis, TTL). */
  private async warnOnce(
    plugin: string,
    mount: AvailableHook,
    kind: string,
    msg: string,
    error: string,
  ): Promise<void> {
    const key = `capk:hook-warn:${plugin}:${mount}:${kind}`;
    let first = true;
    try {
      first = await this.d.locks.lease(key, "1", WARN_WINDOW_MS);
    } catch {
      // Redis unavailable: log anyway rather than hiding the failure
    }
    if (first) this.d.log.warn(msg, { plugin, mount, error });
  }
}
