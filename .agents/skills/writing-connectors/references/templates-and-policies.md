# writing-connectors: Connector templates, setup guides, and member policies

Part of [SKILL.md](../SKILL.md).

## Connector templates (C30)

A connector template spares the org from endpoint details: a super admin imports a plugin carrying the template into the catalog, an org admin enables that plugin from the catalog with no input (plugin pages spec §5.2): every template on in the org becomes a connector built from the template alone (`PluginInstaller.planConnector` + `ConnectorsService.createDeferredIn`, the endpoint re-checked by `endpointSchema` and the credential rules, default policies recorded with `policy_source 'template'`). One whose auth needs org input (an org credential or an OAuth client) is `needs_config` until an org admin opens its 配置 on the connectors page (the connector's credentials tab: the template's setup guide, the `editableEndpoint` fields, the credential or client); a personal one is ready for members to connect. For the template file format and how to write `editableEndpoint` and `defaultToolPolicies`, see `.agents/skills/writing-plugins`. What this asks of a connector extension:

- Template import and org install both validate against the connector extension **loaded on this replica** and its `Connector.kind` (not loaded -> import rejected with `catalog.invalid_manifest`, unless the connector is the importing plugin's own extension or comes from one of its dependencies, in which case only the static checks run at import / install `catalog.not_deployed`); the paths in `editableEndpoint` must be findable in your `endpointSchema` (`schemaHasPath` in `catalog/schema-path.ts`: walks object fields, records, union / intersection branches, strips wrappers such as optional / default / the input side of pipe, and **does not enter array elements**). So put fields an org may need to change on object paths and keep field names stable: renaming invalidates already published templates.
- No credentials in the endpoint (a template's presets are visible to every org); anything that needs a credential goes through the auth settings.
- When the deployment setting `customConnectors` is `deny`, an org can create connectors only from the catalog (templates), and manual install returns 403 `catalog.custom_disabled`.
- **Created without listing** (plugin pages spec §5.2.1): installs, scope syncs and upgrades create connectors inside their own transaction with `ConnectorsService.createDeferredIn` (actor null: the kernel itself, `created_by` null since migration 0183; a path that needs an account id for an org credential uses the org's first owner, `orgs/org-owner.ts`), which makes no outbound call: the row has no tools and `tools_synced_at` null, an OAuth connector takes no client. A `ready` connector whose credential is not personal owes `connector-tools-list` (queue `cap-connector-tools`, `ConnectorToolsProcessor` under `WorkerModule`, job id `connector-tools-<connectorId>-<created|configured|connected|endpoint_changed|template_updated>[-<accountId>]-<xact>`, `xact` the owing transaction's `pg_current_xact_id()`) in the same transaction; an org admin's save that turns a `needs_config` connector ready owes it with `configured` (a client credentials client; an authorization-code one waits for a member's first connection), a personal static connector's first member credential with `connected` and that `accountId`. The consumer (`listToolsForJob`) lists like `refresh` and stores with the same compare-and-write as the kernel; it skips a gone, disabled or `needs_config` connector and a missing credential (re-checked under the row lock before writing), and an outbound failure is retried by the queue and leaves the connector `ready` without tools (the drift scan lists it later). The first snapshot, whoever writes it (the job, a refresh, the drift scan), applies the template's `defaultToolPolicies` (`ToolDrift.apply`). Agents get no tools from a `needs_config` connector (`ToolRegistry.forAgent` hides it as `mcp__<slug>__*`, batched through `Credentials.orgInputs`; a call of one of its tools gets that reason). A template connector's editable endpoint fields change with `PATCH /orgs/:orgId/connectors/:id { endpoint }` (`connectors.update`; only a connector with a live `platform_template_id`, only the template's current `editableEndpoint` paths, merged onto the stored endpoint by `mergeEditableEndpoint` in `tools/editable-endpoint.ts`, shared with `templateConnectorInput`; re-parsed with the connector's `endpointSchema`; the audit names the changed paths, never values). No outbound call: a ready, non-personal connector owes `connector-tools-list` with trigger `endpoint_changed`; when any field but `headers` changes (the destination may move: `destinationChanged` in `tools/editable-endpoint.ts`), an OAuth connector loses its tokens (org and members) and a client registered (`dcr`) or discovered (`discovery: "mcp"`) at the old url (a manual one then turns the connector `needs_config` until the admin saves it again), and a personal static connector its members' own credentials (they connect again; the first one owes the `connected` listing), in the same transaction; the `connector.updated` audit names them in `credentialsCleared`; a manual client with fixed endpoints and an org static credential stay. A `client: "dcr"` connector created without a client registers it on the first connect (`ConnectorsService.clientForConnect` from `OAuthFlow.start`, under the lock `connector-dcr:<connectorId>`, once across replicas, ruling R16; nothing is stored when the auth or the discovered URL changed meanwhile).

### Connector template setup guides (spec `2026-11-09-setup-guides-v2-design.md` §9.3, §10, §11)

A template's plugin may ship a `connector-template` guide (`setupGuides` entry with `templates`,
one guide for one or more templates,
writing-plugins). The template's plugin (slack) is usually not the connector extension
(connector-mcp); the guide, its checks and its drift belong to the template, not to the protocol.

- **Places**: admin audience (`connectors.manage`) in the connector's 配置 (its credentials tab,
  above the endpoint fields and credential; saving records the guide ack), and on
  `/connectors/<id>` (接入指南 tab: live checks, drift notice and ack); `setup.read` without a
  target links to the 配置 of a connector made from the template, else to `/connectors`; member audience
  (`connectors.use`) on `/account/connections`, the connector row's 如何连接 sheet. Variables:
  `oauthCallbackUrl`, `signInCallbackUrl`, `templateId`, `templateName`, `connectorName`.
- **How a page finds the guide**: org catalog templates (`connectors.templates`, `GET
  …/catalog/:itemId`) carry `guide: { itemId, guideId } | null`; connector views carry `setupGuide`
  and `guideDrift`, resolved through `connectors.platform_template_id` to the template.
- **Drift**: `connectors.guide_ack` (migration 0106) records `{ guideId, version, hash, mode: null }`
  when a connector is created from the template, and `POST
  /api/v1/orgs/:orgId/connectors/:connectorId/guide-ack { hash }` (`connectors.manage`, 409
  `connector.guide_changed`, audited `connector.guide_confirmed`; a `human-only` Platform exclusion)
  confirms the app was updated. Only the admin audience has drift.
- **Checks never get a secret**: a plugin check on a connector gets the connector id, the template
  id, a manual client's **id** and (member checks) the viewing account id; never the client secret
  or a member's token, which stay with the kernel and the connector extension's `auth()`. Kernel
  checks: `capybara:oauth-client` (manual client id and secret stored), `capybara:connector-tools`
  (a tool snapshot exists), `capybara:connector-connected` (member: the viewer holds a credential)
  and `capybara:oauth-token-endpoint` (the probe below). Results are redacted by
  `Credentials.checkMaterial`, which lists the stored values and the forms they are sent in.

## A member's own tool policies (decision 2026-11-09)

Spec `docs/superpowers/specs/2026-11-09-connector-cards-and-member-policies-design.md`. On a
personal-credential connector each member sets their own 允许 / 询问 / 禁止 per tool for their own
connection (`connector_tool_account_policies`, `tools/connector-account-policies.ts`, routes
`GET` / `PUT …/connectors/:connectorId/tool-policies/me`, always the session's account; an
org-credential connector -> 409 `connector.not_personal`; both routes are Platform exclusions, the
write `human-only`). A personal-credential connector's tool call resolves highest first
(`connectorPolicy` in `tools/policy.ts`): the connector or tool is unavailable, the organization ceiling denies it, or its baseline
is `deny`; the member's 禁止 (a floor no agent lifts); the agent's `toolPolicies` setting (`allow`
allowed for connector tools only); the member's 允许 / 询问; the connector baseline
(`connector_tools.default_policy`, from annotations or the connector template). An
org-credential connector's tool keeps the connector baseline with the agent's tightening only: a stored
`allow` changes nothing there (its calls act as the whole org and no member floor exists). An
`agents.update` / `agents.create` that adds an `allow` is confirmed every time, never remembered. "The member" is `ctx.accountId`, the account
whose personal credential the pipeline injects (a sub-agent: its tree's account; a channel run: the
sender's). A fixed organization ask is bound to the policy row revisions and requires a one-time human approval. Role escalation still applies. Tests:
`test/tools/member-policies.test.ts` (levels, locks, defaults, isolation, acting accounts) and the
`tool-policies/me` cases of `test/tools/connectors.http.test.ts`.

**Git push policy** (sandbox git credentials spec §7, `tools/git-push-policy.ts` `decideGitPush`,
read from PG on every push). The org's default is `connectors.git_push_policy` (`allow` / `ask` /
`deny`, default `ask`), set by an org admin with `PUT …/connectors/:connectorId/git-push-policy`
(`GitPushPolicyBody`, only a connector with git hosts) or the Platform operation
`connectors.set-git-push-policy`; the operation and an API token may only tighten it
(`connector.git_push_widen_not_allowed`), only a person in a session loosens it. A member's standing
push decision is their `connector_tool_account_policies` row `git_push:<host>/<owner>/<repo>`
(written by 「一直允许」 on a push ask): `GET …/tool-policies/me` returns them as `gitPush` (with the
org default; null without git hosts), and the `PUT` may only clear one (null). Tests:
`test/git/connector-git.test.ts`, `test/tools/git-push.test.ts`.
