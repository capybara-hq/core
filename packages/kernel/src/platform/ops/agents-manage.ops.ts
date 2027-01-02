import { ToolError } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { AgentView } from "../../agents/agent-lookup.js";
import {
  AgentCreateDefinition,
  AgentFromTemplateBody,
  AgentFromTemplatePreviewBody,
  AgentPathParams,
  PendingConnectorBindBody,
  PendingConnectorParams,
} from "../../agents/agents.schemas.js";
import type { AgentsService } from "../../agents/agents.service.js";
import { isDirect } from "../../agents/direct.js";
import type { AgentsFromTemplate } from "../../agents/from-template.service.js";
import type { OrgAgentTemplates } from "../../agents/org-templates.js";
import type { PendingConnectorsService } from "../../agents/pending-connectors.service.js";
import type { ReadinessService } from "../../agents/readiness.service.js";
import type { CatalogRequestsService } from "../../catalog/requests.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { rootConversationOf } from "../../runtime/subagents/child.js";
import type { ConnectorsService } from "../../tools/connectors.service.js";
import {
  type ConfirmClass,
  defineOperation,
  type OperationContext,
  type PlatformOperation,
  type PrecheckResult,
} from "../operation.js";
import { precheckBy, viaAgent } from "./errors.js";
import { named, orElse } from "./summary.js";

export const AgentId = AgentPathParams.shape.agentId.max(100);
/** The request's definition (create form): the operations tighten its fields, never redeclare them. */
export const Def = AgentCreateDefinition.shape;
/** Every string the model sends is bounded (the route's tool refs and model strings are not). */
export const Short = z.string().min(1).max(200);

export const Model = Def.model.extend({ provider: Short, model: Short }).strict();

export const WEB_ONLY =
  "Agents created with the Platform tool are private, and no agent's visibility can be changed with it; sharing an agent with the org or with members is done on the agents page of the web app.";

export const brief = (a: AgentView) => ({
  id: a.id,
  name: a.definition.name,
  description: a.profile.description,
  visibility: a.visibility,
  ownerAccountId: a.ownerAccountId,
  currentVersion: a.currentVersion,
  model: a.definition.model,
  createdFromTemplate: a.createdFrom?.templateId ?? null,
  updatedAt: a.updatedAt,
});

export interface AgentManageOpsDeps {
  agents: AgentsService;
  fromTemplate: AgentsFromTemplate;
  orgTemplates: OrgAgentTemplates;
  pending: PendingConnectorsService;
  requests: CatalogRequestsService;
  connectors: ConnectorsService;
  readiness: ReadinessService;
  kdb: KernelDb;
  editCheck: (
    agentId: string,
    ctx: OperationContext,
  ) => Promise<PrecheckResult & { agent?: AgentView }>;
  agentName: (ctx: OperationContext, agentId: string) => Promise<string>;
  updateClass: (
    agentId: string,
    toolPolicies: Record<string, string> | undefined,
    ctx: OperationContext,
  ) => Promise<ConfirmClass>;
}

/** Template instantiation, deletion, versions, pending connector binding, and readiness operations. */
export function buildAgentManageOperations(deps: AgentManageOpsDeps): PlatformOperation[] {
  return [
    defineOperation({
      id: "agents.preview-from-template",
      description:
        "Preview creating an agent from an agent template: what carries over, what is pending (connectors the org has not set up) or unavailable, the model that would be used, and a previewHash. Each skill the template names is carried when the org has it and unavailable otherwise; the new agent has every skill on in the org except those the template's disallowedSkills turns off. agents.create-from-template needs that hash.",
      input: AgentFromTemplatePreviewBody,
      example: { templateId: "5d0c7a52-3a0e-4f0a-bd0a-0f8c3d2a9e10" },
      authz: { orgAction: "agents.create" },
      mirrors: ["POST /api/v1/orgs/:orgId/agents/from-template/preview"],
      confirm: "read",
      run: async (input, ctx) => deps.fromTemplate.preview(ctx.orgId, input.templateId),
    }),
    defineOperation({
      id: "agents.create-from-template",
      description:
        "Create a private agent from an agent template, with the previewHash of agents.preview-from-template; a changed template or org makes the hash stale and the preview must be redone. Connectors the template needs that the org lacks become pending entries and a setup request goes to the org admins.",
      input: AgentFromTemplateBody.pick({
        templateId: true,
        name: true,
        previewHash: true,
        visibility: true,
      })
        // the model with bounded strings (the route's are not)
        .extend({ model: Model.optional() })
        .strict(),
      example: {
        templateId: "5d0c7a52-3a0e-4f0a-bd0a-0f8c3d2a9e10",
        name: "My triage agent",
        previewHash: `${"0".repeat(64)}.${"0".repeat(16)}`,
      },
      authz: { orgAction: "agents.create" },
      mirrors: ["POST /api/v1/orgs/:orgId/agents/from-template"],
      // a members agent and its avatar are set on the web
      omits: ["members", "avatar"],
      confirm: "personal",
      errors: [
        {
          code: "agent.template_preview_stale",
          next: "Call agents.preview-from-template again and use its new previewHash.",
        },
        {
          code: "component.not_found",
          next: "Check the template id with agent-templates.list; this org cannot use that template.",
        },
        {
          code: "agent.model_unavailable",
          next: {
            superAdmin:
              "No model is set up: configure a model provider in the admin console, then call again.",
            orgAdmin:
              "No model is available in this deployment; ask the super admin to set one up.",
            member: "No model is available in this deployment; ask an org admin.",
          },
        },
        {
          code: "agent.visibility_web_only",
          next: "Leave visibility out (the agent is private), and share it on the agents page of the web app.",
        },
      ],
      precheck: async (i, ctx) => {
        if (i.visibility !== undefined && i.visibility !== "private") {
          return { ok: false, code: "agent.visibility_web_only", message: WEB_ONLY };
        }
        return precheckBy(() =>
          deps.fromTemplate.check(ctx.orgId, {
            templateId: i.templateId,
            previewHash: i.previewHash,
            ...(i.model !== undefined && { model: i.model }),
          }),
        );
      },
      summary: async (i, ctx) => {
        const t = named(
          await orElse(
            async () => (await deps.orgTemplates.detail(ctx.orgId, i.templateId)).name,
            i.templateId,
          ),
        );
        return {
          zh: `从模板「${t}」新建私有智能体「${named(i.name)}」`,
          en: `Create private agent "${named(i.name)}" from template "${t}"`,
        };
      },
      run: async (input, ctx) => {
        if (input.visibility !== undefined && input.visibility !== "private") {
          throw new ToolError(WEB_ONLY);
        }
        return deps.fromTemplate.create(
          ctx.orgId,
          ctx.actorAccountId,
          {
            templateId: input.templateId,
            name: input.name,
            previewHash: input.previewHash,
            visibility: "private",
            ...(input.model !== undefined && { model: input.model }),
          },
          undefined,
          viaAgent("agents.create-from-template", ctx),
        );
      },
    }),
    defineOperation({
      id: "agents.delete",
      description:
        "Delete an agent you may edit: your own, and as an org admin any agent of the org. Its conversations stay readable but it can no longer be used, its eval runs stop and its pending skill changes are cancelled. The agent you are running as cannot be deleted.",
      input: z.object({ agentId: AgentId }).strict(),
      example: { agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77" },
      authz: { orgAction: "agents.create" },
      mirrors: ["DELETE /api/v1/orgs/:orgId/agents/:agentId"],
      confirm: "personal",
      // destructive: asked every time and never remembered, a shared agent as an org write
      rememberable: false,
      confirmFor: (i, ctx) => deps.updateClass(i.agentId, undefined, ctx),
      errors: [
        {
          code: "agent.not_found",
          next: "Check the agent id with agents.list; you can only delete agents you own, and org admins any agent of the org.",
        },
        {
          code: "forbidden",
          next: {
            orgAdmin: "Only the agent's owner or an org admin can delete it.",
            member: "Only the agent's owner or an org admin can delete it; ask one of them.",
          },
        },
        {
          code: "agent.delete_current",
          next: "This is the agent you are running as: ask the person to delete it on the agents page of the web app, or delete a different agent.",
        },
      ],
      precheck: async (i, ctx) => {
        // the run's agent is the root conversation's: a sub-agent runs under its parent's agent
        const rootId = await rootConversationOf(deps.kdb.db, ctx.conversationId);
        const root = await deps.kdb.db
          .selectFrom("conversations")
          .select("agent_id")
          .where("id", "=", rootId)
          .where("org_id", "=", ctx.orgId)
          .executeTakeFirst();
        if (
          (i.agentId === ctx.agentId || i.agentId === root?.agent_id) &&
          !(await isDirect(deps.kdb.db, ctx.orgId, i.agentId))
        ) {
          return {
            ok: false,
            code: "agent.delete_current",
            message: "The agent you are running as cannot be deleted from here.",
          };
        }
        const { agent: _a, ...check } = await deps.editCheck(i.agentId, ctx);
        return check;
      },
      summary: async (i, ctx) => {
        const a = await orElse(
          () => deps.agents.get(ctx.orgId, i.agentId, ctx.actorAccountId),
          null,
        );
        const n = named(a?.definition.name ?? i.agentId);
        return a?.visibility === "private"
          ? { zh: `删除私有智能体「${n}」`, en: `Delete private agent "${n}"` }
          : { zh: `删除共享智能体「${n}」`, en: `Delete shared agent "${n}"` };
      },
      run: async (input, ctx) => {
        await deps.agents.softDelete(
          ctx.orgId,
          input.agentId,
          ctx.actorAccountId,
          undefined,
          viaAgent("agents.delete", ctx),
        );
        return { id: input.agentId, deleted: true };
      },
    }),
    defineOperation({
      id: "agents.versions",
      description:
        "List the versions of an agent you can see, newest first: the version number, who saved it and when. Read the definition of the current one with agents.get.",
      input: z.object({ agentId: AgentId }).strict(),
      example: { agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77" },
      authz: { orgAction: "agents.use" },
      mirrors: ["GET /api/v1/orgs/:orgId/agents/:agentId/versions"],
      confirm: "read",
      errors: [
        {
          code: "agent.not_found",
          next: "Check the agent id with agents.list; only agents you can see can be read.",
        },
      ],
      run: async (input, ctx) => {
        await deps.agents.get(ctx.orgId, input.agentId, ctx.actorAccountId);
        return { versions: await deps.agents.listVersions(input.agentId) };
      },
    }),
    defineOperation({
      id: "agents.bind-connector",
      description:
        "Bind one of the org's connectors to a pending connector of an agent (an agent created from a template waits for connectors the org lacked): the agent gets a new version with that connector's tools and the entry is gone. Needs the owner or an org admin; the connector must match the entry's template or protocol and have its tools synced. Read the pending entries from agents.get.",
      input: z
        .object({
          agentId: AgentId,
          key: PendingConnectorParams.shape.key.max(200),
          connectorId: PendingConnectorBindBody.shape.connectorId,
        })
        .strict(),
      example: {
        agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77",
        key: "crm",
        connectorId: "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60",
      },
      authz: { orgAction: "agents.create" },
      mirrors: ["POST /api/v1/orgs/:orgId/agents/:agentId/pending-connectors/:key/bind"],
      confirm: "personal",
      confirmFor: (i, ctx) => deps.updateClass(i.agentId, undefined, ctx),
      errors: [
        {
          code: "agent.pending_connector_not_found",
          next: "The agent has no pending connector with this key; read its pending entries with agents.get.",
        },
        {
          code: "agent.pending_connector_mismatch",
          next: "That connector does not fit the entry (another template or protocol, no tools synced yet, or none of the entry's tools); pick another with connectors.list, or ask an org admin to set one up.",
        },
        { code: "connector.not_found", next: "Check the connector id with connectors.list." },
        {
          code: "agent.not_found",
          next: "Check the agent id with agents.list; only the owner or an org admin can bind.",
        },
      ],
      precheck: async (i, ctx) => {
        const { agent: _a, ...found } = await deps.editCheck(i.agentId, ctx);
        if (!found.ok) return found;
        return precheckBy(() => deps.connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId));
      },
      summary: async (i, ctx) => {
        const agent = await deps.agentName(ctx, i.agentId);
        const c = named(
          await orElse(
            async () =>
              (await deps.connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId)).name,
            i.connectorId,
          ),
        );
        return {
          zh: `把连接器「${c}」绑定到智能体「${agent}」的待配置连接器「${named(i.key)}」，智能体将获得新版本`,
          en: `Bind connector "${c}" to pending connector "${named(i.key)}" of agent "${agent}"; the agent gets a new version`,
        };
      },
      run: async (input, ctx) => {
        const r = await deps.pending.bind(
          ctx.orgId,
          input.agentId,
          input.key,
          input.connectorId,
          ctx.actorAccountId,
          undefined,
          viaAgent("agents.bind-connector", ctx),
        );
        return {
          agent: brief(r.agent),
          currentVersion: r.agent.currentVersion,
          dropped: r.dropped,
        };
      },
    }),
    defineOperation({
      id: "agents.request-connector-setup",
      description:
        "Send the org admins a request to set up the connectors an agent is still waiting for (the owner or an org admin may). If a request is already pending it is returned instead of a second one. This only asks: the admins decide on the web.",
      input: z.object({ agentId: AgentId }).strict(),
      example: { agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77" },
      authz: { orgAction: "agents.create" },
      mirrors: ["POST /api/v1/orgs/:orgId/agents/:agentId/pending-connectors/request"],
      confirm: "personal",
      errors: [
        {
          code: "agent.no_pending_connectors",
          next: "The agent waits for no connectors; nothing to request.",
        },
        {
          code: "agent.not_found",
          next: "Check the agent id with agents.list; only the owner or an org admin can request.",
        },
      ],
      precheck: async (i, ctx) => {
        const { agent, ...check } = await deps.editCheck(i.agentId, ctx);
        if (!check.ok || agent === undefined) return check;
        return (agent.definition.pendingConnectors ?? []).length === 0
          ? {
              ok: false,
              code: "agent.no_pending_connectors",
              message: "The agent has no connectors waiting to be configured",
            }
          : { ok: true };
      },
      summary: async (i, ctx) => {
        const n = await deps.agentName(ctx, i.agentId);
        return {
          zh: `请求组织管理员为智能体「${n}」配置所缺的连接器`,
          en: `Ask the org admins to set up the connectors agent "${n}" is waiting for`,
        };
      },
      run: async (input, ctx) => {
        const r = await deps.pending.reopen(
          ctx.orgId,
          input.agentId,
          ctx.actorAccountId,
          undefined,
          viaAgent("agents.request-connector-setup", ctx),
        );
        return { created: r.created, request: await deps.requests.view(r.id) };
      },
      noHandoff:
        "The asker is not the one who decides: the request lands in the org admins' inbox, and the admins are told there.",
    }),
    defineOperation({
      id: "agents.connector-setup-status",
      description:
        "Read the latest connector setup request of an agent, whatever its status (pending, approved, cancelled), or null when none was sent. Only the agent's owner or an org admin may read it.",
      input: z.object({ agentId: AgentId }).strict(),
      example: { agentId: "7c1a5b0e-9a53-4c6b-8d64-2f5a1b0c3e77" },
      authz: { orgAction: "agents.use" },
      mirrors: ["GET /api/v1/orgs/:orgId/agents/:agentId/pending-connectors/request"],
      confirm: "read",
      errors: [
        {
          code: "agent.not_found",
          next: "Check the agent id with agents.list.",
        },
        {
          code: "forbidden",
          next: {
            orgAdmin: "Only the agent's owner or an org admin can read its setup request.",
            member:
              "Only the agent's owner or an org admin can read its setup request; ask one of them.",
          },
        },
      ],
      run: async (input, ctx) => {
        const id = await deps.pending.latestRequest(ctx.orgId, input.agentId, ctx.actorAccountId);
        return { request: id === null ? null : await deps.requests.view(id) };
      },
    }),
    defineOperation({
      id: "agents.readiness",
      description:
        "Whether the org can run agents: modelProvider is ready when the org has a chat model an agent can pick (the list agents.create chooses from); no_models when the existing providers give no chat model or are paused (unusableProviders names each provider and its reason: list_failed with errorKind, e.g. auth for a rejected key, no_chat_models, or platform_paused when the platform administrator turned it off; orgCanFix says whether an org admin can fix it on Settings > Models, else only the super admin can on the admin Models page); org_fixable when no provider is on but an org admin can make one available on Settings > Models (orgFixableProviders names each provider and its reason: not_enabled, switch it on; needs_config, fill the org's config; needsOrgConfig says whether it also needs the org's own config, such as an API key the platform left empty); none when only the super admin can help; how many agents you can see, and the optional setup steps visible to your role. checklistDismissed is your own preference in this org.",
      input: z.object({}).strict(),
      example: {},
      authz: { orgAction: "org.read" },
      mirrors: ["GET /api/v1/orgs/:orgId/readiness"],
      confirm: "read",
      run: (_input, ctx) => deps.readiness.get(ctx.orgId, ctx.actorAccountId),
    }),
  ];
}
