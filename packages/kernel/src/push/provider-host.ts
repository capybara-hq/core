import { PUSH_PROVIDER_EXTENSION_POINT, type PushProvider } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { isIsolatedPoint, isolatedCallBudget } from "../extensions/isolated/cold-start.js";
import { isolatedFailureFields } from "../extensions/isolated/failure-fields.js";
import {
  PlatformCapabilityPolicy,
  PlatformCapabilityPolicyModule,
} from "../extensions/platform-capability-policy.js";
import { ExtensionRegistry, ExtensionRegistryModule } from "../extensions/registry.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { untilAborted } from "../until-aborted.js";

/**
 * The budget for one provider's `apps()`. An isolated provider answers from its deployment lane,
 * which may first have to start (after a deploy or an idle reap):
 * - a device registration adds the lane start budget (`isolatedCallBudget`), so it is not refused
 *   with `push.provider_unavailable` (which a client takes as final) while the lane starts;
 * - the public meta, which every client reads on every request, keeps this budget alone: on a cold
 *   lane it lists the provider as not covering anything this time, and since the call it gave up
 *   on is not cancelled (`apps()` takes no signal), the lane keeps starting and the next request
 *   lists the coverage.
 */
export const PUSH_APPS_TIMEOUT_MS = 2_000;

/** One app id and the push providers whose credentials cover it. */
export interface PushCoverage {
  appId: string;
  providers: string[];
}

/**
 * Reads the `push-provider@1` extensions the registry holds. Nothing is cached (the public meta
 * calls {@link coverage} on every request). Each provider reads its current app coverage within
 * the apps deadline.
 */
@Injectable()
export class PushProviderHost {
  constructor(
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(PlatformCapabilityPolicy)
    private readonly policy: Pick<PlatformCapabilityPolicy, "allows" | "deniedExtensions">,
  ) {}

  /** The `@1` provider of `plugin`, or null when it provides none (or is not loaded). */
  provider(plugin: string): PushProvider | null {
    const entry = this.registry
      .list("push-provider")
      .find((e) => e.plugin === plugin && e.capability === PUSH_PROVIDER_EXTENSION_POINT);
    return entry === undefined ? null : (entry.impl as PushProvider);
  }

  /** The deployment policy gate. The caller still checks registration and app coverage. */
  allows(plugin: string): Promise<boolean> {
    return this.policy.allows("push-provider", plugin);
  }

  /**
   * Whether `plugin`'s credentials cover `appId`; a throwing `apps()`, or one slower than its
   * budget ({@link PUSH_APPS_TIMEOUT_MS}, plus room for an isolated lane to start), counts as not
   * covered.
   */
  async covers(plugin: string, appId: string, provider = this.provider(plugin)): Promise<boolean> {
    if (provider === null) return false;
    const budget = isolatedCallBudget(provider, PUSH_APPS_TIMEOUT_MS);
    return (await this.appsOf(plugin, provider, "warn", budget)).includes(appId);
  }

  /** Every covered app id with its providers, sorted by app id, then provider name. */
  async coverage(): Promise<PushCoverage[]> {
    const byApp = new Map<string, Set<string>>();
    await Promise.all(
      (await this.availableEntries()).map(async (entry) => {
        // the public meta: no lane start budget (see PUSH_APPS_TIMEOUT_MS)
        const apps = await this.appsOf(
          entry.plugin,
          entry.impl as PushProvider,
          "debug",
          PUSH_APPS_TIMEOUT_MS,
        );
        for (const appId of apps) {
          const set = byApp.get(appId) ?? new Set<string>();
          set.add(entry.plugin);
          byApp.set(appId, set);
        }
      }),
    );
    const cmp = (a: string, b: string) => {
      if (a < b) return -1;
      return a > b ? 1 : 0;
    };
    return [...byApp.keys()].sort(cmp).map((appId) => ({
      appId,
      providers: [...(byApp.get(appId) as Set<string>)].sort(cmp),
    }));
  }

  /** Whether any loaded push provider can receive new work. */
  async any(): Promise<boolean> {
    return (await this.availableEntries()).length > 0;
  }

  private async availableEntries() {
    const entries = this.registry
      .list("push-provider")
      .filter((entry) => entry.capability === PUSH_PROVIDER_EXTENSION_POINT);
    if (entries.length === 0) return entries;
    const denied = await this.policy.deniedExtensions("push-provider");
    return entries.filter((entry) => !denied.has(entry.plugin));
  }

  /**
   * `apps()` of one provider within `timeoutMs`; a throw is logged with the plugin name only (never
   * config). The public meta lists coverage on every request, so that path logs at debug, not warn.
   * Giving up does not cancel the call (`apps()` takes no signal): an isolated lane it started
   * keeps starting.
   */
  private async appsOf(
    plugin: string,
    provider: PushProvider,
    level: "warn" | "debug",
    timeoutMs: number,
  ): Promise<readonly string[]> {
    const startedAt = performance.now();
    try {
      return await untilAborted(
        Promise.resolve().then(() => provider.apps()),
        AbortSignal.timeout(timeoutMs),
      );
    } catch (err) {
      // an isolated provider: its closed code, a lane cold start and the elapsed time, no message
      this.log[level]("push provider apps() failed", {
        plugin,
        ...(isIsolatedPoint(provider) && isolatedFailureFields(err, startedAt)),
      });
      return [];
    }
  }
}

/** {@link PushProviderHost}: below the extension host, imported by the domains that push. */
@Module({
  imports: [ExtensionRegistryModule, PlatformCapabilityPolicyModule],
  providers: [PushProviderHost],
  exports: [PushProviderHost],
})
export class PushHostModule {}
