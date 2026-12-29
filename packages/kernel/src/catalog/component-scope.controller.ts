import { Controller, Get, HttpCode, Inject, Post, Put, Req } from "@nestjs/common";
import type { z } from "zod";
import { ApiError } from "../errors.js";
import { orgIconScope, type PluginIconScope, PluginIcons } from "../extensions/plugin-icons.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
  SuperAdmin,
} from "../identity/principal.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody, ZParam, ZQuery } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import type { ActorOpts } from "./catalog.service.js";
import {
  ComponentParams,
  ComponentDisabledSchema as DisabledBody,
  ComponentIdSchema as IdParams,
  ComponentListQuery as ListQuery,
  OrgComponentListQuery,
  ComponentScopePreviewSchema as PreviewBody,
  ComponentScopeSchema as ScopeBody,
  ComponentShownSchema as ShownBody,
  ComponentSwitchBody as SwitchBody,
  ComponentTemplateVersionSchema as TemplateVersionBody,
} from "./component-scope.schemas.js";
import {
  type ComponentScopePreview,
  ComponentScopeService,
  type ComponentSwitchResult,
  type ComponentVersionView,
  type ComponentView,
  type OrgComponentView,
  type OrgOfferedComponentView,
} from "./component-scope.service.js";
import { PlatformComponents, type UploadedComponentVersion } from "./platform-components.js";

class ComponentIdParams extends createZodDto(IdParams, "ComponentIdParams") {}
class TemplateVersionDto extends createZodDto(TemplateVersionBody, "TemplateVersionBody") {}

class ComponentParamsDto extends createZodDto(ComponentParams, "ComponentParams") {}
class ComponentListQuery extends createZodDto(ListQuery, "ComponentListQuery") {}
class OrgComponentListQueryDto extends createZodDto(
  OrgComponentListQuery,
  "OrgComponentListQuery",
) {}
class ComponentScopePreviewBody extends createZodDto(PreviewBody, "ComponentScopePreviewBody") {}
class ComponentScopeBody extends createZodDto(ScopeBody, "ComponentScopeBody") {}
class ComponentDisabledBody extends createZodDto(DisabledBody, "ComponentDisabledBody") {}
class ComponentShownBody extends createZodDto(ShownBody, "ComponentShownBody") {}
class ComponentSwitchBody extends createZodDto(SwitchBody, "ComponentSwitchBody") {}

/**
 * Each component with `icon` on the reader's route: a connector template's own icon, else its
 * plugin's icon (maintainer decision 2026-11-09: a connector template without an icon of its own
 * shows its plugin's); null without one, for a component without a plugin, or when the reader may
 * not see the plugin.
 */
async function withIcons<T extends { kind: string; id: string; itemId: string | null }>(
  icons: PluginIcons,
  rows: T[],
  scope: PluginIconScope,
): Promise<(T & { icon: string | null })[]> {
  const urls = await icons.ofTemplatesOrItems(
    rows.map((r) => ({
      templateId: r.kind === "connector_template" ? r.id : null,
      itemId: r.itemId,
    })),
    scope,
  );
  return rows.map((r, i) => ({ ...r, icon: urls[i] ?? null }));
}

const actorOpts = (actor: ReturnType<typeof requireUser>): ActorOpts => {
  const tokenId = patTokenId(actor);
  return tokenId !== undefined ? { actorTokenId: tokenId } : {};
};

/**
 * Platform components (`/api/v1/admin/components/*`, super admins; plugin scope phase 2, Task 6):
 * the global list of skills, agent templates and connector templates, and each one's own scope,
 * disable and visibility (spec §5 rules 2, 4, 8, 10). Changes that take something away are
 * previewed (`POST …/scope/preview`) and confirmed with `scopeHash`.
 */
@Controller("api/v1/admin/components")
@SuperAdmin()
export class AdminComponentsController {
  constructor(
    @Inject(ComponentScopeService) private readonly scope: ComponentScopeService,
    @Inject(PlatformComponents) private readonly components: PlatformComponents,
    @Inject(PluginIcons) private readonly icons: PluginIcons,
  ) {}

  /**
   * Updates a platform skill on its own (spec §7.2): the skill package (zip) as the raw body
   * (`application/octet-stream`, at most `packages.maxBytes`). The package keeps the skill's name
   * (400 `validation_failed`), is checked like an org upload (400 `skill.invalid_package`), and
   * becomes the next version, flagged as updated on its own; it keeps its plugin and serves in
   * orgs at once. Unknown component -> 404 `component.not_found`. Audits `component.version_uploaded`.
   */
  @Post("skill/:id/versions")
  @HttpCode(201)
  uploadSkillVersion(
    @CurrentPrincipal() principal: Principal,
    @ZParam(ComponentIdParams) p: z.infer<typeof IdParams>,
    @Req() req: { body?: unknown },
  ): Promise<UploadedComponentVersion> {
    const actor = requireUser(principal);
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.byteLength === 0) {
      throw new ApiError(
        "unsupported_media_type",
        "Send the skill package (.zip) as the request body with content-type application/octet-stream",
      );
    }
    return this.components.uploadSkillVersion(
      { accountId: actor.account.id, ...actorOpts(actor) },
      p.id,
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    );
  }

  /** Updates a platform agent template on its own: `{ content }` is the template markdown file. */
  @Post("agent_template/:id/versions")
  @HttpCode(201)
  uploadAgentTemplateVersion(
    @CurrentPrincipal() principal: Principal,
    @ZParam(ComponentIdParams) p: z.infer<typeof IdParams>,
    @ZBody(TemplateVersionDto) body: z.infer<typeof TemplateVersionBody>,
  ): Promise<UploadedComponentVersion> {
    const actor = requireUser(principal);
    return this.components.uploadAgentTemplateVersion(
      { accountId: actor.account.id, ...actorOpts(actor) },
      p.id,
      body.content,
    );
  }

  /**
   * `GET ?kind=`: every platform component of the kind (plugin, owner, scope, version, orgs on),
   * each with its display name and `icon` (a connector template's own icon, else its plugin's, on
   * the admin routes; null without one).
   */
  @Get()
  async list(
    @ZQuery(ComponentListQuery) q: z.infer<typeof ListQuery>,
  ): Promise<{ components: (ComponentView & { icon: string | null })[] }> {
    return {
      components: await withIcons(this.icons, await this.scope.list(q.kind), { kind: "admin" }),
    };
  }

  /**
   * A component's versions, newest first: `{ versions: [{ version, catalogVersion, updatedOnOwn,
   * createdAt }] }` (a connector template keeps no history: its current version only). Unknown or
   * removed -> 404 `component.not_found`.
   */
  @Get(":kind/:id/versions")
  async versions(
    @ZParam(ComponentParamsDto) p: z.infer<typeof ComponentParams>,
  ): Promise<{ versions: ComponentVersionView[] }> {
    return { versions: await this.scope.versions(p.kind, p.id) };
  }

  /**
   * What a component scope change (`{ scope, orgs? }`), a disable (`{ disabled: true }`) or a
   * return to its plugin's scope (`{ follow: true }`) would do: `{ affected: [{ orgId, orgName,
   * agents }], conflicts: [{ orgId, orgName, name, skills }], scopeHash }`. Unknown component ->
   * 404 `component.not_found`; of a builtin plugin -> 409 `plugin.builtin`.
   */
  @Post(":kind/:id/scope/preview")
  @HttpCode(200)
  preview(
    @ZParam(ComponentParamsDto) p: z.infer<typeof ComponentParams>,
    @ZBody(ComponentScopePreviewBody) body: z.infer<typeof PreviewBody>,
  ): Promise<ComponentScopePreview> {
    if (body.scope !== undefined) {
      return this.scope.preview(p.kind, p.id, {
        scope: body.scope,
        ...(body.orgs !== undefined && { orgs: body.orgs }),
      });
    }
    return this.scope.preview(
      p.kind,
      p.id,
      body.disabled === true ? { disabled: true } : { follow: true },
    );
  }

  /**
   * Gives the component its own scope, or makes it follow its plugin again, confirmed with the
   * preview's `scopeHash` (a difference -> 409 `plugin.scope_stale`); an org whose own skill has
   * its name would newly be offered it -> 409 `plugin.skill_conflict`. Audits
   * `component.scope_changed`.
   */
  @Put(":kind/:id/scope")
  setScope(
    @CurrentPrincipal() principal: Principal,
    @ZParam(ComponentParamsDto) p: z.infer<typeof ComponentParams>,
    @ZBody(ComponentScopeBody) body: z.infer<typeof ScopeBody>,
  ): Promise<ComponentView> {
    const actor = requireUser(principal);
    return this.scope.setScope(
      actor.account.id,
      p.kind,
      p.id,
      body.scope !== undefined
        ? {
            scope: body.scope,
            scopeHash: body.scopeHash,
            ...(body.orgs !== undefined && { orgs: body.orgs }),
          }
        : { follow: true, scopeHash: body.scopeHash },
      actorOpts(actor),
    );
  }

  /** Disables the component on the deployment (`scopeHash` required) or enables it again. */
  @Put(":kind/:id/disabled")
  setDisabled(
    @CurrentPrincipal() principal: Principal,
    @ZParam(ComponentParamsDto) p: z.infer<typeof ComponentParams>,
    @ZBody(ComponentDisabledBody) body: z.infer<typeof DisabledBody>,
  ): Promise<ComponentView> {
    const actor = requireUser(principal);
    return this.scope.setDisabled(
      actor.account.id,
      p.kind,
      p.id,
      {
        disabled: body.disabled,
        ...(body.scopeHash !== undefined && { scopeHash: body.scopeHash }),
      },
      actorOpts(actor),
    );
  }

  /** Shows or hides the component to orgs outside its `named` list. */
  @Put(":kind/:id/shown")
  setShown(
    @CurrentPrincipal() principal: Principal,
    @ZParam(ComponentParamsDto) p: z.infer<typeof ComponentParams>,
    @ZBody(ComponentShownBody) body: z.infer<typeof ShownBody>,
  ): Promise<ComponentView> {
    const actor = requireUser(principal);
    return this.scope.setShown(
      actor.account.id,
      p.kind,
      p.id,
      body.shownToOthers,
      actorOpts(actor),
    );
  }
}

/**
 * An org admin's switch of one platform component (`PUT orgs/:orgId/components/:kind/:id/switch`,
 * spec §5 rule 5, §13.5): `{ enabled: true }` -> 200 `{ component }`; `{ enabled: false }` on a
 * component in use -> 200 `{ preview: { agents }, confirm }`, then with `confirm` -> `{ component }`.
 * The route needs `catalog.read`; the service re-checks the kind's manage action (org admins).
 */
@Controller("api/v1/orgs/:orgId/components")
export class OrgComponentsController {
  constructor(
    @Inject(ComponentScopeService) private readonly scope: ComponentScopeService,
    @Inject(PluginIcons) private readonly icons: PluginIcons,
  ) {}

  /**
   * The platform components offered to the org (`?kind=`, `?itemId=`: only those; Task 10): each
   * with its state in the org (`on`, `locked` for `all`, the org's `switch`) and whether an org
   * admin may switch it. Members read it (the workspace pages are read-only for them). Each has
   * its display name and `icon`, a connector template's own icon, else its plugin's, on the org's
   * routes (null without one, or when the org's catalog does not show the plugin to the reader:
   * the share gate holds). An entry that is off and that the reader may ask an org admin to turn on
   * carries `requestable: true` and `pendingRequestId` (`withRequestable`).
   */
  @Get()
  @OrgAction("catalog.read")
  async list(
    @CurrentOrg() org: OrgContext,
    @ZQuery(OrgComponentListQueryDto) q: z.infer<typeof OrgComponentListQuery>,
  ): Promise<{ components: (OrgOfferedComponentView & { icon: string | null })[] }> {
    const rows = await this.scope.orgList(org.orgId, {
      ...(q.kind !== undefined && { kind: q.kind }),
      ...(q.itemId !== undefined && { itemId: q.itemId }),
    });
    // the agent-template picker's "Ask to turn on" entries (org-usable spec)
    const projected = await this.scope.withRequestable(org.orgId, org.role, rows);
    return { components: await withIcons(this.icons, projected, orgIconScope(org)) };
  }

  @Put(":kind/:id/switch")
  @OrgAction("catalog.read")
  async setSwitch(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(ComponentParamsDto) p: z.infer<typeof ComponentParams>,
    @ZBody(ComponentSwitchBody) body: z.infer<typeof SwitchBody>,
  ): Promise<
    | { component: OrgComponentView }
    | Omit<Extract<ComponentSwitchResult, { kind: "preview" }>, "kind">
  > {
    const actor = requireUser(principal);
    const r = await this.scope.setSwitch(
      org.orgId,
      actor.account.id,
      p.kind,
      p.id,
      { enabled: body.enabled, ...(body.confirm !== undefined && { confirm: body.confirm }) },
      patTokenId(actor),
    );
    return r.kind === "done"
      ? { component: r.component }
      : { preview: r.preview, confirm: r.confirm };
  }
}
