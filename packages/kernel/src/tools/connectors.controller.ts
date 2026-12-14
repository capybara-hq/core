import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Res,
} from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { sendCatalogIcon } from "../catalog/org-catalog.controller.js";
import type { TemplateDescription } from "../catalog/template-description.js";
import { SessionOnly } from "../identity/principal.js";

/**
 * The description of the platform connector template a connector was made from (its current
 * version; both null for a custom connector or a template the reader may not see). The
 * connector's own `description` comes first on the pages; this is the fallback.
 */
export interface ConnectorTemplateDescription {
  /** The template's English or only text. */
  templateDescription: string | null;
  /** The template's Chinese text; null: `templateDescription` serves both languages. */
  templateDescriptionZh: string | null;
}

import type { RequestableFields } from "../catalog/enable-requests.js";
import type { ConnectionGuideState } from "../extensions/plugin-guides.js";
import { orgIconScope, PluginIcons } from "../extensions/plugin-icons.js";
import {
  CurrentPrincipal,
  type Principal,
  patTokenId,
  requireUser,
} from "../identity/principal.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import { ZBody } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { can } from "../orgs/roles.js";
import {
  ConnectorAccountPolicies,
  type MemberGitPushView,
  type MemberToolPolicyView,
} from "./connector-account-policies.js";
import {
  ConnectorCreateSchema,
  ConnectorGuideAckSchema,
  ConnectorPreviewSchema,
  ConnectorUpdateSchema,
  CredentialValue,
  GitPushPolicyBody,
  MemberToolPoliciesBody,
} from "./connectors.schemas.js";
import {
  type ConnectorDetail,
  type ConnectorPreview,
  type ConnectorSummary,
  ConnectorsService,
  type ToolIssue,
} from "./connectors.service.js";
import { publicEndpoint } from "./endpoint.js";
import { callbackUrl } from "./oauth/flow-paths.js";

/**
 * 没有 `connectors.manage` 的读者只看到端点的公开部分（URL 不带 query、只有头名，见 endpoint.ts），
 * 也看不到工具的连接器数据（可能含服务器地址）。
 */
function forViewer<T extends ConnectorSummary>(org: OrgContext, c: T): T {
  if (can(org.role, "connectors.manage")) return c;
  const view: T = { ...c, endpoint: publicEndpoint(c.endpoint) };
  if ("tools" in view) {
    (view as unknown as ConnectorDetail).tools = (view as unknown as ConnectorDetail).tools.map(
      (t) => ({
        ...t,
        connectorData: null,
        pending: t.pending && { ...t.pending, connectorData: null },
      }),
    );
  }
  return view;
}

const CreateBody = ConnectorCreateSchema;
const PreviewBody = ConnectorPreviewSchema;
const UpdateBody = ConnectorUpdateSchema;

const ReviewBody = z.object({ action: z.enum(["approve", "reject"]) }).strict();

class ConnectorCreateBody extends createZodDto(CreateBody, "ConnectorCreateBody") {}
class ConnectorPreviewBody extends createZodDto(PreviewBody, "ConnectorPreviewBody") {}
class ConnectorUpdateBody extends createZodDto(UpdateBody, "ConnectorUpdateBody") {}
class ConnectorToolReviewBody extends createZodDto(ReviewBody, "ConnectorToolReviewBody") {}
class ConnectorCredentialBody extends createZodDto(CredentialValue, "ConnectorCredentialBody") {}
class MemberToolPoliciesDto extends createZodDto(
  MemberToolPoliciesBody,
  "MemberToolPoliciesBody",
) {}

class GitPushPolicyDto extends createZodDto(GitPushPolicyBody, "ConnectorGitPushPolicyBody") {}

/** The member's Permissions sheet: their tool policies and the git push part (null without git). */
interface MemberPolicySheet {
  tools: MemberToolPolicyView[];
  gitPush: MemberGitPushView | null;
}

class ConnectorGuideAckBody extends createZodDto(
  ConnectorGuideAckSchema,
  "ConnectorGuideAckBody",
) {}

/**
 * A connector as the org's pages show it: with its template's or plugin's icon (`icon`, see
 * `withIcons`), its platform template's description (`templateDescription` /
 * `templateDescriptionZh`, null for a custom connector; its own `description` comes first), its template's setup guide and the drift since it was set up (`setupGuide`,
 * `guideDrift`; spec 2026-11-09-setup-guides-v2-design.md §9.3, §11).
 */
export type ConnectorPage<T extends ConnectorSummary = ConnectorDetail> = T &
  ConnectionGuideState &
  ConnectorTemplateDescription & {
    icon: string | null;
    /** The one-connector read of an `oauth_code` connector, for managers: its redirect URI. */
    oauthCallbackUrl?: string | null;
  };

/**
 * Connectors (`/api/v1/orgs/:orgId/connectors`): reads and personal credentials need
 * `connectors.use` (guests and up); install / update / delete / refresh / org credentials need
 * `connectors.manage` (admins and up); both are for user principals only.
 */
@Controller("api/v1/orgs/:orgId/connectors")
export class ConnectorsController {
  constructor(
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    @Inject(PluginIcons) private readonly icons: PluginIcons,
    @Inject(ConnectorAccountPolicies) private readonly memberPolicies: ConnectorAccountPolicies,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
  ) {}

  /**
   * Each connector with `icon`, on its own icon route (`GET …/connectors/:id/icon`, so guests can
   * load it too): the own icon of the platform connector template it was made from (its current
   * version, the platform's one version of the template), else the icon of the plugin its template
   * came from, else null (a custom connector, no icon, or one the reader's catalog does not show:
   * the share gate holds; maintainer decision 2026-11-09). Also `templateDescription` /
   * `templateDescriptionZh`: that platform template's description under the same gate (null for
   * a custom connector).
   */
  private async withIcons<T extends ConnectorSummary>(
    org: OrgContext,
    rows: T[],
  ): Promise<(T & ConnectorTemplateDescription & { icon: string | null })[]> {
    const scope = orgIconScope(org);
    const templateIds = rows.flatMap((r) => (r.platformTemplateId ? [r.platformTemplateId] : []));
    const [urls, descriptions] = await Promise.all([
      this.icons.ofConnectors(
        rows.map((r) => ({ id: r.id, templateId: r.platformTemplateId, itemId: r.catalogItemId })),
        scope,
      ),
      this.icons.templateDescriptions(templateIds, scope),
    ]);
    return rows.map((r, i) => {
      const d: TemplateDescription | undefined = r.platformTemplateId
        ? descriptions.get(r.platformTemplateId)
        : undefined;
      return {
        ...r,
        templateDescription: d?.description ?? null,
        templateDescriptionZh: d?.descriptionZh ?? null,
        icon: urls[i] ?? null,
      };
    });
  }

  /**
   * The icon the connector shows (svg or png, the catalog icon response headers): its template's
   * own icon, else its plugin's, under the same visibility gate as the catalog icon routes. It is
   * the connector pages' icon URL, so every role that reads connectors (`connectors.use`, guests
   * included) may load it without reading the catalog. Unknown connector -> 404
   * `connector.not_found`; no icon the reader may see -> 404 `catalog.icon_not_found`.
   */
  @Get(":connectorId/icon")
  @OrgAction("connectors.use")
  async icon(
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const ref = await this.connectors.iconRef(org.orgId, connectorId);
    await sendCatalogIcon(reply, await this.icons.readConnectorIcon(ref, orgIconScope(org)));
  }

  /**
   * The org's connectors. A disabled one whose owning switch the reader may ask an org admin to
   * turn on (the connector itself, or its plugin while a plugin switch-off disabled it) carries
   * `requestable: true` and the org's pending request (`pendingRequestId`): the connector
   * picker's "Ask to turn on" (org-usable spec). Only active connectors are selectable.
   */
  @Get()
  @OrgAction("connectors.use")
  async list(
    @CurrentOrg() org: OrgContext,
  ): Promise<{ connectors: (ConnectorPage<ConnectorSummary> & Partial<RequestableFields>)[] }> {
    const list = (await this.connectors.list(org.orgId)).map((a) => forViewer(org, a));
    const fields = await this.connectors.requestable(
      org.orgId,
      org.role,
      list.flatMap((c) => (c.status === "disabled" ? [c.id] : [])),
    );
    const pages = await this.withGuides(org, list);
    return {
      connectors: pages.map((c) => {
        const f = fields.get(c.id);
        return f === undefined ? c : { ...c, ...f };
      }),
    };
  }

  /** Adds the icon and the setup guide fields to connector views (one lookup each for all). */
  private async withGuides<T extends ConnectorSummary>(
    org: OrgContext,
    views: T[],
  ): Promise<ConnectorPage<T>[]> {
    const [withIcons, states] = await Promise.all([
      this.withIcons(org, views),
      this.connectors.guideStates(
        org,
        views.map((v) => v.id),
      ),
    ]);
    return withIcons.map((v) => ({
      ...v,
      ...(states.get(v.id) ?? { setupGuide: null, guideDrift: null }),
    }));
  }

  private async withGuide<T extends ConnectorSummary>(
    org: OrgContext,
    view: T,
  ): Promise<ConnectorPage<T>> {
    return (await this.withGuides(org, [view]))[0] as ConnectorPage<T>;
  }

  /**
   * The connector kinds the org can create connectors of, each with the plugin providing it (the
   * install wizard offers only these; an empty list means no connector extension is enabled).
   */
  @Get("kinds")
  @OrgAction("connectors.manage")
  async kinds(
    @CurrentOrg() org: OrgContext,
  ): Promise<{ kinds: { kind: string; plugin: string }[] }> {
    return { kinds: await this.connectors.kinds(org.orgId) };
  }

  @Post()
  @SessionOnly()
  @OrgAction("connectors.manage")
  async create(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(ConnectorCreateBody) body: z.infer<typeof CreateBody>,
  ): Promise<{ connector: ConnectorPage; issues: ToolIssue[] }> {
    const p = requireUser(principal);
    const tokenId = patTokenId(p);
    // an API token may not choose where a new connector sends requests (#1519): a person does
    const r = await this.connectors.create(
      org.orgId,
      p.account.id,
      body,
      tokenId,
      undefined,
      tokenId !== undefined,
    );
    return { ...r, connector: await this.withGuide(org, r.connector) };
  }

  /**
   * 预览（安装向导）：读端点描述（认证提示、操作清单）并在能认证时列出工具，什么都不写。
   * 创建与预览的请求体可带最大 2 MB 的 OpenAPI 文档，路由级 bodyLimit 见 http/app.ts。
   */
  @Post("preview")
  @HttpCode(200)
  @OrgAction("connectors.manage")
  async preview(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(ConnectorPreviewBody) body: z.infer<typeof PreviewBody>,
  ): Promise<ConnectorPreview> {
    return this.connectors.preview(org.orgId, body, requireUser(principal).account.id);
  }

  @Get(":connectorId")
  @OrgAction("connectors.use")
  async get(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
  ): Promise<{ connector: ConnectorPage }> {
    const p = requireUser(principal);
    const view = forViewer(org, await this.connectors.get(org.orgId, connectorId, p.account.id));
    const page = await this.withGuide(org, view);
    // The redirect URI to register at the authorization server, for those who manage connectors
    // (the credentials tab shows it next to the OAuth client); null without `http.publicUrl`.
    if (page.auth.type !== "oauth_code" || !can(org.role, "connectors.manage")) {
      return { connector: page };
    }
    const publicUrl = this.config.get().http.publicUrl;
    return {
      connector: { ...page, oauthCallbackUrl: publicUrl ? callbackUrl(publicUrl) : null },
    };
  }

  @Patch(":connectorId")
  @OrgAction("connectors.manage")
  async update(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @ZBody(ConnectorUpdateBody) body: z.infer<typeof UpdateBody>,
  ): Promise<{ connector: ConnectorPage }> {
    const p = requireUser(principal);
    const tokenId = patTokenId(p);
    // an API token may not move where a connector sends requests (#1519): a person does
    const view = await this.connectors.update(
      org.orgId,
      connectorId,
      p.account.id,
      body,
      tokenId,
      undefined,
      tokenId !== undefined,
    );
    return { connector: await this.withGuide(org, view) };
  }

  @Delete(":connectorId")
  @HttpCode(204)
  @OrgAction("connectors.manage")
  async remove(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.connectors.remove(org.orgId, connectorId, p.account.id, patTokenId(p));
  }

  @Post(":connectorId/refresh")
  @HttpCode(200)
  @OrgAction("connectors.manage")
  async refresh(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
  ): Promise<{
    connector: ConnectorPage;
    issues: ToolIssue[];
    changes: { added: string[]; removed: string[]; changed: string[] };
  }> {
    const p = requireUser(principal);
    const r = await this.connectors.refresh(org.orgId, connectorId, p.account.id, patTokenId(p));
    return { ...r, connector: await this.withGuide(org, r.connector) };
  }

  /** 复核待复核的工具（漂移检测，spec 7.3）：approve 采用新定义并启用，reject 停用并保留旧定义。 */
  @Post(":connectorId/tools/:name/review")
  @SessionOnly()
  @HttpCode(200)
  @OrgAction("connectors.manage")
  async review(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @Param("name") name: string,
    @ZBody(ConnectorToolReviewBody) body: z.infer<typeof ReviewBody>,
  ): Promise<{ connector: ConnectorPage }> {
    const p = requireUser(principal);
    const view = await this.connectors.reviewTool(
      org.orgId,
      connectorId,
      name,
      body.action,
      p.account.id,
      patTokenId(p),
    );
    return { connector: await this.withGuide(org, view) };
  }

  /**
   * 「我已更新应用」: the org admin updated the third-party app to the connector template's current
   * setup guide (`{ hash }` of the guide shown) -> 200 `{ connector }`; 409
   * `connector.guide_changed` when the guide moved on since, 404 `catalog.guide_not_found` for a
   * connector without a template guide.
   */
  @Post(":connectorId/guide-ack")
  @HttpCode(200)
  @OrgAction("connectors.manage")
  async ackGuide(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @ZBody(ConnectorGuideAckBody) body: z.infer<typeof ConnectorGuideAckSchema>,
  ): Promise<{ connector: ConnectorPage }> {
    const p = requireUser(principal);
    const view = await this.connectors.ackGuide(
      { orgId: org.orgId, role: org.role },
      connectorId,
      body.hash,
      p.account.id,
      patTokenId(p),
    );
    return { connector: await this.withGuide(org, view) };
  }

  /**
   * The org's default for git pushes through the connector's credential in sandboxes
   * (`{ policy: "allow" | "ask" | "deny" }`, the virtual tool `git_push`) -> `{ connector }`. A
   * connector without git hosts -> 400 on `policy`. An API token may only narrow it (400
   * `connector.git_push_widen_not_allowed`).
   */
  @Put(":connectorId/git-push-policy")
  @OrgAction("connectors.manage")
  async setGitPushPolicy(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @ZBody(GitPushPolicyDto) body: z.infer<typeof GitPushPolicyBody>,
  ): Promise<{ connector: ConnectorPage }> {
    const p = requireUser(principal);
    const view = await this.connectors.setGitPushPolicy(
      org.orgId,
      connectorId,
      p.account.id,
      body.policy,
      { actorTokenId: patTokenId(p), onlyNarrows: patTokenId(p) !== undefined },
    );
    return { connector: await this.withGuide(org, view) };
  }

  @Put(":connectorId/credentials/org")
  @HttpCode(204)
  @OrgAction("connectors.manage")
  async setOrgCredential(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @ZBody(ConnectorCredentialBody) body: z.infer<typeof CredentialValue>,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.connectors.setCredential(
      org.orgId,
      connectorId,
      p.account.id,
      "org",
      body,
      patTokenId(p),
    );
  }

  @Put(":connectorId/credentials/me")
  @HttpCode(204)
  @OrgAction("connectors.use")
  async setMyCredential(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @ZBody(ConnectorCredentialBody) body: z.infer<typeof CredentialValue>,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.connectors.setCredential(
      org.orgId,
      connectorId,
      p.account.id,
      "personal",
      body,
      patTokenId(p),
    );
  }

  /**
   * The caller's own tool policies for their own connection of a personal-credential connector
   * (the card's 权限, decision 2026-11-09): each tool with the org default, the annotation default,
   * the caller's setting and whether the org locked it; `gitPush`: the org's default for pushes
   * and the caller's standing push decisions per repository (null without git). Only ever the
   * caller's rows. A connector with one org credential -> 409 `connector.not_personal`.
   */
  @Get(":connectorId/tool-policies/me")
  @OrgAction("connectors.use")
  async myToolPolicies(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
  ): Promise<MemberPolicySheet> {
    const p = requireUser(principal);
    return this.sheet(org.orgId, connectorId, p.account.id);
  }

  private async sheet(
    orgId: string,
    connectorId: string,
    accountId: string,
  ): Promise<MemberPolicySheet> {
    return {
      tools: await this.memberPolicies.read(orgId, connectorId, accountId),
      gitPush: await this.memberPolicies.gitPush(orgId, connectorId, accountId),
    };
  }

  /**
   * Sets (`allow` / `ask` / `deny`) or clears (null) the caller's own policies for some tools:
   * `{ tools: { <name>: policy | null } }` -> the sheet again. Unknown tool -> 404
   * `connector.tool_not_found`; a standing push decision `git_push:<host>/<owner>/<repo>` may only
   * be cleared (null).
   */
  @Put(":connectorId/tool-policies/me")
  @OrgAction("connectors.use")
  async setMyToolPolicies(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
    @ZBody(MemberToolPoliciesDto) body: z.infer<typeof MemberToolPoliciesBody>,
  ): Promise<MemberPolicySheet> {
    const p = requireUser(principal);
    await this.memberPolicies.set(org.orgId, connectorId, p.account.id, body.tools, patTokenId(p));
    return this.sheet(org.orgId, connectorId, p.account.id);
  }

  @Delete(":connectorId/credentials/me")
  @HttpCode(204)
  @OrgAction("connectors.use")
  async clearMyCredential(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @Param("connectorId") connectorId: string,
  ): Promise<void> {
    const p = requireUser(principal);
    await this.connectors.clearMyCredential(org.orgId, connectorId, p.account.id, patTokenId(p));
  }
}
