import { Controller, Get, HttpCode, Inject, Post } from "@nestjs/common";
import type { z } from "zod";
import {
  CurrentPrincipal,
  type Principal,
  requireUser,
  SessionOnly,
} from "../identity/principal.js";
import { ZBody, ZParam } from "../infra/validation/zod-params.js";
import { CurrentOrg, OrgAction, type OrgContext } from "../orgs/org.guard.js";
import { type AutomationParams, AutomationParamsDto } from "./automations.schemas.js";
import {
  type AutomationTemplateActivateBody,
  AutomationTemplateActivateBodyDto,
  type AutomationTemplatePreviewBody,
  AutomationTemplatePreviewBodyDto,
  type AutomationTemplateUpdateBody,
  AutomationTemplateUpdateBodyDto,
} from "./templates.schemas.js";
import {
  type ActivationPreview,
  type AutomationTemplateDiff,
  AutomationTemplatesService,
  type OfferedAutomationTemplate,
} from "./templates.service.js";
import type { Automation } from "./types.js";

/**
 * Plugin automation templates (spec 2026-12-18 §4.3): the offered list, the preview and the
 * caller's own activation. Registered before the automations controller (its `:id` routes).
 */
@Controller("api/v1/orgs/:orgId/automations/templates")
export class AutomationTemplatesController {
  constructor(
    @Inject(AutomationTemplatesService) private readonly templates: AutomationTemplatesService,
  ) {}

  @Get()
  @OrgAction("automations.use")
  async list(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
  ): Promise<{ items: OfferedAutomationTemplate[] }> {
    const p = requireUser(principal);
    return { items: await this.templates.list(org.orgId, p.account.id) };
  }

  @Post("preview")
  @HttpCode(200)
  @OrgAction("automations.use")
  async preview(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(AutomationTemplatePreviewBodyDto) body: z.infer<typeof AutomationTemplatePreviewBody>,
  ): Promise<ActivationPreview> {
    const p = requireUser(principal);
    return this.templates.preview(org.orgId, p.account.id, body);
  }

  @Post("activate")
  @SessionOnly()
  @OrgAction("automations.use")
  async activate(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZBody(AutomationTemplateActivateBodyDto) body: z.infer<typeof AutomationTemplateActivateBody>,
  ): Promise<{ task: Automation }> {
    const p = requireUser(principal);
    return {
      task: await this.templates.activate(
        org.orgId,
        p.account.id,
        { caller: { kind: "web" }, approvedBy: p.via === "session" ? "session" : "none" },
        body,
      ),
    };
  }
}

/**
 * A plugin automation's pending template update (spec 2026-12-18 §4.4): the diff against the
 * serving template, and apply / dismiss by the caller (its owner).
 */
@Controller("api/v1/orgs/:orgId/automations/:id/template-update")
export class AutomationTemplateUpdateController {
  constructor(
    @Inject(AutomationTemplatesService) private readonly templates: AutomationTemplatesService,
  ) {}

  @Get()
  @OrgAction("automations.use")
  async diff(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(AutomationParamsDto) params: z.infer<typeof AutomationParams>,
  ): Promise<AutomationTemplateDiff> {
    const p = requireUser(principal);
    return this.templates.updateDiff(org.orgId, p.account.id, params.id);
  }

  @Post()
  @HttpCode(200)
  @SessionOnly()
  @OrgAction("automations.use")
  async apply(
    @CurrentPrincipal() principal: Principal,
    @CurrentOrg() org: OrgContext,
    @ZParam(AutomationParamsDto) params: z.infer<typeof AutomationParams>,
    @ZBody(AutomationTemplateUpdateBodyDto) body: z.infer<typeof AutomationTemplateUpdateBody>,
  ): Promise<{ task: Automation }> {
    const p = requireUser(principal);
    return {
      task: await this.templates.applyUpdate(org.orgId, p.account.id, params.id, body, {
        caller: { kind: "web" },
        approvedBy: p.via === "session" ? "session" : "none",
      }),
    };
  }
}
