import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req } from "@nestjs/common";
import { z } from "zod";
import {
  ChannelConnectionSummaries,
  type ChannelConnectionSummary,
} from "../channels/connection-summary.js";
import { ApiError } from "../errors.js";
import { ExtensionAdminOps } from "../extensions/admin-ops.js";
import { ExtensionAdmin } from "../extensions/admin-view.js";
import type { BootstrapRefusal } from "../extensions/bootstrap-refusals.js";
import {
  type DataKeptExtension,
  type DeleteDataPreflight,
  ExtensionDataPurge,
} from "../extensions/data-purge.js";
import { ExtensionDbLogins } from "../extensions/db-logins.js";
import {
  type DeploymentConfigView,
  ExtensionDeploymentConfigService,
} from "../extensions/deployment-config.js";
import { ExtensionInstalls, type PackageReview } from "../extensions/installs.js";
import { type OrgOverrideSummary, OrgOverrides } from "../extensions/org-overrides.js";
import type { AdminExtensionView, ExtensionOrgCounts } from "../extensions/permission-view.js";
import { PluginGuides, type RenderedSetupGuide } from "../extensions/plugin-guides.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SessionOnly,
  SuperAdmin,
} from "../identity/principal.js";
import { SessionStepUp } from "../identity/session-step-up.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { Throttled } from "../infra/throttler/throttler.guard.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import {
  AdminDirectoryOrgsParams,
  AdminDirectoryOrgsQuery,
} from "../orgs/directory-sync.schemas.js";
import { type DirectorySyncOrgRow, DirectorySyncStates } from "../orgs/directory-sync-state.js";
import { E2bTemplateBuilds } from "../sandbox/e2b-template/builds.js";
import { E2bTemplateStatus } from "../sandbox/e2b-template/status.js";
import type { SetupCheckState } from "../setup/setup-check-registry.js";
import {
  DeploymentCheckPathParams,
  DeploymentCheckRunBody,
  DeploymentGuidePathParams,
  DeploymentGuidesPathParams,
  DeploymentGuidesQuery,
} from "../setup/setup-checks.schemas.js";
import { SetupChecksService } from "../setup/setup-checks.service.js";
import {
  AdminExtensionChannelSummaryParams,
  AdminExtensionConfigBody,
  AdminExtensionDeleteDataBody,
  AdminExtensionNamePathParams,
  AdminExtensionOrgCountsQuery,
  E2bTemplateApplyParams,
  E2bTemplateInput,
} from "./extensions.schemas.js";

class E2bTemplateInputDto extends createZodDto(E2bTemplateInput, "E2bTemplateInput") {}
class E2bTemplateApplyParamsDto extends createZodDto(
  E2bTemplateApplyParams,
  "E2bTemplateApplyParams",
) {}

const InstallSchema = z.object({
  /** 包存储里的包（上传 / npm 导入返回的 sha256）。 */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const NpmSchema = z.object({
  package: z.string().min(1).max(214),
  version: z.string().min(1).max(256).optional(),
});

class ExtensionInstallBody extends createZodDto(InstallSchema, "ExtensionInstallBody") {}
class ExtensionConfigBody extends createZodDto(AdminExtensionConfigBody, "ExtensionConfigBody") {}
class ExtensionOrgCountsQuery extends createZodDto(
  AdminExtensionOrgCountsQuery,
  "ExtensionOrgCountsQuery",
) {}
class ExtensionNpmImportBody extends createZodDto(NpmSchema, "ExtensionNpmImportBody") {}
class ExtensionDeleteDataBody extends createZodDto(
  AdminExtensionDeleteDataBody,
  "ExtensionDeleteDataBody",
) {}
class AdminExtensionPathParamsDto extends createZodDto(
  AdminExtensionNamePathParams,
  "AdminExtensionPathParams",
) {}
/** The `:name` route parameter of the org-overrides list (decision R20). */
const NameParams = z.object({ name: z.string().min(1).max(64) });
class AdminExtensionNameParamsDto extends createZodDto(NameParams, "AdminExtensionNameParams") {}
class AdminExtensionChannelSummaryParamsDto extends createZodDto(
  AdminExtensionChannelSummaryParams,
  "AdminExtensionChannelSummaryParams",
) {}
class AdminDirectoryOrgsParamsDto extends createZodDto(
  AdminDirectoryOrgsParams,
  "AdminDirectoryOrgsParams",
) {}
class AdminDirectoryOrgsQueryDto extends createZodDto(
  AdminDirectoryOrgsQuery,
  "AdminDirectoryOrgsQuery",
) {}
class DeploymentGuidesParamsDto extends createZodDto(
  DeploymentGuidesPathParams,
  "DeploymentGuidesPathParams",
) {}
class DeploymentGuidesQueryDto extends createZodDto(
  DeploymentGuidesQuery,
  "DeploymentGuidesQuery",
) {}
class DeploymentGuideParamsDto extends createZodDto(
  DeploymentGuidePathParams,
  "DeploymentGuidePathParams",
) {}
class DeploymentCheckParamsDto extends createZodDto(
  DeploymentCheckPathParams,
  "DeploymentCheckPathParams",
) {}
class DeploymentCheckRunBodyDto extends createZodDto(
  DeploymentCheckRunBody,
  "DeploymentCheckRunBody",
) {}

/**
 * Deployment-level extension management (`/api/v1/admin/extensions/*`, super admins): package
 * import (upload / npm, returns the review), the extension list and detail, web permission approval
 * (D8), install / enable / disable / uninstall (only writes the desired state and publishes
 * `kernel.plugins.changed`; every replica reconciles, no restart; replicas may still be converging
 * when the call returns).
 */
@Controller("api/v1/admin/extensions")
@SuperAdmin()
export class AdminExtensionsController {
  constructor(
    @Inject(SessionStepUp) private readonly stepUp: SessionStepUp,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    @Inject(ExtensionAdminOps) private readonly ops: ExtensionAdminOps,
    @Inject(E2bTemplateBuilds) private readonly templateBuilds: E2bTemplateBuilds,
    @Inject(E2bTemplateStatus) private readonly templateStatus: E2bTemplateStatus,
    @Inject(ExtensionDeploymentConfigService)
    private readonly deploymentConfigs: ExtensionDeploymentConfigService,
    // 字段名不能与路由方法同名（如 `config`）：实例字段会遮住原型上的处理函数
    @Inject(KernelConfigService) private readonly kernelConfig: KernelConfigService,
    @Inject(OrgOverrides) private readonly orgOverrides: OrgOverrides,
    @Inject(PluginGuides) private readonly pluginGuides: PluginGuides,
    @Inject(SetupChecksService) private readonly setupChecks: SetupChecksService,
    @Inject(ExtensionDbLogins) private readonly dbLogins: ExtensionDbLogins,
    @Inject(ExtensionDataPurge) private readonly dataPurge: ExtensionDataPurge,
    @Inject(DirectorySyncStates) private readonly directoryStates: DirectorySyncStates,
    @Inject(ChannelConnectionSummaries)
    private readonly channelSummaries: ChannelConnectionSummaries,
  ) {}

  @Get("device-e2b/template")
  e2bTemplate(@ZQuery(E2bTemplateInputDto) _query: z.infer<typeof E2bTemplateInput>) {
    return this.templateStatus.get();
  }

  @Post("device-e2b/template/builds")
  @HttpCode(202)
  async buildE2bTemplate(
    @CurrentPrincipal() principal: Principal,
    @ZBody(E2bTemplateInputDto) _body: z.infer<typeof E2bTemplateInput>,
  ) {
    const actor = requireUser(principal);
    await this.templateBuilds.request(actor.account.id, patTokenId(actor));
    return this.templateStatus.get();
  }

  @Post("device-e2b/template/builds/:id/apply")
  @HttpCode(200)
  async applyE2bTemplate(
    @CurrentPrincipal() principal: Principal,
    @ZParam(E2bTemplateApplyParamsDto) { id }: z.infer<typeof E2bTemplateApplyParams>,
    @ZBody(E2bTemplateInputDto) _body: z.infer<typeof E2bTemplateInput>,
  ) {
    const actor = requireUser(principal);
    await this.templateBuilds.apply(id, actor.account.id, patTokenId(actor));
    return this.templateStatus.get();
  }

  /**
   * Every extension on the deployment (built in, config-declared, install records) with its state,
   * permissions and snapshot; `drainSeconds` is how long in-flight tool calls may drain on a
   * disable or upgrade (`extensionHost.drainSeconds`, for the UI's hint). `dataKept`:
   * uninstalled extensions whose data the deployment still keeps, with their login state (a data
   * purge in progress included).
   */
  @Get()
  async list(): Promise<{
    extensions: AdminExtensionView[];
    bootstrapRefusals: BootstrapRefusal[];
    drainSeconds: number;
    dataKept: DataKeptExtension[];
  }> {
    return {
      extensions: await this.admin.list(),
      bootstrapRefusals: await this.admin.bootstrapRefusals(),
      drainSeconds: this.kernelConfig.get().extensionHost.drainSeconds,
      dataKept: await this.dataPurge.dataKept(),
    };
  }

  @Get("counts/orgs")
  async counts(
    @ZQuery(ExtensionOrgCountsQuery) query: z.infer<typeof AdminExtensionOrgCountsQuery>,
  ): Promise<{ counts: ExtensionOrgCounts[] }> {
    return { counts: await this.admin.orgCounts(query.names.split(",")) };
  }

  /** A single extension; unknown -> 404 `extension.not_found`. */
  @Get(":name")
  get(@Param("name") name: string): Promise<AdminExtensionView> {
    return this.admin.get(name);
  }

  /**
   * Deployment config (D8 / C10): each field's source (read-only from file / Nacos / env), the
   * effective value (secrets only say whether they are set), the JSON Schema and the validation
   * result. Unknown -> 404 `extension.not_found`.
   */
  @Get(":name/config")
  config(@Param("name") name: string): Promise<DeploymentConfigView> {
    return this.deploymentConfigs.view(name);
  }

  /**
   * The orgs keeping their own copy of the extension's overridable config (spec A §5.7): when it
   * was made, which non-secret fields differ from the platform, whether each secret is set; never
   * a secret value. The super admin cannot edit or drop a copy.
   */
  @Get(":name/org-overrides")
  async orgCopies(
    @ZParam(AdminExtensionNameParamsDto) { name }: z.infer<typeof NameParams>,
  ): Promise<{ overrides: OrgOverrideSummary[] }> {
    return { overrides: await this.orgOverrides.listForPlugin(name) };
  }

  /**
   * The extension's channel connections across orgs (multi-capability extension pages spec §3):
   * how many, in how many orgs, and the failing ones (org, name, last error; at most 20). Never a
   * connection's config. Connections are created per org on its channels page. Unknown -> 404
   * `extension.not_found`.
   */
  @Get(":name/channel-connections/summary")
  async channelSummary(
    @ZParam(AdminExtensionChannelSummaryParamsDto)
    { name }: z.infer<typeof AdminExtensionChannelSummaryParams>,
  ): Promise<ChannelConnectionSummary> {
    await this.admin.assertKnown(name);
    return this.channelSummaries.forPlugin(name);
  }

  /**
   * The orgs where the extension is enabled, with their directory sync state (multi-capability
   * extension pages spec §3), by org name: whether each follows the platform's config or keeps its
   * own copy, its directory members, the last run's outcome and reason. `attention=1` keeps the
   * orgs whose last run failed, was partial or was removal-blocked. Paged by `cursor` (the
   * previous page's `next`). Read only: the super admin cannot start an org's sync (decision 2).
   * Unknown -> 404 `extension.not_found`.
   */
  @Get(":name/directory/orgs")
  async directoryOrgs(
    @ZParam(AdminDirectoryOrgsParamsDto) { name }: z.infer<typeof AdminDirectoryOrgsParams>,
    @ZQuery(AdminDirectoryOrgsQueryDto) q: z.infer<typeof AdminDirectoryOrgsQuery>,
  ): Promise<{ items: DirectorySyncOrgRow[]; next: string | null }> {
    await this.admin.assertKnown(name);
    return this.directoryStates.listForPlugin(name, {
      cursor: q.cursor,
      attention: q.attention === "1",
    });
  }

  /**
   * The extension's `extension-deployment` setup guides (setup place of the push notifications
   * plan, task C8), rendered for the platform in `locale`: the guides of that place in the latest
   * version of its catalog item, admin audience, no org and no target. Empty without a catalog item
   * or such a guide. Guide text never carries a config value.
   */
  @Get(":name/guides")
  async guides(
    @ZParam(DeploymentGuidesParamsDto) { name }: z.infer<typeof DeploymentGuidesPathParams>,
    @ZQuery(DeploymentGuidesQueryDto) q: z.infer<typeof DeploymentGuidesQuery>,
  ): Promise<{ guides: RenderedSetupGuide[] }> {
    return { guides: await this.pluginGuides.deploymentGuides(name, q) };
  }

  /**
   * The cached state of each check of a deployment guide (shared by every super admin); never
   * runs anything. Only the fixed fields of {@link SetupCheckState} leave the kernel.
   */
  @Get(":name/guides/:guideId/checks")
  async guideChecks(
    @CurrentPrincipal() principal: Principal,
    @ZParam(DeploymentGuideParamsDto) params: z.infer<typeof DeploymentGuidePathParams>,
  ): Promise<{ results: Record<string, SetupCheckState> }> {
    const p = requireUser(principal);
    return {
      results: await this.setupChecks.deploymentStates(p.account.id, params.name, params.guideId),
    };
  }

  /**
   * Runs one check of a deployment guide against the extension's platform deployment config
   * unless a fresh result is cached (`force`: rerun, once per 10 s per check). The result is
   * redacted by the config's secret values. 30 runs a minute per account (429 `rate_limited`),
   * shared with the org check routes and the `Platform` tool.
   */
  @Post(":name/guides/:guideId/checks/:checkId/run")
  @HttpCode(200)
  @Throttled("setup-check")
  async runGuideCheck(
    @CurrentPrincipal() principal: Principal,
    @ZParam(DeploymentCheckParamsDto) params: z.infer<typeof DeploymentCheckPathParams>,
    @ZBody(DeploymentCheckRunBodyDto) body: z.infer<typeof DeploymentCheckRunBody>,
  ): Promise<{ result: SetupCheckState }> {
    const p = requireUser(principal);
    return {
      result: await this.setupChecks.deploymentRun(
        p.account.id,
        params.name,
        params.guideId,
        params.checkId,
        body,
      ),
    };
  }

  /**
   * Saves the deployment config (`values` keyed by field dot path; `null` clears, omitted keeps).
   * A field present in the startup config -> 409 `extension.config_readonly`; unknown or invalid
   * -> 400 `extension.config_invalid` (values not echoed). A problem in a read-only field itself
   * (a value from the startup config) does not block the PUT: it saves anyway, the extension stays
   * pending configuration and the startup config has to change. Every replica re-reads after saving:
   * hot fields are replaced in place, other fields reload the extension, and a pending extension
   * loads (no restart). `secretEntries` set, rename or remove single keys of a secret record a
   * config UI hint draws per item (a path no hint names -> 400 `validation_failed`).
   */
  @Put(":name/config")
  putConfig(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(ExtensionConfigBody) body: z.infer<typeof AdminExtensionConfigBody>,
  ): Promise<DeploymentConfigView> {
    const actor = requireUser(principal);
    return this.deploymentConfigs.put(
      name,
      body.values,
      actor.account.id,
      patTokenId(actor),
      body.secretEntries,
    );
  }

  /**
   * Clears the deployment config saved here: the stored fields and every stored secret value of
   * the extension; audits `extension.config_cleared`. Fields from the startup config (file / Nacos
   * / env) cannot be removed here: they stay in effect and the returned view still shows them
   * (`readonly`, with their `source`). Every replica re-reads, the same way as after a PUT: the
   * extension loads from what remains, or becomes pending configuration when that is missing or
   * invalid (no restart). Nothing stored -> no change (no audit). Unknown -> 404
   * `extension.not_found`.
   */
  @Delete(":name/config")
  clearConfig(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
  ): Promise<DeploymentConfigView> {
    const actor = requireUser(principal);
    return this.deploymentConfigs.clear(name, actor.account.id, patTokenId(actor));
  }

  /**
   * New install or version change (upgrade / downgrade): the install record points at `sha256` in the
   * package store; the desired state is unchanged (a new install is disabled).
   * Config-declared -> 409 `extension.config_declared`; package
   * missing -> 404 `extension.package_not_found`; extension name in the package differs -> 409
   * `extension.name_mismatch`; an extension of the same name comes from another npm package -> 409
   * `extension.name_conflict`; downgrade to a version with unrun migrations -> 409
   * `extension.downgrade_unsupported`.
   */
  @Post(":name/install")
  @SessionOnly()
  @HttpCode(200)
  install(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
    @ZBody(ExtensionInstallBody) body: z.infer<typeof InstallSchema>,
  ): Promise<AdminExtensionView> {
    const actor = requireUser(principal);
    return this.ops.install(name, body.sha256, actor.account.id, patTokenId(actor));
  }

  /** Enable on the deployment; not installed -> 404 `extension.not_found`; config-declared -> 409. */
  @Post(":name/enable")
  @HttpCode(200)
  enable(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
  ): Promise<AdminExtensionView> {
    const actor = requireUser(principal);
    return this.ops.enable(name, actor.account.id, patTokenId(actor));
  }

  /**
   * 部署上停用（各副本排空在途调用后卸下）；未安装 → 404；配置声明 → 409；必需的引导插件 → 409
   * `extension.required`。
   */
  @Post(":name/disable")
  @HttpCode(200)
  disable(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
  ): Promise<AdminExtensionView> {
    const actor = requireUser(principal);
    return this.ops.disable(name, actor.account.id, patTokenId(actor));
  }

  /**
   * Retries the extension's login reconcile (a new generation, one owed reconcile; audited
   * `extension.db_login.retry_requested`). No login row -> 404 `extension.db_login_not_found`.
   */
  @Post(":name/db-login/retry")
  @HttpCode(200)
  retryDbLogin(
    @CurrentPrincipal() principal: Principal,
    @ZParam(AdminExtensionPathParamsDto) { name }: z.infer<typeof AdminExtensionNamePathParams>,
  ): Promise<{ generation: number }> {
    const actor = requireUser(principal);
    return this.dbLogins.retry(name, actor.account.id, patTokenId(actor));
  }

  /**
   * What "uninstall and delete data" would do and what blocks it (read only): declared,
   * required, or each live catalog item of any owner still offering it; whether it is installed
   * and on. Unknown -> 404 `extension.not_found`.
   */
  @Get(":name/delete-data")
  deleteDataPreflight(
    @ZParam(AdminExtensionPathParamsDto) { name }: z.infer<typeof AdminExtensionNamePathParams>,
  ): Promise<DeleteDataPreflight> {
    return this.dataPurge.preflight(name);
  }

  /**
   * "Uninstall and delete data", confirmed by the super admin in a human
   * session with the extension's name typed (`confirm`; a different name -> 400): turns the
   * extension off, then uninstalls it and writes the purge confirmation together; the worker
   * drops the schema and the login afterwards ({@link ExtensionDataPurge}). 202 with the
   * confirmation's generation. Anything the preflight lists -> 409 `extension.purge_blocked`
   * before anything changes (catalog plugins are deleted through their own flow first); a
   * failure after the disable -> 409 `extension.purge_incomplete` (run it again to resume).
   */
  @Post(":name/delete-data")
  @SessionOnly()
  @HttpCode(202)
  async deleteData(
    @CurrentPrincipal() principal: Principal,
    @ZParam(AdminExtensionPathParamsDto) { name }: z.infer<typeof AdminExtensionNamePathParams>,
    @ZBody(ExtensionDeleteDataBody) body: z.infer<typeof AdminExtensionDeleteDataBody>,
  ): Promise<{ generation: number }> {
    const actor = requireUser(principal);
    await this.stepUp.requireRecent(actor, { browserOnly: true });
    return this.dataPurge.uninstallAndDeleteData(name, actor.account.id, body.confirm);
  }

  /** Uninstall (must be disabled first, otherwise 409 `extension.not_disabled`); data is kept. */
  @Delete(":name")
  @HttpCode(204)
  async uninstall(
    @CurrentPrincipal() principal: Principal,
    @Param("name") name: string,
  ): Promise<void> {
    const actor = requireUser(principal);
    await this.ops.uninstall(name, actor.account.id, patTokenId(actor));
  }

  /**
   * Uploads an extension package (the body is the raw tgz bytes, `application/octet-stream`, limit
   * `packages.maxBytes`). Invalid package -> 400 `extension.package_invalid` (details list each
   * problem); over the limit -> 413; same name as a config-declared extension -> 409.
   */
  @Post("packages/file")
  @HttpCode(200)
  async uploadFile(
    @CurrentPrincipal() principal: Principal,
    @Req() req: { body?: unknown },
  ): Promise<PackageReview> {
    const actor = requireUser(principal);
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.byteLength === 0) {
      throw new ApiError(
        "unsupported_media_type",
        "Send the extension package (.tgz) as the request body with content-type application/octet-stream",
      );
    }
    const tokenId = patTokenId(actor);
    return this.installs.ingestFile(
      actor.account.id,
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      tokenId !== undefined ? { actorTokenId: tokenId } : {},
    );
  }

  /** 从配置的 npm registry 拉取（`version` 可以是版本、dist-tag 或范围，缺省 latest）。下载失败 → 502。 */
  @Post("packages/npm")
  @SessionOnly()
  @HttpCode(200)
  async fromNpm(
    @CurrentPrincipal() principal: Principal,
    @ZBody(ExtensionNpmImportBody) body: z.infer<typeof NpmSchema>,
  ): Promise<PackageReview> {
    const actor = requireUser(principal);
    const tokenId = patTokenId(actor);
    return this.installs.ingestNpm(
      actor.account.id,
      { package: body.package, ...(body.version !== undefined && { version: body.version }) },
      tokenId !== undefined ? { actorTokenId: tokenId } : {},
    );
  }
}
