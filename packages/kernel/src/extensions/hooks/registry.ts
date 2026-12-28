import {
  type AvailableHook,
  type HookHandler,
  type HookPayloads,
  type PolicyHook,
  USAGE_COUNTER_EXTENSION_POINT,
  type UsageReportPayload,
} from "@capybara-hq/plugin-sdk";
import { deepFreeze } from "../deep-freeze.js";
import { NEEDS_CONFIG_REASON } from "../effective-config.js";
import { registrationKeys } from "../inflight.js";
import type { CounterReportAdapter } from "../isolated/codecs/counter.js";
import {
  abortOf,
  clipDetail,
  compareStrings,
  failedReason,
  invokeHookCall,
  localTitleDiagnostics,
  standardDiagnostics,
  unavailableReason,
} from "./helpers.js";
import { PolicyRunner } from "./policy-runner.js";
import {
  type HookDiagnostics,
  HookNeedsConfigError,
  type HookOutcome,
  type HookRegistryDeps,
  type HookSource,
  type LifecycleHook,
  OBSERVE_INFLIGHT_MAX,
  type OrgQueuedHook,
  POLICY_HOOKS_SET,
  type QueuedHook,
  type RegisteredHook,
  WARN_WINDOW_MS,
} from "./types.js";

type HookEntry = { src: HookSource; hook: RegisteredHook };

/**
 * Resolve active instances on every call. Upgrades replace the generation and revocation drains
 * calls through each instance's inflight tracker.
 *
 * {@link run} (Ruling R11):
 * 1. An abort throws the caller's reason and never counts as a denial.
 * 2. Read org enablement and effective config per plugin and clone and freeze the payload.
 *    Preparation failures deny if the mount has any policy hooks, otherwise warn (R10).
 *    Missing enabled policy plugins and invalid configs fail closed before any policy runs
 *    (M-1). Observers without valid config are skipped.
 * 3. Policy hooks run serially by plugin name (registration order within a plugin), each limited
 *    by `hooks.timeoutMs` (read on every run, hot). `{ deny }`, an error or a timeout stops the chain
 *    and denies (including release queue overload). A revoked decision denies without retrying.
 * 4. Resolve active observers again even on denial. Dispatch without awaiting their verdicts.
 *    Each replica caps work per plugin at {@link OBSERVE_INFLIGHT_MAX}. Redis throttles
 *    warnings across replicas.
 */
export class HookRegistry {
  /** In-flight observe calls per plugin on this replica (see {@link OBSERVE_INFLIGHT_MAX}). */
  private readonly observing = new Map<string, number>();
  private readonly policyRunner: PolicyRunner;

  constructor(private readonly d: HookRegistryDeps) {
    this.policyRunner = new PolicyRunner(d);
  }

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
    if (!POLICY_HOOKS_SET.has(mount) || !this.d.expectedPolicy) return [];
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
      .flatMap((src) => this.queuedHandlersForSource(src, mount))
      .sort((a, b) => compareStrings(a.plugin, b.plugin));
  }

  private queuedHandlersForSource<K extends OrgQueuedHook>(
    src: HookSource,
    mount: K,
  ): { plugin: string; handler: HookHandler<K> }[] {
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
    // Local hook failures and verdicts can quote either excerpt. Decide before invoking plugins.
    const diagnostics =
      "conversationKind" in payload && payload.conversationKind === "local"
        ? localTitleDiagnostics
        : standardDiagnostics;
    const prepared = await this.prepareRun(mount, payload, signal, all, unloaded, diagnostics);
    if (prepared.kind === "done") return prepared.outcome;
    const { enabled, frozen, missing, configs } = prepared;
    let outcome = this.initialPolicyOutcome(mount, all, missing, configs);
    if (outcome.allowed) {
      const active = all.filter((e) => enabled.has(e.src.name) && configs.get(e.src.name));
      const timeoutMs = this.d.config().hooks.timeoutMs;
      for (const g of this.groupPolicyEntries(active)) {
        const call = configs.get(g.src.name) as { config: unknown };
        const denied = await this.policyRunner.runPolicies({
          ...g,
          mount,
          payload: frozen,
          diagnostics,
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
    }
    if (options.policyOnly) return outcome;
    this.dispatchObservers(mount, enabled, configs, frozen, signal, diagnostics);
    return outcome;
  }

  private async prepareRun<K extends Exclude<AvailableHook, QueuedHook>>(
    mount: K,
    payload: HookPayloads[K],
    signal: AbortSignal,
    all: HookEntry[],
    unloaded: string[],
    diagnostics: HookDiagnostics,
  ): Promise<
    | { kind: "done"; outcome: HookOutcome }
    | {
        kind: "ready";
        enabled: Set<string>;
        frozen: HookPayloads[K];
        missing: string[];
        configs: Map<string, { config: unknown } | null>;
      }
  > {
    /** Effective config per enabled plugin with a hook here; null = not valid in the org. */
    const configs = new Map<string, { config: unknown } | null>();
    try {
      const enabled = await this.raceAbort(this.d.enabledPlugins(payload.orgId), signal);
      const missing = unloaded.filter((p) => enabled.has(p));
      // M-1: an enabled policy plugin is not loaded on this replica: fail closed (R10 stance);
      // observe hooks, if any, still see the denied call (below)
      if (
        missing.length > 0 &&
        !all.some((e) => e.hook.mode === "observe" && enabled.has(e.src.name))
      ) {
        return { kind: "done", outcome: this.notLoadedDenial(mount, missing) };
      }
      if (!all.some((e) => enabled.has(e.src.name))) {
        return { kind: "done", outcome: { allowed: true } };
      }
      for (const name of new Set(all.map((e) => e.src.name).filter((n) => enabled.has(n)))) {
        const e = await this.raceAbort(this.d.effectiveConfig(payload.orgId, name), signal);
        configs.set(name, e.ok ? { config: e.config } : null);
      }
      // Cost: one clone + deep-freeze per call. The model.request payload carries no media bytes
      // (hookRequestOf, I-3), so it stays small. Freezing in place would freeze the logged object.
      // The clone is skipped when has() is false or no enabled plugin has a hook on this mount.
      const frozen = deepFreeze(structuredClone(payload));
      return { kind: "ready", enabled, frozen, missing, configs };
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      return {
        kind: "done",
        outcome: this.preflightFailure(mount, all, unloaded, diagnostics, err),
      };
    }
  }

  private async raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    const abort = abortOf(signal);
    try {
      return await Promise.race([promise, abort.aborted]);
    } finally {
      abort.cleanup();
    }
  }

  private preflightFailure(
    mount: AvailableHook,
    all: HookEntry[],
    unloaded: string[],
    diagnostics: HookDiagnostics,
    err: unknown,
  ): HookOutcome {
    const raw = diagnostics.error(err);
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

  private initialPolicyOutcome(
    mount: AvailableHook,
    all: HookEntry[],
    missing: string[],
    configs: Map<string, { config: unknown } | null>,
  ): HookOutcome {
    if (missing.length > 0) return this.notLoadedDenial(mount, missing);
    // spec A §6: a policy plugin without a valid config in the org behaves as one not loaded
    const needy = [
      ...new Set(
        all
          .filter((e) => e.hook.mode === "policy" && configs.get(e.src.name) === null)
          .map((e) => e.src.name),
      ),
    ];
    if (needy.length > 0) return this.needsConfigDenial(mount, needy);
    return { allowed: true };
  }

  /** Policy hooks grouped per plugin (entries are sorted, so groups are contiguous). */
  private groupPolicyEntries(active: HookEntry[]): { src: HookSource; hooks: RegisteredHook[] }[] {
    const groups: { src: HookSource; hooks: RegisteredHook[] }[] = [];
    for (const e of active) {
      if (e.hook.mode !== "policy") continue;
      const last = groups[groups.length - 1];
      if (last && last.src === e.src) last.hooks.push(e.hook);
      else groups.push({ src: e.src, hooks: [e.hook] });
    }
    return groups;
  }

  /**
   * Observe hooks are resolved again now: if the plugin was upgraded while the policy hooks ran,
   * the current generation observes (the retiring one no longer accepts calls).
   */
  private dispatchObservers(
    mount: AvailableHook,
    enabled: Set<string>,
    configs: Map<string, { config: unknown } | null>,
    frozen: unknown,
    signal: AbortSignal,
    diagnostics: HookDiagnostics,
  ): void {
    for (const e of this.entries(mount)) {
      const call = configs.get(e.src.name);
      // no config read for it (not valid in the org, or a plugin that appeared meanwhile): skipped
      if (e.hook.mode === "observe" && enabled.has(e.src.name) && call) {
        this.dispatchObserve(mount, e.src, e.hook, frozen, call, signal, diagnostics);
      }
    }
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
  private entries(mount: AvailableHook): HookEntry[] {
    return this.d
      .instances()
      .flatMap((src) => src.hooks.filter((h) => h.mount === mount).map((hook) => ({ src, hook })))
      .sort((a, b) => compareStrings(a.src.name, b.src.name));
  }

  async pausePolicyGroups(src: HookSource, signal: AbortSignal) {
    return this.policyRunner.pausePolicyGroups(src, signal);
  }

  /** Fire-and-forget observe call through the instance's in-flight tracker, capped per plugin. */
  private dispatchObserve(
    mount: AvailableHook,
    src: HookSource,
    hook: RegisteredHook,
    payload: unknown,
    call: { config: unknown },
    signal: AbortSignal,
    diagnostics: HookDiagnostics,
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
          (s) => invokeHookCall(hook, payload, call, s, timeoutMs),
          registrationKeys.hook(hook.mount, hook.mode),
        );
        if (r.kind === "error" || r.kind === "timeout") {
          await this.warnOnce(
            plugin,
            mount,
            "failed",
            "plugin observe hook failed; the call continued",
            r.kind === "timeout" ? `timed out after ${timeoutMs} ms` : diagnostics.error(r.error),
          );
        }
      } catch (err) {
        // the caller aborted or the instance was revoked: nothing to report to anyone
        this.d.log.info("plugin observe hook cut off", {
          plugin,
          mount,
          reason: diagnostics.error(err),
        });
      } finally {
        const left = (this.observing.get(plugin) ?? 1) - 1;
        if (left <= 0) this.observing.delete(plugin);
        else this.observing.set(plugin, left);
      }
    })();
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
