import { EXTENSION_POINTS } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { orgCapsTopic, PLATFORM_CAPS_TOPIC } from "../invalidation/hints.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { CapabilityAvailability } from "./capability-availability.js";
import { enabledExtensionsQuery, isExtensionEnabled } from "./enabled.js";
import { OrgExtensionConfigs } from "./org-config.js";
import { type Candidate, ExtensionPointServing, type PointProvider } from "./point-serving.js";
import { ExtensionRegistry } from "./registry.js";

/**
 * The outcome of {@link ExtensionPointDefaults.resolve}: the provider with its effective deployment
 * config for the org (layering spec A §6), to pass back to it.
 */
export type PointResolution<T> =
  | { ok: true; extension: string; impl: T; config: unknown }
  | { ok: false; reason: "none" | "ambiguous" };

export type { PointProvider } from "./point-serving.js";

/** Available providers and defaults for one point. */
export interface PointDefaultView {
  point: string;
  /** The extensions that could serve the org now, by name. */
  candidates: string[];
  /** The stored default, also when it is not a candidate now. */
  default: string | null;
  /** The extension a call would use now; null when there is none or the choice is ambiguous. */
  effective: string | null;
}

type PointDefaultSource = "org_default" | "platform_default" | "sole_candidate";

export interface OrgPointDefaultView extends PointDefaultView {
  /** The first applicable choice in the org, platform, then sole-provider order. */
  effectiveSource: PointDefaultSource | null;
}

/** The extension points whose provider each org chooses (`selection: "org-default"`). */
function selectionPoints(): string[] {
  return Object.entries(EXTENSION_POINTS)
    .filter(([, info]) => info.selection === "org-default")
    .map(([name]) => name);
}

const isWebPoint = (point: string): boolean => point === "web-search" || point === "web-fetch";

const hasSelection = (point: string): boolean =>
  EXTENSION_POINTS[point]?.selection === "org-default";

/**
 * The org default provider of an `org-default` extension point (web tools spec §6). Per call,
 * never cached in process: the candidates are the providers loaded on this replica that are
 * enabled in the org, whose effective deployment config for the org (layering spec A §6) is valid,
 * and whose `configured(config)` (when present) does not return false with it. Web points also
 * require platform provider availability. An eligible org default wins, then an eligible
 * platform default, then a sole candidate. A saved choice stays when its provider is unavailable.
 */
@Injectable()
export class ExtensionPointDefaults {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "list">,
    @Inject(OrgExtensionConfigs) private readonly orgConfigs: Pick<OrgExtensionConfigs, "get">,
    /** One provider's candidacy (shared with the access checks, below the extensions module). */
    @Inject(ExtensionPointServing)
    private readonly serving: Pick<
      ExtensionPointServing,
      "evaluate" | "serves" | "servesEnabled" | "providerOf"
    >,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
  ) {}

  /**
   * The provider of `point` (the name without the major, e.g. `web-search`) for `orgId`, with the
   * effective deployment config for the org to pass back to it. Throws when the point has no
   * `selection`.
   */
  async resolve<T>(orgId: string, point: string): Promise<PointResolution<T>> {
    if (!hasSelection(point)) {
      throw new Error(`extension point ${point} has no org-default selection`);
    }
    const { candidates } = await this.candidates(orgId, point);
    const chosen =
      candidates.length <= 1
        ? pick(candidates)
        : pick(
            candidates,
            (await this.storedDefaults(orgId)).get(point),
            isWebPoint(point) ? (await this.platformDefaults()).get(point) : undefined,
          );
    if (!chosen.ok) return chosen;
    const c = chosen.candidate;
    return {
      ok: true,
      extension: c.extension,
      impl: c.impl as T,
      config: c.config,
    };
  }

  /**
   * Every provider of `point` (the name without the major, e.g. `context`) that could serve
   * `orgId` now, in extension-name order: the same candidates {@link resolve} chooses from (loaded
   * here, enabled in the org, valid effective config, `configured()` not false), for points whose
   * every enabled provider is used (no `selection`). `failed`: the providers enabled in the org
   * whose status could not be read (reading the effective config or `configured()` threw, e.g. a
   * transient database error); they are neither serving nor known to be off. An invalid effective
   * config is not a read error: that provider is off.
   */
  async providersFor<T>(
    orgId: string,
    point: string,
  ): Promise<{ providers: PointProvider<T>[]; failed: Set<string> }> {
    const { candidates, failed } = await this.candidates(orgId, point);
    return {
      providers: candidates.map((c) => ({
        extension: c.extension,
        impl: c.impl as T,
        config: c.config,
      })),
      failed,
    };
  }

  /** Every `org-default` point with its candidates, stored default and effective provider. */
  async list(orgId: string): Promise<OrgPointDefaultView[]> {
    const [stored, platform] = await Promise.all([
      this.storedDefaults(orgId),
      this.platformDefaults(),
    ]);
    const out: OrgPointDefaultView[] = [];
    for (const point of selectionPoints()) {
      const { candidates } = await this.candidates(orgId, point);
      const chosen = pick(candidates, stored.get(point), platform.get(point));
      out.push({
        point,
        candidates: candidates.map((c) => c.extension),
        default: stored.get(point) ?? null,
        effective: chosen.ok ? chosen.candidate.extension : null,
        effectiveSource: chosen.ok ? chosen.source : null,
      });
    }
    return out;
  }

  /** Whether each `org-default` point has a provider for the org now (no extension names). */
  async available(orgId: string): Promise<{ point: string; available: boolean }[]> {
    const out: { point: string; available: boolean }[] = [];
    for (const point of selectionPoints()) {
      out.push({ point, available: (await this.resolve(orgId, point)).ok });
    }
    return out;
  }

  /**
   * Stores an eligible provider as the org's default. Previously saved values survive a pause
   * or a failed configuration so they can be reused when the provider is available again.
   */
  @Transactional()
  async setDefault(
    orgId: string,
    point: string,
    extension: string,
    actorId: string,
    /** Merged into the audit detail (a write made through the Platform tool). */
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    const db = this.kdb.db;
    const problem = await this.defaultSelectionProblem(orgId, point, extension);
    if (problem !== null) throw new ApiError("validation_failed", problem);
    await db
      .insertInto("org_extension_point_defaults")
      .values({ org_id: orgId, point, extension, updated_by: actorId })
      .onConflict((oc) =>
        oc.columns(["org_id", "point"]).doUpdateSet({
          extension,
          updated_by: actorId,
          updated_at: new Date(),
        }),
      )
      .execute();
    await audit(db, {
      actorAccountId: actorId,
      orgId,
      action: "extension_point.default_set",
      target: point,
      detail: { point, extension, ...auditDetail },
    });
    this.hints.publishAfterCommit([orgCapsTopic(orgId)], { kind: "capabilities" });
  }

  /** Why the requested org default cannot be saved, shared by the route and operation precheck. */
  async defaultSelectionProblem(
    orgId: string,
    point: string,
    extension: string,
  ): Promise<string | null> {
    if (!hasSelection(point))
      return `${point} is not an extension point with an organization default`;
    const { candidates } = await this.candidates(orgId, point);
    if (candidates.some((c) => c.extension === extension)) return null;
    const reason = await this.ineligibleDefaultReason(orgId, point, extension);
    return `Provider ${extension} for ${point} ${reason}`;
  }

  private async ineligibleDefaultReason(
    orgId: string,
    point: string,
    extension: string,
  ): Promise<string> {
    if (isWebPoint(point)) {
      const row = (await this.availability.listPlatform(point)).find(
        (provider) => provider.extension === extension,
      );
      if (!row) return "is not registered on this deployment";
      if (!row.effective) return "is paused by the platform";
    } else if (!this.registry.list(point).some((entry) => entry.plugin === extension)) {
      return "is not registered on this deployment";
    }
    if (!(await isExtensionEnabled(this.kdb.db, orgId, extension))) {
      return "is not enabled in this organization";
    }
    return "has no valid configuration for this organization";
  }

  /** Platform projection independent of any one org's config or grants. */
  async listPlatform(exclude: ReadonlySet<string> = new Set()): Promise<PointDefaultView[]> {
    const stored = await this.platformDefaults();
    return Promise.all(
      selectionPoints()
        .filter(isWebPoint)
        .map(async (point) => {
          const candidates = (await this.availability.listPlatform(point)).filter(
            (provider) => provider.effective && !exclude.has(provider.extension),
          );
          const saved = stored.get(point);
          const preferred = saved !== undefined && !exclude.has(saved) ? saved : undefined;
          const chosen = pick(candidates, undefined, preferred);
          return {
            point,
            candidates: candidates.map(({ extension }) => extension),
            default: preferred ?? null,
            effective: chosen.ok ? chosen.candidate.extension : null,
          };
        }),
    );
  }

  @Transactional()
  async setPlatformDefault(
    point: string,
    extension: string | null,
    actorId: string,
  ): Promise<void> {
    if (!isWebPoint(point)) {
      throw new ApiError("validation_failed", `${point} has no platform default`);
    }
    const db = this.kdb.db;
    if (extension === null) {
      await db.deleteFrom("platform_extension_point_defaults").where("point", "=", point).execute();
    } else {
      const rows = await this.availability.listPlatform(point);
      if (!rows.some((r) => r.extension === extension && r.effective)) {
        throw new ApiError(
          "validation_failed",
          `Choose an available platform provider for ${point}`,
        );
      }
      await db
        .insertInto("platform_extension_point_defaults")
        .values({ point, extension })
        .onConflict((oc) => oc.column("point").doUpdateSet({ extension }))
        .execute();
    }
    await audit(db, {
      actorAccountId: actorId,
      action: "extension_point.default_set",
      target: point,
      detail: { point, extension },
    });
    this.hints.publishAfterCommit([PLATFORM_CAPS_TOPIC], { kind: "capabilities" });
  }

  private async platformDefaults(): Promise<Map<string, string>> {
    const rows = await this.kdb.db
      .selectFrom("platform_extension_point_defaults")
      .select(["point", "extension"])
      .execute();
    return new Map(rows.map((r) => [r.point, r.extension]));
  }

  /**
   * The candidates of `point` in `orgId`, by extension name, and the enabled providers whose status
   * could not be read (a read or `configured()` threw: excluded, logged). A provider whose
   * effective config is invalid is excluded but not `failed`: it is known to be off.
   */
  private async candidates(
    orgId: string,
    point: string,
  ): Promise<{ candidates: Candidate[]; failed: Set<string> }> {
    const registered = this.registry.list(point);
    if (registered.length === 0) return { candidates: [], failed: new Set() };
    const db = this.kdb.db;
    const enabled = new Set(
      (
        await db
          .selectFrom(enabledExtensionsQuery(db, orgId).as("en"))
          .select("en.plugin")
          .execute()
      ).map((r) => r.plugin),
    );
    const platformWebProviders = isWebPoint(point)
      ? new Set(
          (await this.availability.listPlatform(point))
            .filter((provider) => provider.effective)
            .map(({ extension }) => extension),
        )
      : undefined;
    const providers = new Map<string, unknown>();
    for (const e of registered) {
      if (
        enabled.has(e.plugin) &&
        (platformWebProviders === undefined || platformWebProviders.has(e.plugin)) &&
        !providers.has(e.plugin)
      ) {
        providers.set(e.plugin, e.impl);
      }
    }
    const out: Candidate[] = [];
    const failed = new Set<string>();
    for (const [extension, impl] of providers) {
      let cfg: { enabled: boolean } | undefined;
      try {
        cfg = await this.orgConfigs.get(orgId, extension);
      } catch (err) {
        this.log.warn("extension point provider excluded, cannot read whether it is enabled", {
          orgId,
          point,
          extension,
          err,
        });
        failed.add(extension);
        continue;
      }
      if (!cfg?.enabled) continue;
      const c = await this.serving.evaluate(orgId, point, extension, impl, failed, this.log);
      if (c) out.push(c);
    }
    out.sort((a, b) => {
      if (a.extension < b.extension) return -1;
      return a.extension > b.extension ? 1 : 0;
    });
    return { candidates: out, failed };
  }

  /**
   * Whether the one provider `extension` of `point` evaluates as a candidate in `orgId`: the
   * criteria of {@link providersFor} / {@link resolve}, with only that provider evaluated
   * ({@link ExtensionPointServing.serves}).
   */
  async serves(orgId: string, point: string, extension: string): Promise<boolean> {
    if (isWebPoint(point)) {
      return (await this.candidates(orgId, point)).candidates.some(
        (c) => c.extension === extension,
      );
    }
    return this.serving.serves(orgId, point, extension, this.log);
  }

  /**
   * {@link serves} for a caller that has just read the extension's intent in `orgId` as on
   * ({@link ExtensionPointServing.servesEnabled}); not for the web points, whose candidacy
   * depends on the other providers.
   */
  async servesEnabled(orgId: string, point: string, extension: string): Promise<boolean> {
    if (isWebPoint(point)) return this.serves(orgId, point, extension);
    return this.serving.servesEnabled(orgId, point, extension, this.log);
  }

  /**
   * The one provider `extension` of `point` when it {@link serves} `orgId` now (same criteria),
   * with its implementation and effective config for the org; null otherwise.
   */
  async providerOf<T>(
    orgId: string,
    point: string,
    extension: string,
  ): Promise<PointProvider<T> | null> {
    if (isWebPoint(point)) {
      const candidate = (await this.candidates(orgId, point)).candidates.find(
        (c) => c.extension === extension,
      );
      return candidate ? { ...candidate, impl: candidate.impl as T } : null;
    }
    return this.serving.providerOf<T>(orgId, point, extension, this.log);
  }

  /** The org's stored defaults, point → extension. */
  private async storedDefaults(orgId: string): Promise<Map<string, string>> {
    const rows = await this.kdb.db
      .selectFrom("org_extension_point_defaults")
      .select(["point", "extension"])
      .where("org_id", "=", orgId)
      .execute();
    return new Map(rows.map((r) => [r.point, r.extension]));
  }
}

/** Among eligible providers, choose the org default, platform default, or a sole provider. */
function pick<T extends { extension: string }>(
  candidates: T[],
  orgDefault?: string,
  platformDefault?: string,
):
  | { ok: true; candidate: T; source: PointDefaultSource }
  | { ok: false; reason: "none" | "ambiguous" } {
  const [only] = candidates;
  if (only === undefined) return { ok: false, reason: "none" };
  const org = candidates.find((c) => c.extension === orgDefault);
  if (org) return { ok: true, candidate: org, source: "org_default" };
  const platform = candidates.find((c) => c.extension === platformDefault);
  if (platform) return { ok: true, candidate: platform, source: "platform_default" };
  if (candidates.length === 1) return { ok: true, candidate: only, source: "sole_candidate" };
  return { ok: false, reason: "ambiguous" };
}
