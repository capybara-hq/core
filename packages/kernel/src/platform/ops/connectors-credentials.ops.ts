import type { ConnectorTemplateFile } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { connectorTemplateState } from "../../catalog/component-state.js";
import {
  CatalogConnectorInput,
  ConnectorTemplatePathParams,
  OrgTemplateConnectorSchema,
} from "../../catalog/org-catalog.schemas.js";
import type { PluginInstaller } from "../../catalog/plugin-install.js";
import { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { OrgRole } from "../../orgs/roles.js";
import { ConnectorGuideAckSchema, ConnectorPathParams } from "../../tools/connectors.schemas.js";
import {
  type ConnectorDetail,
  type ConnectorSummary,
  type ConnectorsService,
  destinationWideningRefused,
} from "../../tools/connectors.service.js";
import type { ConnectorAuth } from "../../tools/credentials.js";
import { templateEndpointMoves } from "../../tools/editable-endpoint.js";
import { publicEndpoint } from "../../tools/endpoint.js";
import {
  clientProblem,
  connectorCredential,
  connectorPersonFields,
  headersWebOnly,
} from "../connector-person-fields.js";
import {
  defineOperation,
  type OperationContext,
  type PlatformOperation,
  type PrecheckResult,
} from "../operation.js";
import { type PersonFieldTarget, personFieldParams } from "../person-fields.js";
import { precheckBy, viaAgent } from "./errors.js";
import { withPersonInputs } from "./person-inputs.js";
import { named } from "./summary.js";

/** The result text of `connectors.connect` (platform web parity spec §4.4); model-visible English. */
export const CONNECT_SHOWN_TEXT =
  "The person was shown a Connect button; check connectors.get for the connection state.";

export const ConnectorId = ConnectorPathParams.shape.connectorId.max(100);
export const EXAMPLE_ID = "5d2e8f1a-0b3c-4d5e-8f9a-1b2c3d4e5f60";

/** The OAuth client id of a connector (the client secret is a person field, ruling R3). */
const ClientParam = z
  .object({ clientId: z.string().min(1).max(500) })
  .strict()
  .describe(
    "The OAuth client registered at the authorization server (oauth_client, or oauth_code with client manual): its id; the person enters the client secret in a secure input request.",
  );

/** `connectors.add-from-template`: the route's name and its `config` flattened, no secrets. */
const FromTemplateInput = z
  .object({
    templateId: ConnectorTemplatePathParams.shape.templateId.max(100),
    name: OrgTemplateConnectorSchema.shape.name,
    slug: CatalogConnectorInput.shape.slug,
    endpoint: CatalogConnectorInput.shape.endpoint,
    client: ClientParam.optional(),
    askPerson: personFieldParams.askPerson,
  })
  .strict();

/** The card's word for what the person enters: the OAuth client, or whose credential it is. */
const ownershipOf = (auth: ConnectorAuth) => {
  if (auth.type === "oauth_client" || auth.type === "oauth_code") {
    return { zh: "OAuth 客户端", en: "OAuth client" };
  }
  return auth.type !== "none" && auth.ownership === "personal"
    ? { zh: "个人凭据", en: "personal" }
    : { zh: "组织凭据", en: "org" };
};

/** The card target of a connector's credential ("Connector GitHub (org)"). */
const connectorTarget = (name: string, auth: ConnectorAuth): PersonFieldTarget["target"] => {
  const o = ownershipOf(auth);
  return { zh: `连接器「${named(name)}」（${o.zh}）`, en: `Connector ${named(name)} (${o.en})` };
};

/** The person fields named on a card summary: the plan's (`personAsk`), else none. */
const entersText = (ctx: Pick<OperationContext, "personAsk">) => {
  const ask = ctx.personAsk ?? [];
  return ask.length === 0
    ? { zh: "", en: "" }
    : { zh: `；由本人填写 ${ask.join("、")}`, en: `; the person enters ${ask.join(", ")}` };
};

/** The refusal of a credential the card cannot ask for (custom headers; ruling R1's code). */
const webOnly = (message: string | null): PrecheckResult =>
  message === null ? { ok: true } : { ok: false, code: "platform.secret_record_web_only", message };

/**
 * A connector without anything secret: the auth method and who holds the credential (the org or
 * each person), never the auth preset's fields or a credential. The endpoint is always the public
 * one (origin only, header names only), as the route shows readers without `connectors.manage`,
 * whatever the actor's role: the result enters a log other people read.
 */
export const summary = (c: ConnectorSummary) => ({
  id: c.id,
  slug: c.slug,
  name: c.name,
  connector: c.connector,
  endpoint: publicEndpoint(c.endpoint),
  auth: {
    type: c.auth.type,
    ownership: "ownership" in c.auth ? (c.auth.ownership ?? null) : null,
  },
  status: c.status,
  // needs_config: an org admin must configure it before it can be used (it is never called)
  setup: c.setup,
  platformTemplateId: c.platformTemplateId,
  description: c.description,
  updatedAt: c.updatedAt,
});

/** A connector's detail: its tools (name, description, state, default policy) and your credential state. */
export const detail = (c: ConnectorDetail) => ({
  ...summary(c),
  // the org's default for git pushes through its credential, when it serves git hosts
  gitPushPolicy: c.git !== null ? c.gitPushPolicy : null,
  credential: c.credential,
  tools: c.tools.map((t) => ({
    name: t.name,
    description: t.description,
    status: t.status,
    defaultPolicy: t.defaultPolicy,
    missing: t.missing,
    pendingReview: t.pending !== null,
  })),
});

export interface ConnectorCredentialOpsDeps {
  connectors: ConnectorsService;
  installer: PluginInstaller;
  kdb: KernelDb;
  org: (ctx: OperationContext) => Promise<{ orgId: string; role: OrgRole }>;
  connectorName: (ctx: OperationContext, connectorId: string) => Promise<string>;
}

/** A platform connector template on in the org: its card name and auth method. */
async function readTemplate(kdb: KernelDb, orgId: string, templateId: string) {
  // a platform template id is a uuid (the route's service checks the same before reading)
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(templateId);
  const state = uuid ? await connectorTemplateState(kdb.db, orgId, templateId) : "absent";
  if (state === "absent") {
    throw new ApiError(
      "component.not_found",
      "The connector template does not exist or is not available in this organization",
    );
  }
  const row = await kdb.db
    .selectFrom("platform_connector_templates")
    .select("file")
    .where("id", "=", templateId)
    .executeTakeFirstOrThrow();
  const file = row.file as ConnectorTemplateFile;
  return {
    name: file.displayName?.en ?? templateId,
    zh: file.displayName?.zh ?? templateId,
    auth: file.template.auth as unknown as ConnectorAuth,
    endpoint: file.template.endpoint,
    editableEndpoint: file.template.editableEndpoint ?? [],
  };
}

/**
 * Credential, OAuth connect, template creation, and setup-guide operations of the `Platform`
 * tool's `connectors` domain.
 */
export function buildConnectorCredentialOps(deps: ConnectorCredentialOpsDeps): PlatformOperation[] {
  const { connectors, installer, kdb, org, connectorName } = deps;
  const template = (orgId: string, templateId: string) => readTemplate(kdb, orgId, templateId);

  return [
    defineOperation({
      id: "connectors.set-org-credential",
      description:
        "Replace the org's credential of an org-credential connector (org admins): the person enters it in a secure input request (bearer and api_key: credential.token; basic: credential.username and credential.password). For an OAuth connector it replaces the OAuth client: pass its id in client, the person enters client.clientSecret. Every field of the credential is asked. Custom header credentials are entered by a person in the connector's settings in the web app.",
      input: z
        .object({
          connectorId: ConnectorId,
          client: ClientParam.optional(),
          askPerson: personFieldParams.askPerson,
        })
        .strict(),
      example: { connectorId: EXAMPLE_ID, askPerson: ["credential.token"] },
      authz: { orgAction: "connectors.manage" },
      mirrors: ["PUT /api/v1/orgs/:orgId/connectors/:connectorId/credentials/org"],
      extras: ["client", "askPerson"],
      confirm: "org",
      errors: [
        { code: "connector.not_found", next: "Check the connector id with connectors.list." },
        {
          code: "connector.connect_failed",
          next: "The connector's server could not be reached or refused the credential or OAuth client (the error says which); check the endpoint with connectors.preview, then call again so the person enters the credential anew.",
        },
        {
          code: "validation_failed",
          next: "The error's details name the fields; correct the params (or have the person enter the credential again) and call again.",
        },
        {
          code: "platform.secret_record_web_only",
          next: "Tell the person to enter the credential on the connector's web page (Connectors).",
        },
      ],
      precheck: async (i, ctx) => {
        const c = await connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId);
        const refuse = (message: string): PrecheckResult => ({
          ok: false,
          code: "validation_failed",
          message,
        });
        const a = c.auth;
        if (a.type === "none") return refuse("This connector uses no credential");
        if (a.type === "oauth_code" && a.client !== "manual") {
          return refuse(
            "The OAuth client of this connector was registered automatically and cannot be replaced",
          );
        }
        const client = clientProblem(a, i.client, `Connector ${named(c.name)}`);
        if (client !== null) return refuse(client);
        if (a.type !== "oauth_code" && a.type !== "oauth_client" && a.ownership === "personal") {
          return refuse(
            "This connector uses each member's own credential, not an org one; each person sets theirs with connectors.set-my-credential",
          );
        }
        return webOnly(headersWebOnly(a, `Connector ${named(c.name)}`));
      },
      personFields: async (i, ctx) => {
        const c = await connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId);
        return {
          target: connectorTarget(c.name, c.auth),
          fields: connectorPersonFields(c.auth, new Set()),
        };
      },
      summary: async (i, ctx) => {
        const n = await connectorName(ctx, i.connectorId);
        const e = entersText(ctx);
        return {
          zh: `替换连接器「${n}」的组织凭据${e.zh}`,
          en: `Replace the org credential of connector "${n}"${e.en}`,
        };
      },
      run: async (input, ctx) => {
        const c = await connectors.get(ctx.orgId, input.connectorId, ctx.actorAccountId);
        await withPersonInputs("connectors.set-org-credential", ctx, (entered, auditDetail) =>
          connectors.setCredential(
            ctx.orgId,
            input.connectorId,
            ctx.actorAccountId,
            "org",
            connectorCredential(c.auth, entered, input.client?.clientId),
            undefined,
            auditDetail,
          ),
        );
        return {
          connector: detail(await connectors.get(ctx.orgId, input.connectorId, ctx.actorAccountId)),
        };
      },
    }),
    defineOperation({
      id: "connectors.set-my-credential",
      description:
        "Set your own credential for a connector that uses each member's own credential: the person enters it in a secure input request (bearer and api_key: credential.token; basic: credential.username and credential.password). An OAuth connector is connected with connectors.connect instead (it shows the person a Connect button). Every field of the credential is asked.",
      input: z
        .object({ connectorId: ConnectorId, askPerson: personFieldParams.askPerson })
        .strict(),
      example: { connectorId: EXAMPLE_ID, askPerson: ["credential.token"] },
      authz: { orgAction: "connectors.use" },
      mirrors: ["PUT /api/v1/orgs/:orgId/connectors/:connectorId/credentials/me"],
      extras: ["askPerson"],
      confirm: "personal",
      rememberable: false,
      errors: [
        { code: "connector.not_found", next: "Check the connector id with connectors.list." },
        {
          code: "validation_failed",
          next: "The error's details name the fields; correct the params (or have the person enter the credential again) and call again.",
        },
        {
          code: "platform.secret_record_web_only",
          next: "Tell the person to enter the credential on the connector's web page (Connectors).",
        },
      ],
      precheck: async (i, ctx) => {
        const c = await connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId);
        if (c.auth.type === "none" || c.auth.ownership === "org") {
          return {
            ok: false,
            code: "validation_failed",
            message:
              c.auth.type === "none"
                ? "This connector uses no credential"
                : "This connector uses one org credential, not each member's own; an org admin sets it with connectors.set-org-credential",
          };
        }
        if (c.auth.type === "oauth_code") {
          return {
            ok: false,
            code: "validation_failed",
            message:
              "This connector connects each person's account through OAuth: call connectors.connect, which shows the person a Connect button",
          };
        }
        return webOnly(headersWebOnly(c.auth, `Connector ${named(c.name)}`));
      },
      personFields: async (i, ctx) => {
        const c = await connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId);
        return {
          target: connectorTarget(c.name, c.auth),
          fields: connectorPersonFields(c.auth, new Set()),
        };
      },
      summary: async (i, ctx) => {
        const n = await connectorName(ctx, i.connectorId);
        const e = entersText(ctx);
        return {
          zh: `设置你在连接器「${n}」上的个人凭据${e.zh}`,
          en: `Set your own credential for connector "${n}"${e.en}`,
        };
      },
      run: async (input, ctx) => {
        const c = await connectors.get(ctx.orgId, input.connectorId, ctx.actorAccountId);
        await withPersonInputs("connectors.set-my-credential", ctx, (entered, auditDetail) =>
          connectors.setCredential(
            ctx.orgId,
            input.connectorId,
            ctx.actorAccountId,
            "personal",
            connectorCredential(c.auth, entered, undefined),
            undefined,
            auditDetail,
          ),
        );
        return {
          connector: detail(await connectors.get(ctx.orgId, input.connectorId, ctx.actorAccountId)),
        };
      },
    }),
    defineOperation({
      id: "connectors.connect",
      description:
        "Connect your own account to an OAuth connector (oauth_code, each member's own account): shows the person a Connect button in the conversation; the authorization runs in their browser, never through the tool. Starts nothing by itself and returns the connector's current connection state; call connectors.get afterwards to see whether the person connected.",
      input: z.object({ connectorId: ConnectorId }).strict(),
      example: { connectorId: EXAMPLE_ID },
      authz: { orgAction: "connectors.use" },
      mirrors: ["POST /api/v1/orgs/:orgId/connectors/:connectorId/connect"],
      // the web card starts the flow from the person's session and returns to the conversation;
      // `handoff` is a shell's browser handoff; the Platform card starts the flow in the person's
      // web session
      omits: ["returnTo", "handoff"],
      confirm: "read",
      errors: [
        { code: "connector.not_found", next: "Check the connector id with connectors.list." },
        {
          code: "validation_failed",
          next: "Only an active OAuth authorization-code connector is connected this way: a token connector takes connectors.set-my-credential, a disabled one needs an org admin to enable it.",
        },
      ],
      // nothing is written: the route's start (state, PKCE, the browser binding cookie) stays
      // in the person's browser, through the web card
      run: async (input, ctx) => {
        const c = await connectors.get(ctx.orgId, input.connectorId, ctx.actorAccountId);
        // the checks the route's start makes, so no Connect button is shown for nothing (a read
        // runs without a card, so these are the run's own refusals rather than a precheck)
        if (c.auth.type !== "oauth_code") {
          throw new ApiError("validation_failed", "Request validation failed", [
            {
              path: "auth",
              message: "Only OAuth authorization-code connectors are connected this way",
            },
          ]);
        }
        if (c.status !== "active") {
          throw new ApiError("validation_failed", "Request validation failed", [
            {
              path: "status",
              message: "The connector is disabled; ask an administrator to enable it",
            },
          ]);
        }
        return {
          connector: { ...summary(c), credential: c.credential },
          next: CONNECT_SHOWN_TEXT,
        };
      },
      handoff: (input, result) => {
        const name = (result as { connector?: { name?: unknown } } | null)?.connector?.name;
        const n = typeof name === "string" ? named(name) : input.connectorId;
        return {
          kind: "handoff",
          title: { zh: `连接「${n}」`, en: `Connect ${n}` },
          target: { type: "connect", connectorId: input.connectorId },
        };
      },
    }),
    defineOperation({
      id: "connectors.clear-my-credential",
      description:
        "Delete your own stored credential for a connector that uses each member's own credential (the org's credential is untouched). Agents then cannot use the connector as you until you set it again.",
      input: z.object({ connectorId: ConnectorId }).strict(),
      example: { connectorId: EXAMPLE_ID },
      authz: { orgAction: "connectors.use" },
      mirrors: ["DELETE /api/v1/orgs/:orgId/connectors/:connectorId/credentials/me"],
      confirm: "personal",
      // destructive: agents lose the connector as this person
      rememberable: false,
      errors: [
        { code: "connector.not_found", next: "Check the connector id with connectors.list." },
      ],
      precheck: (i, ctx) =>
        precheckBy(() => connectors.get(ctx.orgId, i.connectorId, ctx.actorAccountId)),
      summary: async (i, ctx) => {
        const n = await connectorName(ctx, i.connectorId);
        return {
          zh: `删除你在连接器「${n}」上的个人凭据`,
          en: `Delete your own credential for connector "${n}"`,
        };
      },
      run: async (input, ctx) => {
        await connectors.clearMyCredential(
          ctx.orgId,
          input.connectorId,
          ctx.actorAccountId,
          undefined,
          viaAgent("connectors.clear-my-credential", ctx),
        );
        return { id: input.connectorId, credentialCleared: true };
      },
    }),
    defineOperation<z.infer<typeof FromTemplateInput>>({
      id: "connectors.add-from-template",
      description:
        "Create one more connector from a platform connector template that is on in the org (org admins; connectors.templates lists them): an optional name and slug (defaults: the first free ones), the endpoint fields the template lets the org edit (through this tool only values that keep the template's address, such as headers; another address is the person's, on the web), and for an OAuth template the client id in client. The credential is never a param: the person enters it in a secure input request (credential.token; credential.username and credential.password; client.clientSecret). Required credential fields are asked even when not listed in askPerson.",
      input: FromTemplateInput,
      example: {
        templateId: "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c",
        name: "GitHub (ops)",
        askPerson: ["credential.token"],
      },
      authz: { orgAction: "connectors.manage" },
      mirrors: ["POST /api/v1/orgs/:orgId/connector-templates/:templateId/connectors"],
      // the route's config is flattened into slug, endpoint and client; its secrets are person fields
      omits: ["config"],
      extras: ["slug", "endpoint", "client", "askPerson"],
      confirm: "org",
      errors: [
        {
          code: "component.not_found",
          next: "The template is not available in this org; list the templates with connectors.templates.",
        },
        {
          code: "component.off",
          next: "The template (or its plugin) is off in this org; switch it on first (plugins.set-enabled for its plugin, or components.set-enabled for the template).",
        },
        {
          code: "connector.destination_widening_not_allowed",
          next: {
            orgAdmin:
              "Endpoint values that move the connector off the template's address need a person: leave endpoint out, or add the connector yourself on the Connectors page on the web.",
            member:
              "Leave endpoint out, or ask an org admin to add the connector on the Connectors page on the web.",
          },
        },
        {
          code: "connector.slug_taken",
          next: "Another connector of the org has this slug; pass another slug or leave it out.",
        },
        {
          code: "connector.connect_failed",
          next: "The connector's server could not be reached or refused the credential or OAuth client (the error says which); check the endpoint with connectors.preview, then call again so the person enters the credential anew.",
        },
        {
          code: "validation_failed",
          next: "The error's details name the fields; correct the params (or have the person enter the credential again) and call again.",
        },
        {
          code: "platform.secret_record_web_only",
          next: "Tell the person to enter the credential on the connector's web page (Connectors).",
        },
      ],
      precheck: async (i, ctx) => {
        const t = await template(ctx.orgId, i.templateId);
        const where = `Connector template ${named(t.name)}`;
        // the template's reviewed address only: this tool may not move it (#1519)
        if (templateEndpointMoves(t.endpoint, t.editableEndpoint, i.endpoint)) {
          const e = destinationWideningRefused();
          return { ok: false, code: e.code, message: e.message };
        }
        const client = clientProblem(t.auth, i.client, where);
        if (client !== null) return { ok: false, code: "validation_failed", message: client };
        return webOnly(headersWebOnly(t.auth, where));
      },
      personFields: async (i, ctx) => {
        const t = await template(ctx.orgId, i.templateId);
        return {
          // the template's own name: the model's name for the new connector is in the summary
          target: connectorTarget(t.name, t.auth),
          fields: connectorPersonFields(t.auth, new Set()),
        };
      },
      summary: async (i, ctx) => {
        const t = await template(ctx.orgId, i.templateId);
        const e = entersText(ctx);
        const name = i.name === undefined ? "" : `「${named(i.name)}」`;
        return {
          zh: `从连接器模板「${named(t.zh)}」新建连接器${name}${e.zh}`,
          en: `Create a connector${i.name === undefined ? "" : ` "${named(i.name)}"`} from the connector template "${named(t.name)}"${e.en}`,
        };
      },
      run: async (input, ctx) => {
        const t = await template(ctx.orgId, input.templateId);
        const r = await withPersonInputs(
          "connectors.add-from-template",
          ctx,
          (entered, auditDetail) => {
            const value = connectorCredential(t.auth, entered, input.client?.clientId);
            const oauth = t.auth.type === "oauth_client" || t.auth.type === "oauth_code";
            return installer.addTemplateConnector(
              ctx.orgId,
              ctx.actorAccountId,
              input.templateId,
              {
                ...(input.name !== undefined && { name: input.name }),
                config: {
                  ...(input.slug !== undefined && { slug: input.slug }),
                  ...(input.endpoint !== undefined && { endpoint: input.endpoint }),
                  ...(value !== undefined &&
                    (oauth
                      ? { client: value as { clientId: string; clientSecret?: string } }
                      : { credential: value })),
                },
              },
              // only a person moves a template connector off its preset address (#1519)
              { auditDetail, onlyNarrows: true },
            );
          },
        );
        return { connector: detail(r.connector), issues: r.issues };
      },
    }),
    defineOperation({
      id: "connectors.guide-ack",
      description:
        "Record that the person updated the app on the third-party platform after a connector template's setup guide changed (org admins): pass the guide hash connectors.get shows under setupGuide. The card states exactly that, and the person confirms it; a guide that changed again since is refused.",
      input: z.object({ connectorId: ConnectorId, ...ConnectorGuideAckSchema.shape }).strict(),
      example: {
        connectorId: EXAMPLE_ID,
        hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
      authz: { orgAction: "connectors.manage" },
      mirrors: ["POST /api/v1/orgs/:orgId/connectors/:connectorId/guide-ack"],
      confirm: "personal",
      // a person's attestation: confirmed each time, never remembered
      rememberable: false,
      errors: [
        {
          code: "connector.not_found",
          next: "Check the connector id with connectors.list.",
        },
        {
          code: "catalog.guide_not_found",
          next: "The connector has no setup guide from a template; there is nothing to acknowledge.",
        },
        {
          code: "connector.guide_changed",
          next: "The setup guide changed again: read it with setup.read, walk the person through it, then call again with the hash connectors.get shows now.",
        },
      ],
      precheck: async (i, ctx) => {
        let hash = "";
        const r = await precheckBy(async () => {
          hash = (await connectors.currentGuide(await org(ctx), i.connectorId)).hash;
        });
        if (!r.ok) return r;
        return hash === i.hash
          ? { ok: true }
          : {
              ok: false,
              code: "connector.guide_changed",
              message: "The connector template's setup guide changed since it was shown",
            };
      },
      summary: async (i, ctx) => {
        const n = await connectorName(ctx, i.connectorId);
        return {
          zh: `我已按连接器「${n}」更新后的设置指南，在第三方平台上更新了应用`,
          en: `I updated the app on the third-party platform after the setup guide of connector "${n}" changed`,
        };
      },
      run: async (input, ctx) => ({
        connector: detail(
          await connectors.ackGuide(
            await org(ctx),
            input.connectorId,
            input.hash,
            ctx.actorAccountId,
            undefined,
            viaAgent("connectors.guide-ack", ctx),
          ),
        ),
      }),
    }),
  ];
}
