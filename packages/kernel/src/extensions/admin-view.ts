import {
  extensionPointRefs,
  type PluginExtensionSection,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { EXTENSION_ORG_COUNT_PAGE_SIZE } from "../admin/extensions.schemas.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  freshReplica,
  replicaStaleSeconds,
  revisionKey,
  servingKeysOf,
} from "./approved-permissions.js";
import { ExtensionBlobs } from "./blobs.js";
import { bootstrapRefusals } from "./bootstrap-refusals.js";
import { readExtensionDbLoginStates } from "./db-login-state.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { ExtensionDeploymentConfigService } from "./deployment-config.js";
import { ExtensionDisplayNames } from "./display-name.js";
import { EffectiveConfigs } from "./effective-config.js";
import { extensionOrgCountsQuery } from "./enabled.js";
import { ExtensionHost } from "./host.js";
import { type ExtensionInstallRow, ExtensionInstalls } from "./installs.js";
import { ExtensionLifecycle, PLUGINS_CHANGED_TOPIC } from "./lifecycle.js";
import { ExtensionPackageError, permissionSetOfPackage, readExtensionPackage } from "./package.js";
import { buildPermissionSet, type PermissionSet, permissionKeys } from "./permission-set.js";
import type { ExtensionOrgCounts } from "./permission-view.js";
import {
  type AdminExtensionView,
  deriveExtensionStatus,
  migrationWarnings,
  type PackageWarning,
  permissionGroups,
  permissionKeyItems,
  reviewHash,
} from "./permission-view.js";
import { PluginIcons } from "./plugin-icons.js";
import { pluginItemsOf, sourceFields } from "./plugin-items.js";
import { parseProviderConflict } from "./resolve.js";
import { ExtensionRevisionApprovals, type RevisionFacts } from "./revision-approvals.js";
import { type SingleProviderBlock, SingleProviderGuard } from "./single-provider.js";
import {
  type ExtensionSource,
  ISOLATION_UNAVAILABLE,
  replicaReportId,
  replicaServing,
} from "./sources.js";

export { PLUGINS_CHANGED_TOPIC };

/** 内容寻址的包 → 权限集合（包不可变，缓存安全；只作缓存，不是跨副本状态）。 */
const PACKAGE_SET_CACHE_MAX = 256;

/** The kernel bus as the admin operations use it (publish only). */
export interface PublishBus {
  publish(topic: string, payload: unknown): Promise<void>;
}

/** The most client reports an extension view lists (the newest). */
const CLIENT_REPORTS_SHOWN = 50;

/** The raw material for one extension in the admin console (before building the {@link AdminExtensionView}). */
interface Subject {
  name: string;
  source: ExtensionSource;
  version: string;
  set: PermissionSet;
  install: ExtensionInstallRow | null;
  /** The extension points the manifest provides, in declared order (empty when unreadable). */
  provides: string[];
  configurable: boolean;
  /** 配置声明：宿主按 schema 校验的结果；安装记录：看副本行。 */
  configValid: boolean | null;
  /** Why the install record's package cannot be read (`set` is then empty). */
  broken?: string;
  /** The reviewed section of the install record's package (its admission reads it). */
  section?: PluginExtensionSection;
  /** A config-declared extension's revision as its grant is keyed ({@link ExtensionHost}). */
  facts?: RevisionFacts;
  /** 安装记录包里迁移 SQL 的审阅警告（配置声明为空）。 */
  warnings: PackageWarning[];
}

/** 空权限集合（包读不到的降级项）。 */
const EMPTY_SET: PermissionSet = buildPermissionSet({
  provides: [],
  config: { deployment: [] },
  tables: [],
});

/**
 * The package cannot be read -> `extension.package_unavailable` (details and approval cannot be
 * based on an unreadable package).
 */
function assertReadable(s: Subject): void {
  if (s.broken !== undefined) {
    throw new ApiError(
      "extension.package_unavailable",
      `The package of extension ${s.name} cannot be read: ${s.broken}`,
    );
  }
}

/**
 * 部署级插件后台（超级管理员）：列表 / 详情与网页批准权限（D8）。无状态，多副本共用；
 * Status comes from install records, revision grants, replica reports and local config declarations.
 */
@Injectable()
export class ExtensionAdmin {
  private readonly packageSets = new Map<
    string,
    {
      set: PermissionSet;
      warnings: PackageWarning[];
      provides: string[];
      section: PluginExtensionSection;
    }
  >();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The super admin lock (identity/super-admin.ts): joins the transaction. */
    @Inject(SuperAdminLock) readonly _adminLock: SuperAdminLock,
    @Inject(ExtensionBlobs) private readonly blobs: ExtensionBlobs,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    /** The config-declared extensions (this replica's host; the CLI fills it from its inspection). */
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    /** This replica's reconcile after an approval (a no-op where the lifecycle never started: the CLI). */
    @Inject(ExtensionLifecycle) private readonly lifecycle: ExtensionLifecycle,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_BUS) private readonly bus: PublishBus,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(ExtensionDisplayNames) private readonly displayNames: ExtensionDisplayNames,
    /** Which required overridable fields the platform left empty (spec A §5.4a). */
    @Inject(ExtensionDeploymentConfigService)
    private readonly deploymentConfig: ExtensionDeploymentConfigService,
    /** How many orgs still need their own config for such an extension. */
    @Inject(EffectiveConfigs) private readonly effectiveConfigs: EffectiveConfigs,
    /** Which enabled extension keeps a disabled one from being enabled (`enableBlocked`). */
    @Inject(SingleProviderGuard) private readonly singleProvider: SingleProviderGuard,
    /** The plugins' icons (admin catalog routes). */
    @Inject(PluginIcons) private readonly icons: PluginIcons,
    /** The plugin scope sync an approval of an enabled extension owes. */
    @Inject(OutboxService) readonly _outbox: Pick<OutboxService, "add" | "addMany">,
    /** An approval wants the extension's login active; the view reads its state. */
    @Inject(ExtensionDbLogins) readonly _dbLogins: ExtensionDbLogins,
    /** Whether each extension's revision is admitted by its own grant (`pending_approval`). */
    @Inject(ExtensionRevisionApprovals)
    private readonly revisionApprovals: Pick<ExtensionRevisionApprovals, "decideRevisions">,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  bootstrapRefusals() {
    return bootstrapRefusals(this.db);
  }

  /**
   * Every extension (config-declared, then install records, each by name). With `names`, only
   * those: no other package is read, so a caller that needs a few items (the catalog's pending
   * check) neither pays for nor logs about the packages of unrelated extensions.
   */
  async list(names?: ReadonlySet<string>): Promise<AdminExtensionView[]> {
    const subjects = await this.subjects(undefined, names);
    return this.views(subjects);
  }

  /** Which catalog extensions need their own grant or are still waiting to be installed. */
  async needsApproval(names: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    const subjects = await this.subjects(undefined, names);
    const { admitted } = await this.admitted(subjects);
    return new Set([...names].filter((name) => admitted.get(name) !== true));
  }

  /**
   * A single extension; unknown -> `extension.not_found`; package unreadable ->
   * `extension.package_unavailable`. With `allowUnreadable` an unreadable package returns the same
   * degraded item as {@link list} (status failed, with `error`): used after a write has committed, so
   * an operation that took effect is not reported as failed.
   */
  async get(name: string, opts: { allowUnreadable?: boolean } = {}): Promise<AdminExtensionView> {
    const s = (await this.subjects(name))[0];
    if (!s)
      throw new ApiError(
        "extension.not_found",
        `Extension ${name} is not known to this deployment`,
      );
    if (!opts.allowUnreadable) assertReadable(s);
    const [view] = await this.views([s]);
    const [counts] = await this.orgCountsForSubjects([s]);
    return { ...view, ...counts } as AdminExtensionView;
  }

  /**
   * Refuses a name this deployment does not know (`extension.not_found`) without reading its
   * package: for reads keyed by the name that need nothing of the package.
   */
  async assertKnown(name: string): Promise<void> {
    if (this.host.declaredPlugins().some((p) => p.name === name)) return;
    if ((await this.installs.list()).some((r) => r.name === name)) return;
    throw new ApiError("extension.not_found", `Extension ${name} is not known to this deployment`);
  }

  /** After an approval committed: other replicas are told, this one reconciles. */
  async notifyApproved(name: string): Promise<void> {
    try {
      await this.bus.publish(PLUGINS_CHANGED_TOPIC, { plugin: name });
    } catch (err) {
      this.log.warn("cannot publish plugins.changed after approval", { plugin: name, err });
    }
    try {
      await this.lifecycle.reconcile(`approved:${name}`);
    } catch (err) {
      this.log.error("loading approved plugins on this replica failed", { plugin: name, err });
    }
  }

  /** 配置声明 → 安装记录（与配置声明重名的安装记录不生效，不单列）。`only` 给出时只取这一个。 */
  private async subjects(only?: string, names?: ReadonlySet<string>): Promise<Subject[]> {
    const wanted = (name: string) =>
      (only === undefined || name === only) && (names === undefined || names.has(name));
    const declared = this.host.declaredPlugins().filter((p) => wanted(p.name));
    const taken = new Set(this.host.declaredPlugins().map((p) => p.name));
    const out: Subject[] = [...declared]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({
        name: p.name,
        source: p.source,
        version: p.version,
        set: p.permissions,
        install: null,
        provides: p.provides,
        configurable: p.configurable,
        configValid: p.configValid,
        warnings: [],
        facts: p.facts,
      }));
    if (only !== undefined && out.length > 0) return out;
    const rows = (await this.installs.list()).filter((r) => !taken.has(r.name) && wanted(r.name));
    for (const r of rows) {
      let info: {
        set: PermissionSet;
        configurable: boolean;
        warnings: PackageWarning[];
        provides: string[];
        section: PluginExtensionSection;
      };
      try {
        info = await this.packageInfo(r.sha256);
      } catch (err) {
        // One unreadable package (bytes missing / corrupt, over the current limit) does not break
        // the list: it becomes a failed item. An invalid package is an expected state (repack
        // needed), logged without a stack trace.
        const detail = `package ${r.name} ${r.version} (${r.sha256}) cannot be read: ${err instanceof Error ? err.message : String(err)}`;
        this.log.warn("plugin package unreadable for the admin view", {
          plugin: r.name,
          sha256: r.sha256,
          ...(err instanceof ExtensionPackageError ? { reason: detail } : { err }),
        });
        out.push({
          name: r.name,
          source: "install",
          version: r.version,
          set: EMPTY_SET,
          install: r,
          provides: [],
          configurable: false,
          configValid: null,
          broken: detail,
          warnings: [],
        });
        continue;
      }
      const { set, configurable, warnings, provides, section } = info;
      out.push({
        name: r.name,
        source: "install",
        version: r.version,
        set,
        install: r,
        provides,
        configurable,
        configValid: null,
        warnings,
        section,
      });
    }
    return out;
  }

  /**
   * 包的权限集合（静态清单 + 迁移 SQL，与上传时的审阅相同）、迁移审阅警告与是否有部署级配置字段；按 sha256 缓存。
   */
  private async packageInfo(sha256: string): Promise<{
    set: PermissionSet;
    configurable: boolean;
    warnings: PackageWarning[];
    provides: string[];
    section: PluginExtensionSection;
  }> {
    let cached = this.packageSets.get(sha256);
    if (!cached) {
      const pkg = await readExtensionPackage(await this.blobs.get(sha256), {
        maxBytes: this.config.get().packages.maxBytes,
        hostSdkVersion: SDK_VERSION,
      });
      cached = {
        set: permissionSetOfPackage(pkg),
        warnings: migrationWarnings(pkg.migrationSql, pkg.section.manifest.name),
        provides: extensionPointRefs(pkg.section.manifest.provides),
        section: pkg.section,
      };
      if (this.packageSets.size >= PACKAGE_SET_CACHE_MAX) this.packageSets.clear();
      this.packageSets.set(sha256, cached);
    }
    return { ...cached, configurable: cached.set.config.deployment.length > 0 };
  }

  async orgCounts(names: readonly string[]): Promise<ExtensionOrgCounts[]> {
    if (names.length > EXTENSION_ORG_COUNT_PAGE_SIZE) {
      throw new ApiError(
        "validation_failed",
        `Request at most ${EXTENSION_ORG_COUNT_PAGE_SIZE} extension names per page.`,
      );
    }
    return this.orgCountsForSubjects(await this.subjects(undefined, new Set(names)));
  }

  private async orgCountsForSubjects(subjects: Subject[]): Promise<ExtensionOrgCounts[]> {
    if (subjects.length === 0) return [];
    const names = subjects.map((subject) => subject.name);
    const needing = await this.orgsNeedingConfig(subjects);
    const counts = new Map(
      (await extensionOrgCountsQuery(this.db, names).execute()).map(
        (r) => [r.plugin, Number(r.n)] as const,
      ),
    );
    return names.map((name) => {
      const orgsNeedingConfig = needing.get(name);
      return {
        name,
        enabledOrgs: counts.get(name) ?? 0,
        ...(orgsNeedingConfig !== undefined && { orgsNeedingConfig }),
      };
    });
  }

  /**
   * For each configurable, readable extension whose platform config leaves required overridable
   * fields empty (spec A §5.4a): the number of orgs still needing their own config. Extensions
   * without overridable fields cost no read.
   */
  private async orgsNeedingConfig(subjects: Subject[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const s of subjects) {
      if (!s.configurable || s.broken !== undefined) continue;
      try {
        const missing = await this.deploymentConfig.orgMustConfigure(s.name);
        if (missing.length > 0) {
          out.set(s.name, await this.effectiveConfigs.countNeedingConfig(s.name));
        }
      } catch (err) {
        // the list never fails for one extension's config; the field is then left out
        this.log.warn("cannot tell whether orgs must configure the extension", {
          plugin: s.name,
          err,
        });
      }
    }
    return out;
  }

  private async views(subjects: Subject[]): Promise<AdminExtensionView[]> {
    if (subjects.length === 0) return [];
    const names = subjects.map((s) => s.name);
    const [displayNames, icons] = await Promise.all([
      this.displayNames.many(names),
      this.icons.many(names, { kind: "admin" }),
    ]);
    const staleSeconds = replicaStaleSeconds(this.config.get());
    const rows = await this.db
      .selectFrom("extension_replica_status")
      .selectAll()
      .where("plugin", "in", names)
      .where((eb) => freshReplica(eb, "extension_replica_status", staleSeconds))
      .orderBy("replica_id")
      .execute();
    const items = await pluginItemsOf(this.db, names);
    // The other providers named by a `conflict` row, for their display names.
    const conflicts = new Map(
      rows.flatMap((r) => {
        const c =
          r.state === "pending" && r.reason === "conflict" && parseProviderConflict(r.detail);
        return c ? [[r.plugin, c] as const] : [];
      }),
    );
    const otherNames = [
      ...new Set([...conflicts].flatMap(([n, c]) => c.providers.filter((p) => p !== n))),
    ];
    const otherDisplay = otherNames.length > 0 ? await this.displayNames.many(otherNames) : null;
    // A disabled install whose single-provider point another enabled extension provides: enabling
    // it would be refused, so the view says which one to disable first.
    const blocked = new Map<string, SingleProviderBlock>();
    for (const s of subjects) {
      if (s.install?.desiredState !== "disabled" || s.broken !== undefined) continue;
      const block = await this.singleProvider.occupant(s.name, s.set.provides);
      if (block) blocked.set(s.name, block);
    }
    const { clients, reports } = await this.clientsOf(subjects, rows);
    const logins = await readExtensionDbLoginStates(this.db, names);
    const { admitted, approvedKeys, revisionKeys } = await this.admitted(subjects);
    return subjects.map((s) =>
      this.buildSubjectView(s, {
        displayNames,
        icons,
        rows,
        items,
        conflicts,
        otherDisplay,
        blocked,
        clients,
        reports,
        logins,
        admitted,
        approvedKeys,
        revisionKeys,
      }),
    );
  }

  private buildSubjectView(
    s: Subject,
    ctx: {
      displayNames: Awaited<ReturnType<ExtensionDisplayNames["many"]>>;
      icons: Map<string, AdminExtensionView["icon"]>;
      rows: ReplicaRowWithPlugin[];
      items: Awaited<ReturnType<typeof pluginItemsOf>>;
      conflicts: Map<string, ReturnType<typeof parseProviderConflict> & object>;
      otherDisplay: Awaited<ReturnType<ExtensionDisplayNames["many"]>> | null;
      blocked: Map<string, SingleProviderBlock>;
      clients: Map<string, NonNullable<AdminExtensionView["client"]>>;
      reports: Map<string, AdminExtensionView["clientReports"]>;
      logins: Awaited<ReturnType<typeof readExtensionDbLoginStates>>;
      admitted: Map<string, boolean>;
      approvedKeys: Map<string, string[]>;
      revisionKeys: Map<string, string[]>;
    },
  ): AdminExtensionView {
    const of = ctx.items.get(s.name);
    const login = ctx.logins.get(s.name);
    const clientFields = {
      client: ctx.clients.get(s.name) ?? null,
      clientReports: ctx.reports.get(s.name) ?? [],
      dbLogin: login
        ? {
            desired: login.desired,
            state: login.state,
            errorCode: login.error_code,
            generation: login.generation,
            provisionedAt: login.provisioned_at?.toISOString() ?? null,
          }
        : null,
    };
    const scopeInfo = resolveScopeInfo(of, s.install);
    const replicas = ctx.rows.filter((r) => r.plugin === s.name);
    const approvedSet = new Set(ctx.approvedKeys.get(s.name) ?? []);
    const keys = permissionKeys(s.set);
    const added = keys.filter((k) => !approvedSet.has(k));
    const removed = [...approvedSet].filter(
      (k) => !keys.includes(k) && !k.startsWith("execution.full-access:"),
    );
    const target = s.install?.sha256 ?? null;
    const configValid =
      s.configValid ??
      !replicas.some((r) => r.state === "pending" && r.reason === "config" && r.sha256 === target);
    const install = s.install;
    const displayName = ctx.displayNames.get(s.name) ?? null;
    const icon = ctx.icons.get(s.name) ?? null;
    const desired = install && {
      version: install.version,
      sha256: install.sha256,
      state: install.desiredState,
    };
    const replicaViews = replicas.map((r) => replicaView(r, this.config.get().masterKey));
    const serving = replicaServing(replicas);
    const base = {
      name: s.name,
      displayName,
      icon,
      version: s.version,
      source: s.source,
      sha256: target,
      desired,
      replicas: replicaViews,
      serving,
      provides: s.provides,
      configValid,
      required: install?.required === true,
      ...scopeInfo,
      installSource: install?.source ?? null,
      uiDropped: this.host.uiDropped(s.name),
      ...clientFields,
    };
    if (s.broken !== undefined) {
      return {
        ...base,
        status: "failed" as const,
        permissions: [],
        added: [],
        addedItems: [],
        removed: [],
        reviewHash: reviewHash(s.set),
        sensitive: false,
        warnings: [],
        configurable: false,
        removable: install?.required !== true,
        error: s.broken,
      };
    }
    const permissions = permissionGroups(s.set, new Set(ctx.revisionKeys.get(s.name)));
    const status = deriveExtensionStatus({
      source: s.source,
      desired: install && { sha256: install.sha256, state: install.desiredState },
      pendingApproval: ctx.admitted.get(s.name) !== true,
      configValid,
      migratedSha: install?.migratedSha ?? null,
      replicas: replicas.map((r) => ({ state: r.state, reason: r.reason, sha256: r.sha256 })),
    });
    const conflict = status === "conflict" ? ctx.conflicts.get(s.name) : undefined;
    const enableBlocked = ctx.blocked.get(s.name);
    return {
      ...base,
      status,
      ...(conflict && { conflict: buildConflictView(conflict, s.name, ctx.otherDisplay) }),
      ...(enableBlocked && { enableBlocked }),
      permissions,
      ...(target !== null &&
        permissions.some(({ category }) => category === "silentTools") && {
          toolDefaults: this.host.toolDefaultPolicies(s.name, target),
        }),
      added,
      addedItems: permissionKeyItems(added),
      removed,
      reviewHash: reviewHash(s.set, s.warnings),
      sensitive: permissions.some((g) => g.sensitive),
      warnings: s.warnings,
      configurable: s.configurable,
      removable: s.source === "install" && install?.required !== true,
    };
  }

  /**
   * Whether each readable subject's revision is admitted by its own grant (the host's admission
   * rule, {@link ExtensionRevisionApprovals.decideRevision}): an install's current revision, a
   * config-declared extension's revision as the host keys it. Not admitted → `pending_approval`.
   * Also the keys each subject's permissions are compared with (`added` / `removed`): its own live
   * grant's serving keys, else the live grant of the install's approved revision; none: all added.
   */
  private async admitted(subjects: Subject[]): Promise<{
    admitted: Map<string, boolean>;
    approvedKeys: Map<string, string[]>;
    revisionKeys: Map<string, string[]>;
  }> {
    const admitted = new Map<string, boolean>();
    const approvedKeys = new Map<string, string[]>();
    const installs = subjects.filter((s) => s.install !== null && s.broken === undefined);
    const rows =
      installs.length === 0
        ? []
        : await this.db
            .selectFrom("extension_installs as i")
            .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
            .select([
              "i.name",
              "i.catalog_item_id",
              "i.approved_version",
              "i.approved_sha512",
              "p.sha512",
            ])
            .where(
              "i.name",
              "in",
              installs.map((s) => s.name),
            )
            .execute();
    const byName = new Map(rows.map((r) => [r.name, r]));
    const { decisionInputs, own, approved } = collectAdmissionInputs(subjects, byName);
    const [decisions, ownKeys, approvedOnes] = await Promise.all([
      this.revisionApprovals.decideRevisions(decisionInputs),
      servingKeysOf(this.db, own),
      servingKeysOf(this.db, approved),
    ]);
    for (const decision of decisions) admitted.set(decision.revision.plugin, decision.wouldServe);
    // the install's own revision's keys, else its approved revision's
    for (const r of approved) {
      const keys = approvedOnes.get(revisionKey(r));
      if (keys) approvedKeys.set(r.plugin, keys);
    }
    const revisionKeys = new Map<string, string[]>();
    for (const r of own) {
      const keys = ownKeys.get(revisionKey(r));
      if (keys) {
        approvedKeys.set(r.plugin, keys);
        revisionKeys.set(r.plugin, keys);
      }
    }
    return { admitted, approvedKeys, revisionKeys };
  }

  /**
   * The client build of each subject and its newest reports (at most {@link CLIENT_REPORTS_SHOWN}
   * per extension, limited in SQL), in two queries over all subjects. The build is the one a live
   * replica serves (`serving_sha256` of the fresh rows `live`, like the shell reads: the install's
   * own package when it runs, else the newest still served, e.g. the old one beside an upgrade
   * awaiting approval or failed); with none served, the install record package's build.
   */
  private async clientsOf(
    subjects: Subject[],
    live: { plugin: string; serving_sha256: string | null }[],
  ): Promise<{
    clients: Map<string, NonNullable<AdminExtensionView["client"]>>;
    reports: Map<string, AdminExtensionView["clientReports"]>;
  }> {
    const targets = subjects.flatMap((s) => {
      if (s.install === undefined || s.install === null || s.broken !== undefined) return [];
      const serving = new Set(
        live.flatMap((r) =>
          r.plugin === s.name && r.serving_sha256 !== null ? [r.serving_sha256] : [],
        ),
      );
      return [{ plugin: s.name, sha: s.install.sha256, serving }];
    });
    const clients = new Map<string, NonNullable<AdminExtensionView["client"]>>();
    const reports = new Map<string, AdminExtensionView["clientReports"]>();
    if (targets.length === 0) return { clients, reports };
    const shas = [...new Set(targets.flatMap((t) => [t.sha, ...t.serving]))];
    const builds = await this.db
      .selectFrom("extension_client_builds")
      .select(["package_sha256", "plugin", "sizes", "api_version", "created_at"])
      .where("package_sha256", "in", shas)
      .orderBy("created_at", "desc")
      .execute();
    for (const t of targets) {
      const mine = builds.filter((x) => x.plugin === t.plugin);
      const b =
        (t.serving.has(t.sha) ? mine.find((x) => x.package_sha256 === t.sha) : undefined) ??
        mine.find((x) => t.serving.has(x.package_sha256)) ??
        (t.serving.size === 0 ? mine.find((x) => x.package_sha256 === t.sha) : undefined);
      if (b === undefined) continue;
      clients.set(t.plugin, {
        build: b.package_sha256,
        files: Object.entries(b.sizes)
          .map(([path, bytes]) => ({ path, bytes }))
          .sort((x, y) => x.path.localeCompare(y.path)),
        apiVersion: b.api_version,
      });
    }
    const built = [...clients].map(([plugin, c]) => ({ plugin, build: c.build }));
    if (built.length === 0) return { clients, reports };
    // org-filter: super admin's extension view (ExtensionAdmin): client reports of every org
    const ranked = this.db
      .selectFrom("extension_client_reports")
      .selectAll()
      .select(sql<number>`row_number() over (partition by plugin order by last_at desc)`.as("rank"))
      .where((eb) =>
        eb.or(built.map((c) => eb.and([eb("plugin", "=", c.plugin), eb("build", "=", c.build)]))),
      );
    const rows = await this.db
      .selectFrom(ranked.as("r"))
      .selectAll()
      .where("r.rank", "<=", CLIENT_REPORTS_SHOWN)
      .orderBy("r.last_at", "desc")
      .execute();
    for (const r of rows) {
      const list = reports.get(r.plugin) ?? [];
      list.push({
        orgId: r.org_id,
        contribution: r.contribution,
        // written only from a validated report (`ReportBody.kind`)
        kind: r.kind as NonNullable<AdminExtensionView["clientReports"]>[number]["kind"],
        count: r.count,
        firstAt: r.first_at.toISOString(),
        lastAt: r.last_at.toISOString(),
        lastMessage: r.last_message,
      });
      reports.set(r.plugin, list);
    }
    return { clients, reports };
  }
}

type ReplicaRow = {
  replica_id: string;
  version: string;
  state: string;
  reason: string | null;
  detail: string | null;
  serving_version: string | null;
  heartbeat_at: Date;
};

type InstallApprovalRow = {
  name: string;
  catalog_item_id: string | null;
  approved_version: string | null;
  approved_sha512: string | null;
  sha512: string | null;
};

function collectAdmissionInputs(subjects: Subject[], byName: Map<string, InstallApprovalRow>) {
  const decisionInputs: Parameters<ExtensionRevisionApprovals["decideRevisions"]>[0][number][] = [];
  const own: { plugin: string; version: string; sha512: string }[] = [];
  const approved: { plugin: string; version: string; sha512: string }[] = [];
  for (const s of subjects) {
    if (s.broken !== undefined) continue;
    if (s.install === null) {
      if (!s.facts) continue;
      decisionInputs.push({ facts: s.facts });
      const { revision } = s.facts;
      if (revision.sha512 !== null) own.push({ ...revision, sha512: revision.sha512 });
      continue;
    }
    const row = byName.get(s.name);
    if (!row || !s.section) continue;
    decisionInputs.push({
      facts: {
        revision: { plugin: s.name, version: s.install.version, sha512: row.sha512 },
        set: s.set,
        section: s.section,
        required: s.install.required,
      },
      catalogItemId: row.catalog_item_id,
    });
    if (row.sha512 !== null)
      own.push({ plugin: s.name, version: s.install.version, sha512: row.sha512 });
    if (row.approved_version !== null && row.approved_sha512 !== null) {
      approved.push({ plugin: s.name, version: row.approved_version, sha512: row.approved_sha512 });
    }
  }
  return { decisionInputs, own, approved };
}

type ReplicaRowWithPlugin = ReplicaRow & {
  plugin: string;
  sha256: string | null;
  serving_sha512: string | null;
};

function resolveScopeInfo(
  of: ReturnType<Awaited<ReturnType<typeof pluginItemsOf>>["get"]>,
  install: Subject["install"],
) {
  const builtin = of?.some((i) => i.builtin) === true || install?.required === true;
  let scope: "all" | NonNullable<typeof of>[number]["scope"] | null = null;
  if (of?.[0]) {
    scope = builtin || of.some((i) => i.scope === "all") ? ("all" as const) : of[0].scope;
  }
  return {
    scope,
    builtin,
    ...sourceFields(of ?? []),
  };
}

function buildConflictView(
  conflict: NonNullable<ReturnType<typeof parseProviderConflict>>,
  pluginName: string,
  otherDisplay: Awaited<ReturnType<ExtensionDisplayNames["many"]>> | null,
) {
  return {
    extensionPoint: conflict.extensionPoint,
    providers: conflict.providers
      .filter((p) => p !== pluginName)
      .map((p) => ({ name: p, displayName: otherDisplay?.get(p) ?? null })),
    ...(conflict.unprovided && { unprovided: true as const }),
  };
}

const replicaView = (r: ReplicaRow, masterKey: string): AdminExtensionView["replicas"][number] => ({
  replicaId: replicaReportId(r.replica_id, masterKey),
  version: r.version,
  state: r.state,
  reason: r.reason,
  detail: r.reason === ISOLATION_UNAVAILABLE ? null : r.detail,
  servingVersion: r.serving_version,
  heartbeatAt: r.heartbeat_at.toISOString(),
});
