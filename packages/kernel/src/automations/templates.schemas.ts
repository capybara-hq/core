import { z } from "zod";
import { createZodDto } from "../infra/validation/create-zod-dto.js";
import type { RouteSchemas } from "../platform/route-schemas.js";
import { AutomationParams } from "./automations.schemas.js";

const Name = z.string().trim().min(1).max(64);
const Plugin = z.string().trim().min(1).max(214);
const Agent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new") }).strict(),
  z.object({ kind: z.literal("existing"), agentId: z.string().min(1).max(100) }).strict(),
]);

export const AutomationTemplatePreviewBody = z
  .object({ plugin: Plugin, name: Name, agent: Agent })
  .strict();

export const AutomationTemplateActivateBody = z
  .object({
    plugin: Plugin,
    name: Name,
    agent: Agent,
    previewHash: z.string().min(1).max(400),
    /** The browser's zone, used when the account has none (a cron template). */
    timeZone: z.string().min(1).max(100).optional(),
  })
  .strict();

export const AutomationTemplateUpdateBody = z
  .object({
    action: z.enum(["apply", "dismiss"]),
    hash: z.string().min(1).max(200),
    /** The browser's zone, used when a schedule replaces an event trigger and the account has none. */
    timeZone: z.string().min(1).max(100).optional(),
  })
  .strict();

export class AutomationTemplatePreviewBodyDto extends createZodDto(
  AutomationTemplatePreviewBody,
  "AutomationTemplatePreviewBody",
) {}
export class AutomationTemplateActivateBodyDto extends createZodDto(
  AutomationTemplateActivateBody,
  "AutomationTemplateActivateBody",
) {}

export class AutomationTemplateUpdateBodyDto extends createZodDto(
  AutomationTemplateUpdateBody,
  "AutomationTemplateUpdateBody",
) {}

export const AUTOMATION_TEMPLATE_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/orgs/:orgId/automations/templates" },
  {
    route: "POST /api/v1/orgs/:orgId/automations/templates/preview",
    body: AutomationTemplatePreviewBody,
  },
  {
    route: "POST /api/v1/orgs/:orgId/automations/templates/activate",
    body: AutomationTemplateActivateBody,
  },
  { route: "GET /api/v1/orgs/:orgId/automations/:id/template-update", params: AutomationParams },
  {
    route: "POST /api/v1/orgs/:orgId/automations/:id/template-update",
    params: AutomationParams,
    body: AutomationTemplateUpdateBody,
  },
];
