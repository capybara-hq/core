import type { LocalizedName, SuggestedAppearance } from "@capybara-hq/plugin-sdk";
import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Put } from "@nestjs/common";
import type { z } from "zod";
import { type ClientBuildSummary, ClientBuilds } from "../client/client-builds.service.js";
import { ExtensionDisplayNames } from "../extensions/display-name.js";
import {
  OrgExtensionConfigs,
  type OrgExtensionView,
  providesOf,
} from "../extensions/org-config.js";
import { OrgOverrides, type OrgOverrideView } from "../extensions/org-overrides.js";
import { orgIconScope, PluginIcons } from "../extensions/plugin-icons.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { roleAtLeast } from "../orgs/roles.js";
import { AppearanceApplyBody } from "./appearance.schemas.js";
import { type AppearanceResult, AppearanceService } from "./appearance.service.js";
import {
  OrgExtensionParams as ExtensionParams,
  OrgOverridesPut as OverridesPut,
  OrgOverridesTake as OverridesTake,
  OrgExtensionPut as PutBody,
} from "./org-extension.schemas.js";

/** The audit detail of a switch made on the org's Extensions or Models page. */
const ORG_SWITCH = { reason: "org_switch" } as const;

class OrgExtensionPutBody extends createZodDto(PutBody, "OrgExtensionPutBody") {}

class OrgExtensionParamsDto extends createZodDto(ExtensionParams, "OrgExtensionParams") {}

class OrgAppearanceApplyBody extends createZodDto(AppearanceApplyBody, "OrgAppearanceApplyBody") {}

class OrgOverridesPutBody extends createZodDto(OverridesPut, "OrgOverridesPutBody") {}
class OrgOverridesTakeBody extends createZodDto(OverridesTake, "OrgOverridesTakeBody") {}

/**
 * One extension of the org list: the org view plus the plugin's display name, the URL of its
 * plugin's icon on the org's catalog route (null without one or when the org may not see the
 * plugin's item), the extension points it provides (`channel@1`, `web-search@1`, … the names
 * only, also for members), the plugin's suggested appearance (null without one; the page offers
 * 应用此插件的外观 to org admins when set, client extensions spec §6.5) and the client build of the
 * running package (files with sizes, total, client API version; null without one: the permission
 * review's 客户端代码 group, spec §5.4).
 */
export type OrgExtensionItem = OrgExtensionView & {
  displayName: LocalizedName | null;
  icon: string | null;
  provides: string[];
  suggestedAppearance: SuggestedAppearance | null;
  client: ClientBuildSummary | null;
};

/**
 * What a member sees of an extension: its state and the points it provides (names only, what the
 * Plugins surface sorts by), never the permission list, the suggested appearance (members cannot
 * apply it), the client build, or deployment blocker and org configuration diagnostics.
 */
export type OrgExtensionMemberItem = Omit<
  OrgExtensionItem,
  | "permissions"
  | "toolDefaults"
  | "suggestedAppearance"
  | "client"
  | "status"
  | "reason"
  | "overrideState"
>;

/**
 * Org-level extension enablement (`/api/v1/orgs/:orgId/extensions`); an org's config of an
 * extension is its copy of the overridable deployment fields (the overrides routes below).
 */
@Controller("api/v1/orgs/:orgId/extensions")
export class OrgExtensionConfigsController {
  constructor(
    @Inject(OrgExtensionConfigs) private readonly configs: OrgExtensionConfigs,
    @Inject(ExtensionDisplayNames) private readonly displayNames: ExtensionDisplayNames,
    @Inject(PluginIcons) private readonly icons: PluginIcons,
    @Inject(AppearanceService) private readonly appearance: AppearanceService,
    @Inject(ClientBuilds) private readonly clientBuilds: ClientBuilds,
  ) {}

  /**
   * The org's extensions (also the channel plugin options: those providing `channel@1`). Members
   * get the projection {@link OrgExtensionMemberItem}; admins the full view.
   */
  @Get()
  @OrgAction("org.extensions.read")
  async list(
    @CurrentOrg() org: OrgContext,
  ): Promise<{ extensions: OrgExtensionItem[] | OrgExtensionMemberItem[] }> {
    const views = await this.configs.list(org.orgId);
    const plugins = views.map((v) => v.plugin);
    const admin = roleAtLeast(org.role, "admin");
    const [names, icons, suggestions, clients] = await Promise.all([
      this.displayNames.many(plugins),
      this.icons.many(plugins, orgIconScope(org)),
      admin ? this.appearance.suggestions(plugins) : new Map<string, SuggestedAppearance | null>(),
      admin ? this.clientBuilds.installedSummaries(plugins) : new Map<string, ClientBuildSummary>(),
    ]);
    const items = views.map((v) => ({
      ...v,
      displayName: names.get(v.plugin) ?? null,
      icon: icons.get(v.plugin) ?? null,
      provides: providesOf(v),
      suggestedAppearance: suggestions.get(v.plugin) ?? null,
      client: clients.get(v.plugin) ?? null,
    }));
    if (admin) return { extensions: items };
    return {
      extensions: items.map(
        ({
          permissions: _permissions,
          toolDefaults: _toolDefaults,
          suggestedAppearance: _appearance,
          client: _client,
          status: _status,
          reason: _reason,
          overrideState: _overrideState,
          ...summary
        }) => summary,
      ),
    };
  }

  /**
   * Writes enablement ({@link OrgExtensionConfigs.put}): the extension only, never its plugin
   * (extension switch spec 2026-12-02 §3.1). Its plugin stays installed when it goes off; switching
   * on an extension whose plugin is not installed in the org -> 409
   * `extension.plugin_not_installed`. Audited with `reason: "org_switch"`.
   */
  @Put(":extension")
  @OrgAction("org.extensions.manage")
  async put(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("extension") extension: string,
    @ZBody(OrgExtensionPutBody) body: z.infer<typeof PutBody>,
  ): Promise<{ extension: OrgExtensionItem }> {
    const p = requireUser(principal);
    const view = await this.configs.put(org.orgId, extension, body, p.account.id, patTokenId(p), {
      auditDetail: ORG_SWITCH,
    });
    const [displayName, icons, suggestions, clients] = await Promise.all([
      this.displayNames.get(view.plugin),
      this.icons.many([view.plugin], orgIconScope(org)),
      this.appearance.suggestions([view.plugin]),
      this.clientBuilds.installedSummaries([view.plugin]),
    ]);
    return {
      extension: {
        ...view,
        displayName,
        icon: icons.get(view.plugin) ?? null,
        provides: providesOf(view),
        suggestedAppearance: suggestions.get(view.plugin) ?? null,
        client: clients.get(view.plugin) ?? null,
      },
    };
  }

  /**
   * 应用此插件的外观 (client extensions spec §6.5), for a plugin whose extension is on in the org:
   * sets the plugin's suggested theme as the org's default theme (keeping `personal`) and each
   * suggested replacement as the org arrangement's `use` of its slot, in one transaction.
   * `dryRun: true` answers the same changes and writes nothing. A theme not on in the org -> 400
   * `theme.not_available` (nothing written); a replacement not available in the org is skipped.
   * An extension not on in the org, or a plugin without a suggestion -> 404 `extension.not_found`.
   */
  @Post(":extension/appearance")
  @HttpCode(200)
  @OrgAction("org.update")
  applyAppearance(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(OrgExtensionParamsDto) { extension }: z.infer<typeof ExtensionParams>,
    @ZBody(OrgAppearanceApplyBody) body: z.infer<typeof AppearanceApplyBody>,
  ): Promise<AppearanceResult> {
    const p = requireUser(principal);
    const tokenId = patTokenId(p);
    return this.appearance.apply(
      { orgId: org.orgId },
      extension,
      { accountId: p.account.id, ...(tokenId !== undefined && { tokenId }) },
      body.dryRun === true,
    );
  }
}

/**
 * The org's two-level deployment config of an extension (spec A §5.3 to §5.6): following or a copy,
 * the read-only and overridable fields (hidden ones are never sent), secrets as set or not.
 */
@Controller("api/v1/orgs/:orgId/extensions/:extension/overrides")
export class OrgExtensionOverridesController {
  constructor(@Inject(OrgOverrides) private readonly overrides: OrgOverrides) {}

  @Get()
  @OrgAction("org.extensions.manage")
  view(
    @CurrentOrg() org: OrgContext,
    @ZParam(OrgExtensionParamsDto) { extension }: z.infer<typeof ExtensionParams>,
  ): Promise<OrgOverrideView> {
    return this.overrides.view(org.orgId, extension);
  }

  /**
   * Saves overridable fields; the first save makes the copy (its secrets start empty). A copy may
   * be saved incomplete (values missing on paths the save did not touch): the org then needs
   * configuration. A read-only, hidden or unknown field -> 400 `extension.field_not_overridable`;
   * an invalid value sent -> 400 `extension.config_invalid`.
   */
  @Put()
  @OrgAction("org.extensions.manage")
  save(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(OrgExtensionParamsDto) { extension }: z.infer<typeof ExtensionParams>,
    @ZBody(OrgOverridesPutBody) body: z.infer<typeof OverridesPut>,
  ): Promise<OrgOverrideView> {
    const p = requireUser(principal);
    return this.overrides.save(org.orgId, extension, body.values, body.secretEntries ?? [], {
      accountId: p.account.id,
      tokenId: patTokenId(p),
    });
  }

  /** Drops the copy (its secrets too): the org follows the platform again. */
  @Delete()
  @OrgAction("org.extensions.manage")
  reset(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(OrgExtensionParamsDto) { extension }: z.infer<typeof ExtensionParams>,
  ): Promise<OrgOverrideView> {
    const p = requireUser(principal);
    return this.overrides.reset(org.orgId, extension, {
      accountId: p.account.id,
      tokenId: patTokenId(p),
    });
  }

  /** Takes the platform's current values of non-secret overridable fields into the copy. */
  @Post("take")
  @HttpCode(200)
  @OrgAction("org.extensions.manage")
  take(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(OrgExtensionParamsDto) { extension }: z.infer<typeof ExtensionParams>,
    @ZBody(OrgOverridesTakeBody) body: z.infer<typeof OverridesTake>,
  ): Promise<OrgOverrideView> {
    const p = requireUser(principal);
    return this.overrides.take(org.orgId, extension, body.paths, {
      accountId: p.account.id,
      tokenId: patTokenId(p),
    });
  }
}
