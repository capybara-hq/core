# writing-kernel-api: Auth, Permissions, and Credentials

Part of [SKILL.md](../SKILL.md).

## Auth: default deny

The global `AuthGuard` (`APP_GUARD`) requires credentials by default on **every** route (a Bearer API token, or the session cookie `cap_at`; whether a session is revoked is checked first by the Redis marker and then settled by PG `sessions.revoked_at`, so Redis data loss does not resurrect a revoked session); non-safe methods (POST / PUT / PATCH / DELETE) authenticated by cookie require the CSRF header `X-Capybara-Csrf: 1`, and Bearer is not checked. Account status is read live on every request, and a disabled account gets 403 `auth.account_disabled`. Stack decorators as needed:

| Decorator | Meaning |
|---|---|
| `@Public()` | Credentials not required (credentials, if present, are still parsed into a principal; when credentials are invalid, i.e. an `ApiError`, they are treated as absent, while other exceptions such as PG / Redis failures are still 500). Non-safe methods on public routes require `X-Capybara-Csrf: 1` whether or not a cookie is present |
| `@SessionOnly()` | Accepts only web sessions, such as token management and password change: a personal token -> 403 `auth.session_required`, a service token -> 403 `forbidden` |
| `@SuperAdmin()` | Allows only super admins; service tokens are always 403 |
| `@AllowService()` | Allows service tokens (a service principal is rejected by default) |
| `@OrgAction(action)` | Org-level route, see below |
| `@CurrentPrincipal()` | Parameter decorator, gets the principal; call `requireUser(p)` when a human user is needed |

**Adding a `@Public()` route must also update the `PUBLIC_ROUTES` list in `packages/kernel/test/identity/public-routes.test.ts`**, otherwise the meta test fails. This test enumerates all routes and requests each without credentials, ensuring no route is accidentally public; it also mounts a probe `APP_INTERCEPTOR`, and any route outside the list fails as soon as its handler is executed (the guard did not reject), so throwing `auth.required` yourself inside the handler cannot hide a mistaken `@Public()`. A public route must be a genuinely no-login entry point (login, refresh, invitation, setup), and rate limiting and enumeration attacks must be considered.

### Credential attempt rate limiting (`CredentialThrottler`)

Routes that check credentials inject `CredentialThrottler` (`src/infra/throttler/credential-throttler.ts`) and call it inside the handler, after pipes and preconditions: `reserve(names, req, reply)` atomically reserves one attempt on every named throttler **before** the credentials are checked (one Redis EVAL, all or nothing: a rejected attempt **increments no counter**), and `succeeded(names, req)` clears the `clear` counters and gives one attempt back on the `refund` ones. Over a limit → 429 `auth.rate_limited` with `Retry-After`. Fail-closed: a Redis error is a 500. The limits are the named throttlers in `src/infra/throttler/named-throttlers.ts` (900 s window, keys `throttler:{cred:<group>}:…`):

- Login `login`, `login-ip`, `login-account`: (login, IP) 10 attempts, IP 50, a single login across IPs 100. An attacker exhausting a login name from their own IP does not affect the real user logging in from another IP.
- Change password `change-password` (10 per account), `change-password-ip` (50, apart from the login IP quota); setup token `setup-token` (100 for the whole deployment), `setup-ip` (10); accept invitation `invitation` (10 per token), `invitation-ip` (20).
- Share links `share-open` (file sharing spec §3; its own 600 s window): 30 per client IP, reserved before the lookup on every `/api/v1/s/:code` route (metadata, `content`, `text`, `inline`, `html`, `embed-token`, `previews`); a live share refunds the attempt, so only unknown, revoked, expired or refused codes count and codes cannot be enumerated. Over the limit → 429 `rate_limited` with `Retry-After` (the code `NAMED_THROTTLERS` gives it; not `auth.rate_limited`). The key is the client IP the kernel derives through `http.trustProxy`: behind an untrusted proxy every visitor shares one counter (deploy guide, File sharing).

The global principal guard applies the deployment-wide default throttle after authentication on Nest
`/api` routes. Keep credentials and explicit route quotas separate. A public entry point that checks credentials / tokens adds named throttlers (one group, one window) and calls `CredentialThrottler` the same way; plain per-route limits use `@Throttled(...)`.

### `@OrgAction` and `HUMAN_ONLY`

An org-level route must have `:orgId` in its path; declare the action and do not look up membership in the controller yourself:

```ts
@Patch(":orgId/members/:accountId")
@OrgAction("org.members.manage")
async changeRole(@CurrentPrincipal() p: Principal, @CurrentOrg() org: OrgContext, ...) {}
```

- Actions and their minimum roles are in `ACTION_MIN_ROLE` in `src/orgs/roles.ts` (guest < member < admin < owner); register new actions there.
- `OrgGuard` reads the org and role live from PG on every request: org nonexistent / deleted / caller not a member -> always 404 `org.not_found` (not revealing whether the org exists); insufficient role -> 403 `forbidden`.
- `@OrgAction` implies `@AllowService()`; actions in `HUMAN_ONLY` (all except `org.read`, `org.members.read` and `agents.use`) return 403 for a service token.
- **A role-dependent write must re-read the role inside the transaction**: the role may change between the guard's decision and the write. In the service's `@Transactional` method call `orgLock.lockAndAuthorize(orgId, actorAccountId, action)` (the `OrgLock` provider, `src/orgs/org-lock.ts`; `propagation: "mandatory"`, so it joins the caller's transaction and throws outside one): `SELECT … FROM capybara.orgs WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE` locks the org row, then reads the initiator's current role; org nonexistent / deleted -> 404 `org.not_found`, non-member or insufficient role -> 403 `forbidden`, and it returns `{ org, role }` for further checks (such as a token / invitation role not exceeding the initiator's). When you only need serialization and not the role, use `orgLock.lock` / `orgLock.tryLock`. Services accept only the initiator's account id, never a role passed in by the caller.
- **Super admin writes are the same** (`@SuperAdmin` is only a check at the start of the request): revoking / disabling an account, creating an account (including a super admin) and changing deployment settings all first call `adminLock.lockAndAuthorize(actorAccountId)` (the `SuperAdminLock` provider, `src/identity/super-admin.ts`; `mandatory`) inside the transaction: it takes the transaction-scoped lock `capybara.super_admins` (`XactLock`, `pg_advisory_xact_lock`, released at COMMIT; decision R9) to serialize and, inside the lock, confirms the initiator is still an active super admin, otherwise 403 `forbidden`. A new super admin write must do the same.
- **An admin demoting themselves is allowed**: `PATCH /orgs/:orgId/members/:self` (admin -> member / guest) succeeds as usual and writes an `org.member.role_changed` audit entry; only granting / revoking / changing an owner requires the initiator to be an owner, and no operation may leave an org without an owner (`org.last_owner`). After the demotion the account immediately loses `org.members.manage`, and later requests are decided live by OrgGuard.
- **A write that depends on "the membership still exists" locks the membership row first**: for example `PUT /me/current-org` in one transaction first takes `FOR SHARE` on the org row, then `SELECT … FROM memberships WHERE org_id = $1 AND account_id = $2 FOR SHARE` (querying only that one row), then writes the session; the lock order must match "remove member" (org row -> membership row), otherwise it deadlocks.
- **Catalog writes lock in one global order** (ruling P3-50): org rows (sorted by id) -> the catalog item (`CatalogItemLock`, its row) -> its component rows. An org deletion locks its org row, then the items it owns; `PlatformPluginUpdater.commit` locks every org it may write in (connector orgs, the owner org) before the item. A new path touching several of them follows this order, otherwise it deadlocks against an org deletion or a platform update.
- **Token expiry** uses the shared schema `FutureIsoDate` exported from `identity/api-tokens.ts` (a full ISO 8601 datetime string later than now; a number, `"2099-01-01"` and the like -> 400).
- **Org extension config** (`OrgExtensionConfigs`): `get` joins the caller's transaction when there is one (its connection and isolation; the config row and its secrets are consistent there when the caller holds the org row, as every writer of org configs and their secrets locks it first) and on its own reads them in a `REPEATABLE READ` read-only snapshot; `list` stays `requires_new` (its own `REPEATABLE READ` read-only snapshot on a second connection), so never call it inside a transaction that holds a pool connection; for an extension with `enabled=false`, `get` does not validate and returns `{ enabled: false, config: null }`; `put` clears, in the same transaction, the `capybara.secrets` rows for secret paths that no longer exist in the current schema; when never configured the `config` column stores NULL.

### Existing org actions (since M6)

`connectors.manage` (admin) / `connectors.use` (guest) are the connector actions after the D17 rename (formerly `apps.*`; HTTP `/api/v1/orgs/:orgId/connectors*`, error codes `connector.*`; no `/apps` alias and no compatibility layer, C28). M6 added:

| Action | Minimum role | Used for |
|---|---|---|
| `trajectories.read` | member | trajectory viewer; the service then decides "org admin or the agent's owner", eval conversations go only to org admins, and everything else is 404 |
| `evals.manage` | admin | eval sets, cases, runs, annotations |
| `org.models.manage` | admin | this org's model purpose mapping (`/model-purposes` in the API, `/capabilities/models` on the web) |
| `catalog.read` | member | the org's view of the catalog; the `POST catalog/:itemId/install` route and the upgrade routes (`POST plugin-installs/:installId/upgrade/preview`, `POST plugin-installs/:installId/upgrade`) need only this one, and the service re-checks inside the org row lock the actions of every plugin the install or upgrade touches (extension -> `org.extensions.manage`, connector templates -> `connectors.manage`, skills -> `skills.manage`, dependencies included) |
| `org.extensions.read` | member | the member projection of the org's extensions (the extensions the org's plugins offer, without config, secrets or permissions); the web exposes the scoped inventory at `/plugins/extensions` and manages configuration on each extension's detail page |
| `catalog.request` | member | a member requests a catalog item |
| `catalog.decide` | admin | an org admin decides a member's request |

Agent templates and pending connectors (phase 4, spec §15; all human-only, no new action: the routes reuse these):

| Route | Action (minimum role) | Notes |
|---|---|---|
| `GET /agent-templates`, `GET /agent-templates/:id` | `agents.create` (member) | the templates usable in the org; one not usable -> 404 `component.not_found` |
| `POST /agents/from-template/preview`, `POST /agents/from-template` | `agents.create` (member) | a visibility other than `private` needs `agents.manage` (403 `agent.visibility_forbidden`); the create takes the `previewHash` (409 `agent.template_preview_stale`) |
| `POST /agents/:agentId/save-as-template`, `PUT` / `DELETE /agent-templates/:id`, `GET …/:id/delete-preview`, `PUT …/:id/shareable` | `agents.manage` (admin) | org templates only; owner-org admins; 409 `agent_template.name_taken` |
| `POST /agents/:agentId/pending-connectors/:key/bind`, `POST …/request` | `agents.create` (member) | the service then allows only the agent's owner or an org admin+ (re-read in the transaction) |
| `GET /agents/:agentId/pending-connectors/request` | `agents.use` (guest) | the service then allows only the agent's owner or an org admin+ (another member who sees the agent: 403 `forbidden`; anyone else: 404 `agent.not_found`) |
| `POST /connector-templates/:templateId/connectors` | `connectors.manage` (admin) | one more connector from a platform connector template |
| `POST /catalog-requests/:id/decide` on a `connector_setup` request | `catalog.decide` (admin) | rejecting only; configuring is a bind, and the request closes with the last one |

All of the above are in `HUMAN_ONLY` (403 for service tokens). Register new actions in `roles.ts` the same way and add a one-line comment stating the purpose.

Connector audit records written as `app.*` before D17 were renamed by migration 0139; audit queries match actions by their stored name only (no aliases). The 2026-10-24 terminology rename (`plugin.*` -> `extension.*`, `directory.*` -> `catalog.*`, `catalog.*` -> `marketplace.*`, bundle `app.*` -> `plugin.*`) has no aliases: rows written before it keep their old names.

### Org settings

`PATCH /api/v1/orgs/:orgId/settings` (`org.update`, admin: `ACTION_MIN_ROLE` in `src/orgs/roles.ts`) goes through `OrgSettingsService` (`src/orgs/settings.service.ts`): `OrgSettingsSchema` parses the stored jsonb leniently (an invalid stored value narrows, never widens), `update` runs in a `@Transactional` method under the org row lock and writes the `org.settings_updated` audit entry. The fields include `toolSearch`, `locale`, `timeZone`, and the device sandbox two (approval-only profiles design, "Settings model"): `outsideSandbox` (`allowed` / `off`, whether a call may be granted running outside the sandbox; absent follows the platform's `devices.outsideSandbox`, an invalid stored value reads as `off`; `allowed` while the platform is `off` is 400 `org.outside_sandbox_not_allowed`) and `deviceNetwork` (`{ default?, ceiling?, base?, extraHosts?, excludedHosts? }`, for local and cloud devices: `default` / `ceiling` are `open` / `allowlist`, a value above the platform's `devices.network.ceiling` is 400 `org.network_not_allowed`; the hosts are a delta over the platform's allowlist; an invalid stored value reads as the empty allowlist; the responses carry the computed `effectiveNetwork`). Organization tool rules, unattended Git push denials, permission profiles and project reach are managed through `GET` and `PATCH /api/v1/orgs/:orgId/settings/security` and the corresponding Platform operations. A patch carries the expected security revision and uses the same organization authorization and authority locks. Stored old keys (`fullAccess`, `autoMode`, `cloudNetwork`) are converted by the permission configuration publication (an old `off` also becomes `deviceNetwork.ceiling: allowlist`), never read as input. `outsideSandbox: null` / `deviceNetwork: null` clear the org's copy so it follows the platform again. **Only a person widens**: a personal access token or the Platform tool goes through `assertOnlyNarrows`, comparing stored deltas (`org.outside_sandbox_not_allowed`, `org.network_not_allowed`, `org.sandbox_egress_not_allowed` for wider hosts). These ceiling writes go through `PermissionCeilingWrites`: a narrowing bumps the epoch and revokes affected work in the same transaction (`network-allowlist` open-network work, `outside-sandbox-off` escalated work, through the outbox); a widening resets Full consent with a `permission_profile_changed` event; a profile change alone never revokes started work. The device side reads the effective sandbox per use (`sandbox/device-sandbox.ts` `effectiveDeviceSandbox`, via `PermissionFacts`): platform, org, device (a local owner's report, a cloud device's `network_mode` / `network_hosts`) and provider layers.

### Super admin endpoints (`/api/v1/admin/*`)

Deployment-level endpoints always go under `/api/v1/admin/*`, with `@SuperAdmin()` on the controller (service tokens always 403), and are always called "super admin" (the path `/admin` is not renamed, C1; before migration 0080 the role was "enterprise admin"). A write first calls `adminLock.lockAndAuthorize` in its transaction (see above). Existing ones:

| Path | Controller | Content |
|---|---|---|
| `overview`, `accounts*`, `orgs`, `settings`, `models`, `model-prices`, `model-purposes*` | `admin/admin.controller.ts` | overview, accounts, orgs, deployment settings (`deployment_settings`: `orgCreation`, `runConcurrencyOverrides`, `sandboxLimitOverrides`, `devicesOutsideSandbox`, `devicesNetwork`, `priceCurrency`, `customConnectors`, `customSkills`), models, prices, the deployment default purpose mapping |
| `extensions*` | `admin/extensions.controller.ts` | extension list and details, deployment-level config (`:name/config`), approval, install / enable / disable / uninstall, package upload (`packages/file`) and npm import (`packages/npm`) |
| `catalog*` | `catalog/admin-catalog.controller.ts` | plugin import: prepare (`import/file`, `import/npm`, `import/git { url, ref?, path? }` -> `{ stagingId, review }`), reopen (`imports/:stagingId`), confirm (`imports/:stagingId/confirm`, always installs the extension); item list (`?pending=true` for 待确认) / details / icon / delete, scope (`items/:id/scope/preview`, `PUT items/:id/scope`), `PUT items/:id/disabled`, `PUT items/:id/shown`, `POST items/:id/confirm`. The web pages are `/admin/plugins/**` (an extension's run state and config on its extension page `/admin/plugins/extensions/<name>`; the plugin page holds the package) |
| `catalog/requests*` | `catalog/org-catalog.controller.ts` | requests (kinds `access` / `import` / `enable`: `POST orgs/:orgId/catalog/:itemId/requests`, `POST …/marketplace-requests`, `catalog-requests/:id/decide` / `dismiss`, the super admin's list and decide); the org plugin switch (`PUT orgs/:orgId/catalog/:itemId/switch`); the org's read-only marketplace entries (`marketplaces.controller.ts`, behind `orgMarketplaceBrowse`). The web pages are `/plugins/**` (the org admin's one Plugins surface, read-only for members; `/extensions` redirects there) |
| `marketplaces*` | `catalog/marketplaces.controller.ts` | create / update / delete official / custom marketplaces (http or git: `form`, `ref`; `PATCH` takes `ref: null`), refresh, browse entries (`entries`, one row per entry version), prepare an import from a marketplace (`:id/entries/:name/import { version? }`, confirmed through the catalog route) |

- Super admins **cannot read conversations** by default: trajectories and evals go only to org admins and agent owners (C1); do not add endpoints under `/admin` that read conversation content.
- The package upload route takes raw bytes (`application/octet-stream`, limit `packages.maxBytes`, with the bodyLimit raised separately in Fastify); the web layer proxy has its own limit `CAPYBARA_WEB_MAX_PACKAGE_BYTES`, see `docs/config.md`.
- Every download from a URL a marketplace or an admin supplied (marketplace manifests, mirrors, archive and git sources, git marketplaces, direct git import) goes through `packages/kernel/src/net` (`safeFetch`: https, no redirects, public addresses only unless `net.allowPrivateHosts`, connection pinned to the checked address); never call `fetch` on such a URL directly. Refusals map to `marketplace.private_address` / `marketplace.redirect` (422), with the refused host in `details` when known.
- The CLI reuses the same providers (`capybara admin grant|revoke <login>`, `capybara extensions …`) through `openKernelCli`, so domain classes must not depend on request context.

### Audit and personal tokens

A write calls `audit(this.db.db, { actorAccountId, actorTokenId?, orgId?, action, target?, detail? })` inside its `@Transactional` method (`KernelDb.db` is the context's transaction). When the request comes from a personal token, record the token id in `actor_token_id`: the controller takes the value with `patTokenId(requireUser(p))` (returns undefined for a web session) and passes it down as the optional trailing argument `actorTokenId` of the service method. `detail` must not contain secrets such as tokens or passwords.

### Current credential behavior

- Change password (`PUT /me/password`, `@SessionOnly`): reserves rate limit quota before checking the old password (scope `acct`: 10 per account id, 50 per client IP, separate from the login quota; over the limit 429 `auth.rate_limited`); on success it revokes **all web sessions of that account except the current one** and **revokes all of its personal access tokens** (R24); the new password, the session `revoked_at` and the token revocation are in the same PG transaction (`AccountsService.changePassword`), and the Redis revocation markers are then written on a best-effort basis.
- Disabling an account (`PATCH /admin/accounts/:id`) and revoking all its sessions and personal tokens are done in the same PG transaction (`AccountsService.updateAccount`), and the Redis revocation markers are written best-effort after commit (auth is settled by PG `revoked_at`).
- In the setup wizard and invitation sign-up, the session row is written in the same transaction as the account / org / membership (`SessionService.create(accountId, meta)` joins the context's transaction), and the cookie is set only after commit; a new "create an account and log in" flow should do the same.
- List endpoints always return an envelope object (such as `{ tokens: [...] }`, `{ members: [...] }`), never a bare array; paginated lists add `next` (the next-page cursor, passed back as `after`, null when there is no more), such as `GET /admin/accounts`.
