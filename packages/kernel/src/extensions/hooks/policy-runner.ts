import { STANDARD_CAPACITY } from "../../config/capacity-presets.js";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import { registrationKeys } from "../inflight.js";
import { PreflightSlots } from "../isolated/preflight-slots.js";
import { SupersededBeforeAdmission } from "../isolated/rpc-frame.js";
import {
  clipDetail,
  failedReason,
  invokeHookCall,
  releaseRefusalReason,
  timeoutReason,
} from "./helpers.js";
import {
  type CallResult,
  type HookOutcome,
  type HookRegistryDeps,
  type HookSource,
  type PolicyGroup,
  PolicyReleaseRefusal,
} from "./types.js";

/**
 * Coordinates policy hook group execution, upgrade pause barriers, release-queue pacing, and
 * single-rebind retry when a revision is superseded before admission.
 */
export class PolicyRunner {
  // Hook ordinals are local to a revision. Finish a started group on A before
  // freezing its lanes. Restarting at hook one could repeat a side effect, and
  // continuing at the same ordinal on B could skip a newly inserted policy.
  private readonly chains = new WeakMap<HookSource, Set<Promise<HookOutcome | undefined>>>();
  private readonly paused = new WeakMap<HookSource, Promise<void>>();

  // The freeze collects steady traffic into a burst. Pace its release per plugin
  // and org at the service principal's share, before the real 50 ms preflight.
  // No grant, lane or preflight slot is held while waiting here.
  private readonly releasing = new Map<string, number>();
  private readonly releaseSlots: PreflightSlots;

  constructor(private readonly d: HookRegistryDeps) {
    this.releaseSlots = new PreflightSlots(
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
  }

  async pausePolicyGroups(src: HookSource, signal: AbortSignal): Promise<() => void> {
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

  async runPolicies(group: PolicyGroup): Promise<HookOutcome | undefined> {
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
          reason: releaseRefusalReason(src.name, cause),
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
    let effectiveDeadline = firstDeadline;
    for (let pause = this.paused.get(src); pause; pause = this.paused.get(src)) {
      effectiveDeadline ??= performance.now() + timeoutMs;
      const wait = linkSignals([signal]);
      wait.deadline(effectiveDeadline - performance.now());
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
    const run = this.runChain(group, effectiveDeadline);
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
    const { src, hooks, payload, call, signal, timeoutMs, reboundDeadline } = group;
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
        else {
          r = await src.inflight.run(
            signal,
            (s) => invokeHookCall(hook, payload, call, s, deadline - performance.now()),
            registrationKeys.hook(hook.mount, hook.mode),
          );
        }
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        const rebound = await this.tryRebind(group, index, err, deadline);
        if (rebound.handled) return rebound.outcome;
        r = { kind: "error", error: rebound.failureReason };
      }
      if (signal.aborted) throw signal.reason;
      const denial = this.outcomeForResult(group, r);
      if (denial) return denial;
    }
    return undefined;
  }

  /**
   * Never replay an earlier policy in this group. Re-resolve the entire mount on
   * the exact published successor, including org enablement and effective config.
   */
  private async tryRebind(
    group: PolicyGroup,
    index: number,
    err: unknown,
    deadline: number,
  ): Promise<
    { handled: true; outcome: HookOutcome | undefined } | { handled: false; failureReason: unknown }
  > {
    const { src, mount, call, signal, orgId, reboundDeadline } = group;
    const plugin = src.name;
    if (
      index !== 0 ||
      reboundDeadline !== undefined ||
      !(err instanceof SupersededBeforeAdmission)
    ) {
      return { handled: false, failureReason: err };
    }
    const next = this.d.current(plugin);
    if (
      !next ||
      !src.inflight.canRebind(err, next.inflight, signal) ||
      performance.now() >= deadline
    ) {
      return { handled: false, failureReason: err };
    }
    const budget = linkSignals([signal]);
    budget.deadline(deadline - performance.now());
    try {
      const enabled = await untilAborted(this.d.enabledPlugins(orgId), budget.signal);
      if (!enabled.has(plugin)) throw err;
      const effective = await untilAborted(this.d.effectiveConfig(orgId, plugin), budget.signal);
      const policies = next.hooks.filter((h) => h.mount === mount && h.mode === "policy");
      if (
        !effective.ok ||
        !policies.length ||
        this.d.current(plugin) !== next ||
        budget.signal.aborted
      ) {
        throw err;
      }
      // Observers resolved after the decision must see the new config too.
      call.config = effective.config;
      const outcome = await this.runPolicies({
        ...group,
        src: next,
        hooks: policies,
        reboundDeadline: deadline,
      });
      return { handled: true, outcome };
    } catch (failure) {
      if (signal.aborted) throw signal.reason;
      return { handled: false, failureReason: failure };
    } finally {
      budget.dispose();
    }
  }

  private outcomeForResult(group: PolicyGroup, r: CallResult): HookOutcome | undefined {
    const plugin = group.src.name;
    const { mount, timeoutMs, diagnostics } = group;
    if (r.kind === "error") {
      const error = diagnostics.error(r.error);
      this.d.log.warn("plugin policy hook failed; denying the call", {
        plugin,
        mount,
        error,
      });
      return {
        allowed: false,
        plugin,
        reason: failedReason(plugin),
        cause: "hook_error",
        detail: clipDetail(error),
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
      return { allowed: false, plugin, reason: diagnostics.deny(r.deny), cause: "deny" };
    }
    return undefined;
  }
}
