import { Inject, Injectable, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { builtinDisabled, normalizeStoredDefinition } from "../../agents/definition.js";
import { ComponentScopeService } from "../../catalog/component-scope.service.js";
import { PluginInstaller } from "../../catalog/plugin-install.js";
import { ApiError } from "../../errors.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { BUILTIN } from "../../tools/builtin-names.js";
import {
  ConnectorPathParams,
  ConnectorPreviewSchema,
  ConnectorUpdateSchema,
  GitPushPolicyBody,
} from "../../tools/connectors.schemas.js";
import {
  type ConnectorDetail,
  type ConnectorPreview,
  ConnectorsService,
} from "../../tools/connectors.service.js";
import { readOrgToolPolicy } from "../../tools/org-tool-policies.js";
import { defineOperation, type OperationContext } from "../operation.js";
import { PlatformOperations } from "../registry.js";
import {
  buildConnectorCredentialOps,
  CONNECT_SHOWN_TEXT,
  ConnectorId,
  detail,
  EXAMPLE_ID,
  summary,
} from "./connectors-credentials.ops.js";
import { precheckBy, viaAgent } from "./errors.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { roleOf } from "./role.js";
import { named, orElse } from "./summary.js";

export { CONNECT_SHOWN_TEXT };

const PAGE = 50;

/** `connectors.update`: the PATCH body without per-tool policies (ruling R4). */
const UpdateInput = z
  .object({ connectorId: ConnectorId })
  .extend(ConnectorUpdateSchema.omit({ tools: true }).shape)
  .strict();

/**
 * The install wizard prefilled with a previewed custom connector (`?kind=&endpoint=&name=`; the
 * wizard takes MCP's url and OpenAPI's specUrl), or the bare wizard for any other kind.
 */
function installWizardUrl(input: { connector: string; endpoint: unknown; name?: unknown }): string {
  const e = isRecord(input.endpoint) ? input.endpoint : {};
  let endpoint: unknown;
  if (input.connector === "mcp") endpoint = e.url;
  else if (input.connector === "openapi") endpoint = e.specUrl;
  if (typeof endpoint !== "string") return "/connectors/install";
  const q = new URLSearchParams({ kind: input.connector, endpoint });
  if (typeof input.name === "string") q.set("name", input.name);
  return `/connectors/install?${q.toString()}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A preview as the tool returns it: compact tool rows, no input schemas. */
const previewOf = (p: ConnectorPreview) => ({
  tools:
    p.tools?.map((t) => ({
      name: t.name,
      key: t.key,
      description: t.description,
      defaultPolicy: t.defaultPolicy,
      issue: t.issue,
    })) ?? null,
  issues: p.issues,
  authHints: p.authHints,
  operations: p.operations?.length ?? 0,
});

/** `connectors.set-git-push-policy`: the route's path param and body. */
const SetGitPushPolicyInput = z
  .object({ connectorId: ConnectorPathParams.shape.connectorId.max(100) })
  .extend(GitPushPolicyBody.shape)
  .strict();

/**
 * Connector operations of the `Platform` tool (spec §7; platform web parity spec §7.2): reads,
 * the kinds and a preview, creating a connector (custom or from a platform template), editing it,
 * credentials, the setup guide acknowledgement, deleting and refreshing. Credentials are person
 * fields (ruling R3): the model names them in `askPerson`, the person types them in a secure
 * input request, and the write gets them only through `personInputs`. Per-tool policies stay
 * on the web (ruling R4: the agent's own permissions).
 */
@Injectable()
export class ConnectorsOperations implements OnModuleInit {
  constructor(
    @Inject(PlatformOperations) private readonly registry: PlatformOperations,
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    @Inject(ComponentScopeService) private readonly components: ComponentScopeService,
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(KernelDb) private readonly kdb: KernelDb,
  ) {}

  /**
   * An agent's preview sends a request to the address the agent names, as its own WebFetch does,
   * so it follows the agent's effective WebFetch policy (#1519): the org's, and the agent's own
   * `disabledTools` and `toolPolicies` (its current version and the run's), the stricter of them.
   * Anything but `allow` refuses before the connector sends anything (a read cannot ask). A
   * person's preview on the web is not an agent's and stays as it is.
   */
  private async agentWebFetch(ctx: OperationContext): Promise<void> {
    const db = this.kdb.db;
    const { policy } = await readOrgToolPolicy(db, ctx.orgId, BUILTIN.WebFetch);
    if (policy !== "allow") {
      throw new ApiError(
        "connector.preview_web_fetch_off",
        policy === "deny"
          ? "Web fetching (WebFetch) is turned off for agents in this organization, so connectors.preview does not call the endpoint's server."
          : "Web fetching (WebFetch) needs a person's approval for agents in this organization, which connectors.preview cannot ask for, so it does not call the endpoint's server.",
      );
    }
    const runVersion =
      ctx.runId === null
        ? undefined
        : (
            await db
              .selectFrom("runs as r")
              .innerJoin("conversations as c", "c.id", "r.conversation_id")
              .select("r.agent_version")
              .where("r.id", "=", ctx.runId)
              .where("c.org_id", "=", ctx.orgId)
              .where("c.agent_id", "=", ctx.agentId)
              .executeTakeFirst()
          )?.agent_version;
    const versions = await db
      .selectFrom("agents as a")
      .innerJoin("agent_versions as v", "v.agent_id", "a.id")
      .select("v.definition")
      .where("a.id", "=", ctx.agentId)
      .where("a.org_id", "=", ctx.orgId)
      .where((eb) =>
        eb.or([
          eb("v.version", "=", eb.ref("a.current_version")),
          ...(runVersion === undefined ? [] : [eb("v.version", "=", runVersion)]),
        ]),
      )
      .execute();
    for (const { definition } of versions) {
      const def = normalizeStoredDefinition(definition);
      const own = (def.toolPolicies as Record<string, unknown> | undefined)?.[BUILTIN.WebFetch];
      if (builtinDisabled(def.disabledTools, BUILTIN.WebFetch) || own === "deny") {
        throw new ApiError(
          "connector.preview_web_fetch_off",
          "Web fetching (WebFetch) is turned off for this agent, so connectors.preview does not call the endpoint's server.",
        );
      }
      if (own === "ask") {
        throw new ApiError(
          "connector.preview_web_fetch_off",
          "Web fetching (WebFetch) needs a person's approval for this agent, which connectors.preview cannot ask for, so it does not call the endpoint's server.",
        );
      }
    }
  }

  /** The actor's org role (the guide routes take it), `forbidden` when not a member. */
  private async org(ctx: OperationContext) {
    const role = await roleOf(this.kdb.db, ctx.orgId, ctx.actorAccountId);
    if (role === null) throw new ApiError("forbidden", "Insufficient organization role");
    return { orgId: ctx.orgId, role };
  }

  /**
   * The setup guide of a connector made from a template, as `connectors.guide-ack` takes it (the
   * current guide's version and hash, and the drift since it was set up), or null without one.
   */
  private async guideOf(ctx: OperationContext, c: ConnectorDetail) {
    if (c.platformTemplateId === null) return null;
    const org = await this.org(ctx);
    const [states, current] = await Promise.all([
      this.connectors.guideStates(org, [c.id]),
      this.connectors.currentGuide(org, c.id).catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "catalog.guide_not_found") return null;
        throw e;
      }),
    ]);
    if (current === null) return null;
    return {
      guideId: current.guideId,
      version: current.version,
      hash: current.hash,
      drift: states.get(c.id)?.guideDrift ?? null,
    };
  }

  private connectorName(ctx: OperationContext, connectorId: string): Promise<string> {
    return orElse(
      async () =>
        named((await this.connectors.get(ctx.orgId, connectorId, ctx.actorAccountId)).name),
      connectorId,
    );
  }

  onModuleInit(): void {
    this.registry.register([
      defineOperation({
        id: "connectors.list",
        description:
          "List the org's connectors: name, protocol, endpoint, auth method and status, never credentials. Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { orgAction: "connectors.use" },
        mirrors: ["GET /api/v1/orgs/:orgId/connectors"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input, ctx) =>
          pageOf((await this.connectors.list(ctx.orgId)).map(summary), startOf(input.cursor), PAGE),
      }),
      defineOperation({
        id: "connectors.get",
        description:
          "Read one connector: its tools with their state and default policy, whether your credential for it is connected, and for one made from a template its setup guide (version, hash for connectors.guide-ack, and whether the guide changed since it was set up). Credentials are never returned: the person enters them in the secure input request of connectors.set-org-credential or connectors.set-my-credential.",
        input: z.object({ connectorId: ConnectorPathParams.shape.connectorId.max(100) }).strict(),
        example: { connectorId: "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60" },
        authz: { orgAction: "connectors.use" },
        mirrors: ["GET /api/v1/orgs/:orgId/connectors/:connectorId"],
        confirm: "read",
        errors: [
          { code: "connector.not_found", next: "Check the connector id with connectors.list." },
        ],
        run: async (input, ctx) => {
          const c = await this.connectors.get(ctx.orgId, input.connectorId, ctx.actorAccountId);
          return { connector: { ...detail(c), setupGuide: await this.guideOf(ctx, c) } };
        },
      }),
      defineOperation({
        id: "connectors.templates",
        description:
          "List the platform connector templates offered to this org, with whether each is on here: the templates connectors.add-from-template creates connectors from. Pages by 50: pass the returned next as params.cursor.",
        input: z.object({ cursor: Cursor.optional() }).strict(),
        example: {},
        authz: { orgAction: "catalog.read" },
        mirrors: ["GET /api/v1/orgs/:orgId/components"],
        // connector templates only, every plugin's
        omits: ["kind", "itemId"],
        extras: ["cursor"],
        confirm: "read",
        run: async (input, ctx) => {
          const all = await this.components.orgList(ctx.orgId, { kind: "connector_template" });
          const templates = all.map((t) => ({
            id: t.id,
            name: t.name,
            description: t.description,
            plugin: t.plugin,
            itemId: t.itemId,
            version: t.version,
            on: t.on,
            switchable: t.switchable,
            owner: t.owner,
            // where the template's setup guide is (catalog item and guide id), null without one
            guide: t.guide ?? null,
          }));
          return pageOf(templates, startOf(input.cursor), PAGE);
        },
      }),
      defineOperation({
        id: "connectors.delete",
        description:
          "Delete a connector of the org (org admins): its credentials are deleted too and agents that use it lose its tools.",
        input: z.object({ connectorId: ConnectorPathParams.shape.connectorId.max(100) }).strict(),
        example: { connectorId: "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60" },
        authz: { orgAction: "connectors.manage" },
        mirrors: ["DELETE /api/v1/orgs/:orgId/connectors/:connectorId"],
        confirm: "org",
        errors: [
          { code: "connector.not_found", next: "Check the connector id with connectors.list." },
        ],
        precheck: (i, ctx) =>
          precheckBy(() => this.connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId)),
        summary: async (i, ctx) => {
          const n = await this.connectorName(ctx, i.connectorId);
          return {
            zh: `删除连接器「${n}」及其全部凭据；使用它的智能体将失去其工具`,
            en: `Delete connector "${n}" and all its credentials; agents that use it lose its tools`,
          };
        },
        run: async (input, ctx) => {
          await this.connectors.remove(
            ctx.orgId,
            input.connectorId,
            ctx.actorAccountId,
            undefined,
            viaAgent("connectors.delete", ctx),
          );
          return { id: input.connectorId, deleted: true };
        },
      }),
      defineOperation({
        id: "connectors.refresh",
        description:
          "Fetch the connector's tool list again (org admins) and compare it with the stored one: new or changed tools wait for review on the connector's web page, vanished tools are switched off. Returns the connector and which tools were added, changed or removed. It calls the connector's server with the org's credential, or yours for a personal one.",
        input: z.object({ connectorId: ConnectorPathParams.shape.connectorId.max(100) }).strict(),
        example: { connectorId: "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60" },
        authz: { orgAction: "connectors.manage" },
        mirrors: ["POST /api/v1/orgs/:orgId/connectors/:connectorId/refresh"],
        confirm: "org",
        errors: [
          { code: "connector.not_found", next: "Check the connector id with connectors.list." },
          {
            code: "credential.missing",
            next: "Your credential for this connector is missing: set it with connectors.set-my-credential (the person enters it on the card; for an OAuth connector call connectors.connect, which shows the person a Connect button), then refresh again.",
          },
        ],
        precheck: (i, ctx) =>
          precheckBy(() => this.connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId)),
        summary: async (i, ctx) => {
          const n = await this.connectorName(ctx, i.connectorId);
          return {
            zh: `刷新连接器「${n}」的工具列表（会访问该连接器的服务）`,
            en: `Refresh the tool list of connector "${n}" (calls the connector's server)`,
          };
        },
        run: async (input, ctx) => {
          const r = await this.connectors.refresh(
            ctx.orgId,
            input.connectorId,
            ctx.actorAccountId,
            undefined,
            { auditDetail: viaAgent("connectors.refresh", ctx) },
          );
          return { connector: detail(r.connector), issues: r.issues, changes: r.changes };
        },
        handoff: (input, result) => {
          const c = (result as { changes?: { added?: unknown[]; changed?: unknown[] } } | null)
            ?.changes;
          if ((c?.added?.length ?? 0) + (c?.changed?.length ?? 0) === 0) return null;
          return {
            kind: "handoff",
            title: {
              zh: "审阅连接器新增或变更的工具",
              en: "Review the connector's new or changed tools",
            },
            target: { type: "link", url: `/connectors/${encodeURIComponent(input.connectorId)}` },
          };
        },
      }),
      defineOperation<z.infer<typeof SetGitPushPolicyInput>>({
        id: "connectors.set-git-push-policy",
        description:
          "Set the org's default for git pushes through a connector's credential in sandboxes (org admins): deny refuses every push, ask asks the person for each repository, allow pushes without asking. Through this tool it may only be tightened (allow to ask or deny, ask to deny); loosening needs a person on the connector's settings page. Only a connector that declares git hosts.",
        input: SetGitPushPolicyInput,
        example: { connectorId: "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60", policy: "deny" },
        authz: { orgAction: "connectors.manage" },
        mirrors: ["PUT /api/v1/orgs/:orgId/connectors/:connectorId/git-push-policy"],
        confirm: "org",
        errors: [
          { code: "connector.not_found", next: "Check the connector id with connectors.list." },
          {
            code: "connector.git_push_widen_not_allowed",
            next: {
              orgAdmin:
                "Loosen the git push policy yourself on the connector's settings page on the web.",
              member:
                "Ask an org admin to loosen the git push policy on the connector's settings page on the web.",
            },
          },
          {
            code: "validation_failed",
            next: "The connector declares no git hosts, so it has no git push policy; connectors.get shows gitPushPolicy null for such a connector.",
          },
        ],
        precheck: (i, ctx) =>
          precheckBy(() =>
            this.connectors.checkGitPushPolicy(ctx.orgId, i.connectorId, i.policy, true),
          ),
        summary: async (i, ctx) => {
          const n = await this.connectorName(ctx, i.connectorId);
          const zh = { allow: "允许", ask: "需审批", deny: "禁止" }[i.policy];
          return {
            zh: `把连接器「${n}」的 git 推送默认策略设为「${zh}」`,
            en: `Set the default git push policy of connector "${n}" to ${i.policy}`,
          };
        },
        run: async (input, ctx) => ({
          connector: detail(
            await this.connectors.setGitPushPolicy(
              ctx.orgId,
              input.connectorId,
              ctx.actorAccountId,
              input.policy,
              {
                auditDetail: viaAgent("connectors.set-git-push-policy", ctx),
                onlyNarrows: true,
              },
            ),
          ),
        }),
      }),
      defineOperation({
        id: "connectors.kinds",
        description:
          "List the connector kinds this org can create connectors of (org admins), each with the plugin providing it: the connector values connectors.preview takes. Empty when no connector extension is on in the org.",
        input: z.object({}).strict(),
        example: {},
        authz: { orgAction: "connectors.manage" },
        mirrors: ["GET /api/v1/orgs/:orgId/connectors/kinds"],
        confirm: "read",
        run: async (_input, ctx) => ({ kinds: await this.connectors.kinds(ctx.orgId) }),
      }),
      defineOperation({
        id: "connectors.preview",
        description:
          "Preview a custom connector (org admins): reads the endpoint's description (auth hints, operations) and, when it needs no credential (auth none or omitted), lists its tools with their default policy and issues. Writes nothing. No credential is passed here, so tools behind a credential come back as null (unknown until the connector is created). Calls the endpoint's server. A custom connector's endpoint decides where it sends requests, so only a person creates one, on the web: the result's card opens the install wizard with this endpoint for them to review. Calling the server is web access like WebFetch: refused when the org or this agent turns WebFetch off or has it ask.",
        input: ConnectorPreviewSchema.omit({ credential: true }).strict(),
        example: { connector: "mcp", endpoint: { url: "https://mcp.example.com/mcp" } },
        authz: { orgAction: "connectors.manage" },
        mirrors: ["POST /api/v1/orgs/:orgId/connectors/preview"],
        omits: ["credential"],
        withoutSecrets:
          "a read never asks the person: without the credential, tools behind it stay unknown until a person creates the connector on the web",
        confirm: "read",
        errors: [
          {
            code: "connector.kind_unavailable",
            next: "No enabled extension provides this connector kind here; list the kinds with connectors.kinds.",
          },
          {
            code: "catalog.custom_disabled",
            next: "The platform does not allow custom connectors; create one from a template (connectors.templates, connectors.add-from-template).",
          },
          {
            code: "connector.connect_failed",
            next: "The connector's server could not be reached or refused the credential or OAuth client (the error says which); check the endpoint with connectors.preview, then call again so the person enters the credential anew.",
          },
          {
            code: "connector.preview_web_fetch_off",
            next: {
              orgAdmin:
                "Do not retry: preview and create the connector yourself in the install wizard on the Connectors page on the web, or allow WebFetch for agents (the org's tool settings, or this agent's tools).",
              member:
                "Do not retry: ask an org admin to preview and create the connector on the Connectors page on the web.",
            },
          },
          {
            code: "validation_failed",
            next: "The error's details name the fields; correct the params (or have the person enter the credential again) and call again.",
          },
        ],
        run: async (input, ctx) => {
          await this.agentWebFetch(ctx);
          return previewOf(await this.connectors.preview(ctx.orgId, input, ctx.actorAccountId));
        },
        // creating it widens where the org's connectors send requests: a person's, in the wizard
        handoff: (input) => ({
          kind: "handoff",
          title: {
            zh: "在网页上审阅并创建该连接器",
            en: "Review and create the connector on the web",
          },
          target: { type: "link", url: installWizardUrl(input) },
        }),
      }),
      defineOperation<z.infer<typeof UpdateInput>>({
        id: "connectors.update",
        description:
          "Edit a connector (org admins): rename it, set or clear its own description (description; null clears it), switch it off or on (status), or use an org-credential connector that declares git hosts for git in sandboxes (useForGit; pushes are then the bot's). For a connector made from a connector template, endpoint changes the fields its template lets the org edit; through this tool only fields that keep the destination (headers): a change to any other field (the url, a base URL, ...) moves where the connector sends requests, which only a person does on the connector's web page. Credentials are not edited here (connectors.set-org-credential); per-tool state and default policies stay on the connector's web page.",
        input: UpdateInput,
        example: { connectorId: EXAMPLE_ID, name: "Docs (staging)" },
        authz: { orgAction: "connectors.manage" },
        mirrors: ["PATCH /api/v1/orgs/:orgId/connectors/:connectorId"],
        // per-tool policies decide what agents may call without asking (ruling R4)
        omits: ["tools"],
        confirm: "org",
        errors: [
          { code: "connector.not_found", next: "Check the connector id with connectors.list." },
          {
            code: "connector.destination_widening_not_allowed",
            next: {
              orgAdmin:
                "Moving where a connector sends requests needs a person: change the endpoint yourself on the connector's page on the web.",
              member: "Ask an org admin to change the connector's endpoint on its page on the web.",
            },
          },
          {
            code: "validation_failed",
            next: "The error's details name the fields; correct the params (or have the person enter the credential again) and call again.",
          },
        ],
        precheck: (i, ctx) =>
          precheckBy(async () => {
            await this.connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId);
            // the endpoint decides the destination: this tool may not move it (#1519)
            if (i.endpoint !== undefined) {
              await this.connectors.checkEndpointNarrows(ctx.orgId, i.connectorId, i.endpoint);
            }
          }),
        summary: async (i, ctx) => {
          const n = await this.connectorName(ctx, i.connectorId);
          const zh: string[] = [];
          const en: string[] = [];
          if (i.name !== undefined) {
            zh.push(`改名为「${named(i.name)}」`);
            en.push(`rename it to "${named(i.name)}"`);
          }
          if (i.status !== undefined) {
            zh.push(i.status === "active" ? "启用" : "停用");
            en.push(i.status === "active" ? "switch it on" : "switch it off");
          }
          if (i.description !== undefined) {
            const text = i.description?.trim() ?? "";
            zh.push(text === "" ? "清除说明" : `说明改为「${named(text)}」`);
            en.push(
              text === "" ? "clear its description" : `set its description to "${named(text)}"`,
            );
          }
          if (i.useForGit !== undefined) {
            zh.push(i.useForGit ? "用于沙箱中的 git" : "不再用于沙箱中的 git");
            en.push(i.useForGit ? "use it for git in sandboxes" : "stop using it for git");
          }
          if (i.endpoint !== undefined) {
            const fields = Object.keys(i.endpoint).map(named).join(", ");
            zh.push(`修改端点字段 ${fields}`);
            en.push(`change its endpoint fields ${fields}`);
          }
          return {
            zh: `修改连接器「${n}」：${zh.join("，") || "不改动"}`,
            en: `Edit connector "${n}": ${en.join(", ") || "no change"}`,
          };
        },
        run: async (input, ctx) => {
          const { connectorId, ...patch } = input;
          return {
            connector: detail(
              await this.connectors.update(
                ctx.orgId,
                connectorId,
                ctx.actorAccountId,
                patch,
                undefined,
                viaAgent("connectors.update", ctx),
                // only a person moves where a connector sends requests (#1519)
                true,
              ),
            ),
          };
        },
      }),
      ...buildConnectorCredentialOps({
        connectors: this.connectors,
        installer: this.installer,
        kdb: this.kdb,
        org: (ctx) => this.org(ctx),
        connectorName: (ctx, connectorId) => this.connectorName(ctx, connectorId),
      }),
    ]);
  }
}
