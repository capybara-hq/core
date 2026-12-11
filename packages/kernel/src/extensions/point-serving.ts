import { Inject, Injectable, Module } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { EffectiveConfigs } from "./effective-config.js";
import { isExtensionEnabled } from "./enabled.js";
import type { ProviderConfigured } from "./isolated/codecs/provider-config.js";
import { isIsolatedPoint } from "./isolated/cold-start.js";
import { isolatedFailureFields } from "./isolated/failure-fields.js";
import { ExtensionRegistry } from "./registry.js";
import { ExtensionStateModule } from "./state.module.js";

/**
 * One provider of a multi-provider extension point for an org (`ExtensionPointDefaults`), with its
 * effective deployment config for the org, to pass back to it.
 */
export interface PointProvider<T> {
  extension: string;
  impl: T;
  config: unknown;
}

/** A provider that could serve an org now, with its effective config for the org. */
export interface Candidate {
  extension: string;
  impl: unknown;
  config: unknown;
}

/**
 * Whether one provider of an extension point serves an org now (web tools spec §6, layering spec
 * A §6): loaded on this replica and providing the point, enabled in the org, a valid effective
 * config for the org, and `configured(config)` not false. Per call, never cached in process.
 * `ExtensionPointDefaults` evaluates its candidates through it; it sits below the extensions
 * module (registry, effective configs and the database only), so the conversation access check
 * (an external conversation is visible while its target serves the org) can inject it without a
 * module cycle (writing-kernel-api: a cycle is cut by a shared provider both sides inject).
 */
@Injectable()
export class ExtensionPointServing {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "list">,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
  ) {}

  /**
   * Whether the one provider `extension` of `point` (the name without the major) serves `orgId`
   * now. A provider whose status cannot be read counts as not serving (logged to `log`, the
   * caller's context logger when it passes one).
   */
  async serves(
    orgId: string,
    point: string,
    extension: string,
    log: KernelLogger = this.log,
  ): Promise<boolean> {
    return (await this.providerOf(orgId, point, extension, log)) !== null;
  }

  /**
   * {@link serves} for a caller that has just read the extension's intent in `orgId` as on
   * (`isExtensionEnabled`): only the loaded provider and its candidacy ({@link evaluate}) are
   * checked, so the intent query does not run twice.
   */
  async servesEnabled(
    orgId: string,
    point: string,
    extension: string,
    log: KernelLogger = this.log,
  ): Promise<boolean> {
    const entry = this.registry.list(point).find((e) => e.plugin === extension);
    if (!entry) return false;
    return (await this.evaluate(orgId, point, extension, entry.impl, new Set(), log)) !== undefined;
  }

  /**
   * The one provider `extension` of `point` when it {@link serves} `orgId` now, with its
   * implementation and effective config for the org; null otherwise.
   */
  async providerOf<T>(
    orgId: string,
    point: string,
    extension: string,
    log: KernelLogger = this.log,
  ): Promise<PointProvider<T> | null> {
    const entry = this.registry.list(point).find((e) => e.plugin === extension);
    if (!entry || !(await isExtensionEnabled(this.kdb.db, orgId, extension))) return null;
    const c = await this.evaluate(orgId, point, extension, entry.impl, new Set(), log);
    return c === undefined ? null : { extension: c.extension, impl: c.impl as T, config: c.config };
  }

  /**
   * The candidacy of a provider the caller found enabled in the org: a valid effective config and
   * `configured(config)` not false. Undefined when it is off; a provider whose status could not be
   * read is also added to `failed` and logged to `log` (the caller's context logger, so the warning
   * names the service that excluded it).
   */
  async evaluate(
    orgId: string,
    point: string,
    extension: string,
    impl: unknown,
    failed: Set<string>,
    log: KernelLogger = this.log,
  ): Promise<Candidate | undefined> {
    // spec A §6: an org whose effective config is not valid gets no call from this extension
    let effective: Awaited<ReturnType<EffectiveConfigs["get"]>>;
    try {
      effective = await this.effective.get(orgId, extension);
    } catch (err) {
      log.warn("extension point provider excluded, cannot read its effective config", {
        orgId,
        point,
        extension,
        err,
      });
      failed.add(extension);
      return undefined;
    }
    if (!effective.ok) return undefined;
    const configured = (impl as { configured?: ProviderConfigured }).configured;
    if (typeof configured === "function") {
      let ok: boolean;
      const startedAt = performance.now();
      try {
        ok =
          (await (point === "directory" ||
          point === "web-search" ||
          point === "web-fetch" ||
          point === "counter"
            ? configured.call(impl, effective.config, undefined, orgId)
            : configured.call(impl, effective.config))) !== false;
      } catch (err) {
        log.warn("extension point provider excluded, configured() threw", {
          orgId,
          point,
          extension,
          // an isolated provider: the closed code (a lane cold start apart from a deadline) and
          // the elapsed time
          ...(isIsolatedPoint(impl) ? isolatedFailureFields(err, startedAt) : { err }),
        });
        failed.add(extension);
        return undefined;
      }
      if (!ok) return undefined;
    }
    return { extension, impl, config: effective.config };
  }
}

/** The one {@link ExtensionPointServing} (below `ExtensionsModule`, which re-exports it). */
@Module({
  imports: [ExtensionStateModule],
  providers: [ExtensionPointServing],
  exports: [ExtensionPointServing],
})
export class ExtensionPointServingModule {}
