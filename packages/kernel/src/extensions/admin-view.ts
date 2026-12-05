import {
  extensionPointRefs,
  type PluginExtensionSection,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { EXTENSION_ORG_COUNT_PAGE_SIZE } from "../admin/extensions.schemas.js";
import { oweDeployedExtensionSync } from "../catalog/effect-work.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  ExtensionApprovals,
  type PermissionSnapshot,
  snapshotCovers,
  writeSnapshot,
} from "./approvals.js";
import { servingKeysOf } from "./approved-permissions.js";
import { ExtensionBlobs } from "./blobs.js";
import { readExtensionDbLoginStates } from "./db-login-state.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { ExtensionDeploymentConfigService } from "./deployment-config.js";
import { ExtensionDisplayNames } from "./display-name.js";
import { EffectiveConfigs } from "./effective-config.js";
import { extensionOrgCountsQuery } from "./enabled.js";
import { ExtensionHost } from "./host.js";
import { type ExtensionInstallRow, ExtensionInstalls } from "./installs.js";
import { ExtensionLifecycle, PLUGINS_CHANGED_TOPIC, STALE_RECONCILE_PERIODS } from "./lifecycle.js";
import { PluginApproveLock } from "./locks.js";
import { ExtensionPackageError, permissionSetOfPackage, readExtensionPackage } from "./package.js";
import {
  buildPermissionSet,
  diffPermissions,
  type PermissionSet,
  permissionKeys,
} from "./permission-set.js";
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
import type { ExtensionSource } from "./sources.js";

export { PLUGINS_CHANGED_TOPIC };

/** 内容寻址的包 → 权限集合（包不可变，缓存安全；只作缓存，不是跨副本状态）。 */
const PACKAGE_SET_CACHE_MAX = 256;

/** Legacy snapshot input used while revision grant enforcement is in shadow mode. */
export interface ApproveBody {
  /** 安装记录的包；配置声明的插件为 null。 */
  sha256: string | null;
  reviewHash: string;
}

/** The kernel bus as the admin operations use it (publish only). */
export interface PublishBus {
  publish(topic: string, payload: unknown): Promise<void>;
}

/** The most client reports an extension view lists (the newest). */
const CLIENT_REPORTS_SHOWN = 50;

/** An install's legacy approval subject (opaque outside this file). */
export type LegacyApprovalSubject = { readonly name: string; readonly version: string };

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
 * 状态由 PG（安装记录、快照、各副本状态行）与本副本宿主（配置声明插件的清单）推出。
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
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(PluginApproveLock) private readonly approveLock: PluginApproveLock,
    @Inject(ExtensionBlobs) private readonly blobs: ExtensionBlobs,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(ExtensionApprovals) private readonly approvals: ExtensionApprovals,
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
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add" | "addMany">,
    /** An approval wants the extension's login active; the view reads its state (split mode). */
    @Inject(ExtensionDbLogins) private readonly dbLogins: ExtensionDbLogins,
    /** Whether each extension's revision is admitted by its own grant (`pending_approval`). */
    @Inject(ExtensionRevisionApprovals)
    private readonly revisionApprovals: Pick<ExtensionRevisionApprovals, "decideRevision">,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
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

  /**
   * The review digest of a stored package (the `reviewHash` its extension would show once
   * installed); null when the package cannot be read.
   */
  async packageReviewHash(sha256: string): Promise<string | null> {
    try {
      const { set, warnings } = await this.packageInfo(sha256);
      return reviewHash(set, warnings);
    } catch {
      return null;
    }
  }

  /**
   * Web approval: re-checks the super admin under the lock, compares the reviewed package
   * (`sha256`) and permission digest (`reviewHash`), writes the snapshot (source web) and the
   * `extension.permissions_approved` audit; after the commit publishes `kernel.plugins.changed` (a
   * failure only warns) and waits for one reconcile on this replica (other replicas converge through
   * the bus, the periodic job catches lost messages). Returns the view after approval.
   * - Unknown -> `extension.not_found`;
   * - the install record's `sha256` differs from the current one, or `reviewHash` differs from the one
   *   recomputed now -> `extension.approval_stale`; a config-declared extension's `sha256` must be
   *   null (otherwise `validation_failed`);
   * - the snapshot already covers the current permission set (nothing to approve, F-N) ->
   *   `extension.not_pending` (a snapshot the bootstrap step wrote included: the pin is consent).
   */
  async approve(
    actor: string,
    name: string,
    body: ApproveBody,
    opts: { actorTokenId?: string } = {},
  ): Promise<AdminExtensionView> {
    const s = (await this.subjects(name))[0];
    if (!s)
      throw new ApiError(
        "extension.not_found",
        `Extension ${name} is not known to this deployment`,
      );
    assertReadable(s);
    if (s.install === null && body.sha256 !== null) {
      throw new ApiError(
        "validation_failed",
        `Extension ${name} is declared in the startup config; approve it with sha256 null`,
      );
    }
    const stale = () =>
      new ApiError(
        "extension.approval_stale",
        `The permissions of extension ${name} changed since they were reviewed; review them again`,
      );
    if (s.install !== null && body.sha256 !== s.install.sha256) throw stale();
    if (body.reviewHash !== reviewHash(s.set, s.warnings)) throw stale();

    await this.writeApproval(actor, name, s, opts.actorTokenId, stale);

    try {
      await this.bus.publish(PLUGINS_CHANGED_TOPIC, { plugin: name });
    } catch (err) {
      // 快照已写入；其他副本由周期 reconcile（T14）兜底
      this.log.warn("cannot publish plugins.changed after approval", { plugin: name, err });
    }
    try {
      await this.lifecycle.reconcile(`approved:${name}`);
    } catch (err) {
      this.log.error("loading approved plugins on this replica failed", { plugin: name, err });
    }
    return this.get(name);
  }

  /**
   * The legacy approval of an install, for the permission approve route (plan task 1.4a): read
   * outside any transaction (the package), then {@link writeLegacyApproval} inside the caller's,
   * then {@link notifyApproved} after its commit. Undefined for an unknown or unreadable install.
   */
  async legacySubject(name: string): Promise<LegacyApprovalSubject | undefined> {
    const s = (await this.subjects(name))[0];
    return s && s.broken === undefined && s.install !== null ? s : undefined;
  }

  /**
   * Writes the legacy snapshot in the caller's transaction (the permission approve route, which
   * records the revision grant in the same one), under the same locks and checks as
   * {@link approve}. Returns false when the snapshot already covers the permissions.
   */
  @Transactional({ propagation: "mandatory" })
  async writeLegacyApproval(
    actor: string,
    name: string,
    subject: LegacyApprovalSubject,
    actorTokenId: string | undefined,
    stale: () => ApiError,
  ): Promise<boolean> {
    try {
      await this.writeApproval(actor, name, subject as Subject, actorTokenId, stale);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === "extension.not_pending") return false;
      throw err;
    }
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

  @Transactional()
  private async writeApproval(
    actor: string,
    name: string,
    s: Subject,
    actorTokenId: string | undefined,
    stale: () => ApiError,
  ): Promise<void> {
    const db = this.db;
    await this.adminLock.lockAndAuthorize(actor);
    await this.approveLock.lock(name);
    // The install may have moved to another package since the review (an upgrade): re-checked
    // under its row lock
    let enabled = s.install === null;
    if (s.install !== null) {
      const row = await db
        .selectFrom("extension_installs")
        .select(["sha256", "desired_state"])
        .where("name", "=", name)
        .forUpdate()
        .executeTakeFirst();
      if (row?.sha256 !== s.install.sha256) throw stale();
      enabled = row.desired_state === "enabled";
    }
    const snapRow = await db
      .selectFrom("extension_permission_snapshots")
      .select(["version", "permissions"])
      .where("plugin", "=", name)
      .forUpdate()
      .executeTakeFirst();
    const snap = snapRow && {
      version: snapRow.version,
      permissions: snapRow.permissions as PermissionSet,
    };
    if (snapshotCovers(snap, s.set)) {
      throw new ApiError(
        "extension.not_pending",
        `Extension ${name} ${s.version} has no new permissions awaiting approval`,
      );
    }
    const { added, removed } = diffPermissions(snap?.permissions, s.set);
    await writeSnapshot(db, name, s.version, s.set, {
      source: "web",
      approvedBy: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      audit: { added, removed, sha256: s.install?.sha256 ?? null },
    });
    // the approval wants its database login active (split mode)
    await this.dbLogins.desireOnGrant(name, { declared: s.install === undefined });
    // Approving an enabled (or config-declared) extension lets replicas load it: a deploy, which
    // owes its plugin's scope sync
    if (enabled) await oweDeployedExtensionSync(this.outbox, db, name);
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
    const snapshots = await this.approvals.all();
    const [displayNames, icons] = await Promise.all([
      this.displayNames.many(names),
      this.icons.many(names, { kind: "admin" }),
    ]);
    const staleSeconds =
      STALE_RECONCILE_PERIODS * this.config.get().extensionHost.reconcileIntervalSeconds;
    const rows = await this.db
      .selectFrom("extension_replica_status")
      .selectAll()
      .where("plugin", "in", names)
      .where("heartbeat_at", ">", sql<Date>`now() - make_interval(secs => ${staleSeconds})`)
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
    const logins = this.dbLogins.split ? await readExtensionDbLoginStates(this.db, names) : null;
    const { admitted, approvedKeys } = await this.admitted(subjects);
    return subjects.map((s) => {
      const of = items.get(s.name);
      const login = logins?.get(s.name);
      const clientFields = {
        client: clients.get(s.name) ?? null,
        clientReports: reports.get(s.name) ?? [],
        ...(logins && {
          dbLogin: login
            ? {
                desired: login.desired,
                state: login.state,
                errorCode: login.error_code,
                generation: login.generation,
                provisionedAt: login.provisioned_at?.toISOString() ?? null,
              }
            : null,
        }),
      };
      const builtin = of?.some((i) => i.builtin) === true || s.install?.required === true;
      const scopeInfo = {
        scope: of?.[0]
          ? builtin || of.some((i) => i.scope === "all")
            ? ("all" as const)
            : of[0].scope
          : null,
        builtin,
        ...sourceFields(of ?? []),
      };
      const replicas = rows.filter((r) => r.plugin === s.name);
      const snap = snapshots.get(s.name);
      // against what the grants approved (the revision's own, else the install's approved one)
      const approvedSet = new Set(approvedKeys.get(s.name) ?? []);
      const keys = permissionKeys(s.set);
      const added = keys.filter((k) => !approvedSet.has(k));
      const removed = [...approvedSet].filter(
        (k) => !keys.includes(k) && !k.startsWith("execution.full-access:"),
      );
      const target = s.install?.sha256 ?? null;
      const configValid =
        s.configValid ??
        !replicas.some(
          (r) => r.state === "pending" && r.reason === "config" && r.sha256 === target,
        );
      const install = s.install;
      const displayName = displayNames.get(s.name) ?? null;
      const icon = icons.get(s.name) ?? null;
      if (s.broken !== undefined) {
        return {
          name: s.name,
          displayName,
          icon,
          version: s.version,
          source: s.source,
          sha256: target,
          status: "failed" as const,
          desired: install && {
            version: install.version,
            sha256: install.sha256,
            state: install.desiredState,
          },
          replicas: replicas.map(replicaView),
          permissions: [],
          added: [],
          addedItems: [],
          removed: [],
          reviewHash: reviewHash(s.set),
          sensitive: false,
          warnings: [],
          snapshot: snapshotView(snap),
          provides: s.provides,
          configurable: false,
          configValid,
          removable: install?.required !== true,
          required: install?.required === true,
          ...scopeInfo,
          installSource: install?.source ?? null,
          uiDropped: this.host.uiDropped(s.name),
          ...clientFields,
          error: s.broken,
        };
      }
      const permissions = permissionGroups(s.set);
      const status = deriveExtensionStatus({
        source: s.source,
        desired: install && { sha256: install.sha256, state: install.desiredState },
        pendingApproval: admitted.get(s.name) !== true,
        configValid,
        migratedSha: install?.migratedSha ?? null,
        replicas: replicas.map((r) => ({ state: r.state, reason: r.reason, sha256: r.sha256 })),
      });
      const conflict = status === "conflict" ? conflicts.get(s.name) : undefined;
      const enableBlocked = blocked.get(s.name);
      return {
        name: s.name,
        displayName,
        icon,
        version: s.version,
        source: s.source,
        sha256: target,
        status,
        ...(conflict && {
          conflict: {
            extensionPoint: conflict.extensionPoint,
            providers: conflict.providers
              .filter((p) => p !== s.name)
              .map((p) => ({ name: p, displayName: otherDisplay?.get(p) ?? null })),
            ...(conflict.unprovided && { unprovided: true as const }),
          },
        }),
        ...(enableBlocked && { enableBlocked }),
        desired: install && {
          version: install.version,
          sha256: install.sha256,
          state: install.desiredState,
        },
        replicas: replicas.map(replicaView),
        permissions,
        added,
        addedItems: permissionKeyItems(added),
        removed,
        reviewHash: reviewHash(s.set, s.warnings),
        sensitive: permissions.some((g) => g.sensitive),
        warnings: s.warnings,
        snapshot: snapshotView(snap),
        provides: s.provides,
        configurable: s.configurable,
        configValid,
        removable: s.source === "install" && install?.required !== true,
        required: install?.required === true,
        ...scopeInfo,
        installSource: install?.source ?? null,
        uiDropped: this.host.uiDropped(s.name),
        ...clientFields,
      };
    });
  }

  /**
   * Whether each readable subject's revision is admitted by its own grant (the host's admission
   * rule, {@link ExtensionRevisionApprovals.decideRevision}): an install's current revision, a
   * config-declared extension's revision as the host keys it. Not admitted → `pending_approval`.
   * Also the keys each subject's permissions are compared with (`added` / `removed`): its own live
   * grant's serving keys, else the live grant of the install's approved revision; none: all added.
   */
  private async admitted(
    subjects: Subject[],
  ): Promise<{ admitted: Map<string, boolean>; approvedKeys: Map<string, string[]> }> {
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
    const own: { plugin: string; version: string; sha512: string }[] = [];
    const approved: { plugin: string; version: string; sha512: string }[] = [];
    for (const s of subjects) {
      if (s.broken !== undefined) continue;
      if (s.install === null) {
        if (!s.facts) continue;
        admitted.set(s.name, (await this.revisionApprovals.decideRevision(s.facts)).wouldServe);
        const { revision } = s.facts;
        if (revision.sha512 !== null) own.push({ ...revision, sha512: revision.sha512 });
        continue;
      }
      const row = byName.get(s.name);
      if (!row || !s.section) continue;
      const decision = await this.revisionApprovals.decideRevision(
        {
          revision: { plugin: s.name, version: s.install.version, sha512: row.sha512 },
          set: s.set,
          section: s.section,
          required: s.install.required,
        },
        { catalogItemId: row.catalog_item_id },
      );
      admitted.set(s.name, decision.wouldServe);
      if (row.sha512 !== null) {
        own.push({ plugin: s.name, version: s.install.version, sha512: row.sha512 });
      }
      if (row.approved_version !== null && row.approved_sha512 !== null) {
        approved.push({
          plugin: s.name,
          version: row.approved_version,
          sha512: row.approved_sha512,
        });
      }
    }
    const [ownKeys, approvedOnes] = await Promise.all([
      servingKeysOf(this.db, own),
      servingKeysOf(this.db, approved),
    ]);
    for (const [plugin, keys] of approvedOnes) approvedKeys.set(plugin, keys);
    for (const [plugin, keys] of ownKeys) approvedKeys.set(plugin, keys);
    return { admitted, approvedKeys };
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

const replicaView = (r: ReplicaRow): AdminExtensionView["replicas"][number] => ({
  replicaId: r.replica_id,
  version: r.version,
  state: r.state,
  reason: r.reason,
  detail: r.detail,
  servingVersion: r.serving_version,
  heartbeatAt: r.heartbeat_at.toISOString(),
});

const snapshotView = (snap: PermissionSnapshot | undefined): AdminExtensionView["snapshot"] =>
  snap
    ? {
        version: snap.version,
        approvedAt: snap.approvedAt.toISOString(),
        approvedBy: snap.approvedBy,
        source: snap.source,
      }
    : null;
