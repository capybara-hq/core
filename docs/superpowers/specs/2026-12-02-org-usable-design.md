# Organization plugin and component enablement

Batch 5 design for approval. The maintainer selected the controls-first layout (A).
The [implementation plan](../plans/2026-12-02-org-usable.md) and
[interactive mockups](2026-12-02-org-usable-mockups.html) accompany it. See the
[organization admin list and detail](2026-12-02-org-usable-org.png) and
[platform admin list and detail](2026-12-02-org-usable-admin.png), and
[member request flow](2026-12-02-org-usable-member.png). Open the HTML from a checkout to
switch audience, screen, language and theme.

## Baseline

The November 30 review identified several writers and readers for the same org decision. These are
the verified references on `origin/main` at `4fbb62432`.

| Review finding | Current evidence |
| --- | --- |
| `org-enablement-three-layers` | `catalog/scope.ts:23–37` evaluates catalog intent. `catalog/scope-sync.ts:350–373` also reads live installs and dependency links. `catalog/component-state.ts:64–85` still uses live installs for following components. `extensions/enabled.ts:24–58` reads required and builtin sources plus `extension_org_configs.enabled`. `client/client-access.service.ts:274–286` repeats the extension check inside its query. `catalog/plugin-install.ts:1251` still writes extension enablement at install. The review's `catalog/org-extension-switch.ts` is gone. `catalog/org-extension.controller.ts:125–127` calls the independent switch and `extensions/org-config.ts:354–450` still reads and writes the old column. |
| `scope-machines-duplicated` | `catalog/catalog-scope.service.ts:187` and `catalog/component-scope.service.ts:402` still lead separate write paths. The files are now 876 and 1,553 lines. |
| `scope-sync-backstop-ladder` | `catalog/scope-sync.ts:203–218` still warns and continues on a pair exception and can abandon unvisited pairs when the last attempt stops. Current outbox producers are in `catalog/scope-jobs.ts` and `orgs/orgs.service.ts:157`. The job drain, worker retry and open-failure paths have distinct outcomes. Scope recovery in this design covers this queue. Template connector work is reconciled through its existing owner. |
| `scope-sync-item-job-fans-out-all-orgs` | `catalog/scope-sync.ts:225–251` still selects every live org before forming chunks, including for optional items. |
| `catalog-size` | The tracked TypeScript under `packages/kernel/src/catalog` is 30,780 lines on this base. `catalog/claude/` is 2,410 lines. Both scope services and the translation code contribute to that surface. |
| `plugins-and-extensions-both-in-nav` | `apps/web/src/components/shell/nav.tsx:124–145` still offers both items to members. The comment at `/extensions/view.tsx:56–64` still describes the old forwarding. The mutation now uses the independent endpoint from #1217. `apps/web/src/components/admin-nav.ts:9–23,83–88` still defines the flat 13-item group. `apps/web/messages/zh.json:566,3462,3475–3476,3605,4483,4565,4629,4664,4682,4849,4881,5227–5228,5326` contains manifest-key or implementation terminology. |

Kernel paths in this table are relative to `packages/kernel/src`. The icon visibility implementation
is now `extensions/plugin-icons.ts:58–89`. Setup guides also call it. Audit plugin lists, icon bytes
and setup guides together.

## Decisions carried forward

The [component management design](2026-11-05-plugin-component-management-design.md) §5 governs
ownership, scope inheritance, previews of lost access, dependencies and collision checks.
The [extension switch decision](2026-12-02-extension-switch-without-plugin-design.md) from
[#1217](https://github.com/capybara-hq/core/pull/1217) governs what the switches do. Only the
plugin switch installs or uninstalls the bundle. The extension switch affects that extension,
including on Models. An upgrade or an idempotent plugin enable keeps an explicit extension stop.
An org's own plugin-off command clears its bundled extension's switch in the same transaction,
so a later enable follows the plugin. Platform scope and deployment changes retain the switch.
Org config, secrets and connector credentials survive an uninstall. Keep org policy denials from
[#1232](https://github.com/capybara-hq/core/pull/1232) effective, including saved unavailable tool
keys.

This proposal amends the component design §5 scope table, rules 5 and 7, §5.1 rule 4, and §9. A non-builtin
`all` item can be switched off locally, as current code and AGENTS.md already specify. It replaces
the separate org and platform Extensions management pages and removes plugin management pages from
the member role. It supersedes the storage, installed-list filtering and page locations in #1217
§§2, 3.1–3.5 and 4. The switch contract, dependent checks and retained config from #1217 still
apply. An extension with one plugin source is listed for administration when that plugin's intent
is on, including during setup and after a failed setup. Its usable state follows the same intent
rule as other readers. Settings surfaces can still offer navigation to the same switch for the
same extension.

## Read intent in one place

`orgUsable(orgId, subject)` returns the committed enablement intent of a plugin by catalog item ID
or a component by stable ID, including an extension by registered name. Implement it as one
set-based relational evaluator with correlated and batched projections. Point reads, org lists,
all-org counts and previews reuse it. The preview supplies proposed rows to the evaluator so it
tests the same rules as the eventual mutation. Each query uses a consistent SQL snapshot and
the caller's transaction and org scope. Retire `wantedOn`, `componentOn`, the independently shaped
queries in `extensions/enabled.ts`, direct installed-state tests for admission, and the inline
client enabled check. Retain only named projections that delegate to the evaluator. There is no
materialized org-enabled set or in-process authority. A materialized projection would reduce
some joins but could diverge at the same write and delivery boundaries as the current install
rows. The relational projection keeps the command preview, catalog and execution admission tied
to the same committed rows.

| Subject | Effective intent |
| --- | --- |
| Platform or org-owned plugin | The item and org must be live and its owner or share gate must admit the org. Deployment disable wins. Builtin is on and locked. Otherwise `all` and a listed `named` item default to on and honor an explicit off. `optional` requires an explicit on. An unlisted `named` item is off. |
| Plugin needed by another plugin | Compute reachability from directly enabled roots over authorized dependency declarations for the selected platform version, before considering any install row. Carry the dependent's access through optional, named and locally off dependency intent, as §5 rule 9 requires. Deployment disable, deletion and owner sharing still govern. Refuse unauthorized, unresolved or cyclic new graphs at write time. Fail closed for a blocked dependency and surface the failed setup on its dependent. Keep a dependency usable while any allowed root needs it. |
| Following content component | Its parent must be usable and the component live, shared as applicable and enabled. Its local switch defaults to on, except existing default-off templates of non-builtin plugins. Respect existing builtin locks. |
| Own-scope or standalone content component | Apply the same scope matrix to the component's own facts. A parent deleted or disabled on the deployment stops its components. A parent turned off in one org leaves independently scoped components to their own intent. Keep the existing platform scope confirmation that resets affected independently scoped components. |
| Extension | Required bootstrap and a live builtin source stay on under existing locks. With one ordinary source, follow that plugin and apply the explicit extension switch, default on. With no catalog source (deployment config) or multiple sources, retain the existing explicit opt-in default off. For multiple sources, enforce the existing catalog authorization on writes and the share and deployment gates on reads. Keep one switch per org and extension name. A deleted catalog item never becomes a config-declared source implicitly. Type and source transitions use an explicit conversion of the effective switch under the scope lock. |

`orgSees(orgId, subject, viewer)` is the sole visibility projection from those facts. It distinguishes
hidden, offered and requestable. It applies the share gate before returning metadata, icons or
guides. A foreign non-shareable item is hidden even if an obsolete named row survives. A named
item shown to others and allowed through the share gate is requestable outside the list. The
dependency rule is the sole path that can make an otherwise out-of-scope dependency visible
and usable, and it supplies the dependent label in its row. Pending uploads remain owner-only.
Preserve role-based disabled diagnostics for admins and hide disabled rows from member projections.
Use the same projection at discovery and the direct icon and guide routes. Member use of a
capability and its icon is independent of access to management pages.

Org-owned content follows its existing owner policy. A non-shareable foreign skill requires an
explicit association, through its own list or switch or through an explicit association with its
usable parent plugin. A parent's implicit all-scope or builtin availability grants no association.

Catalog publication resolves dependency ranges with the existing SemVer rules and writes a
deployment-wide edge projection in its transaction. An edge names the selected source and
target versions and, for an implied connector provider, the template that declares it.
An unresolved range has no target. The point query starts at the requested version and
walks the reverse edge index to authorized roots. It checks each candidate root’s required
graph against the same live item and share predicates, and denies unresolved, blocked or
over-deep paths. A direct on still owes setup so a blocked dependency can report its error.
Retiring an item removes its outgoing edges and clears the targets of incoming edges while
keeping the declared requirements. The erasure inventory checks for either reference before
deleting an owned item. The projection stores no org enablement. The existing extension list
reports the bundle's intent in `pluginUsable` and the extension switch outcome in `enabled`.

Deployment desired state and permission approval, availability on the serving replica, valid
effective config, provider dependency and cardinality checks, and model, tool and connector
policies gate execution separately. They are checked at the existing call boundaries. Content
lists and runtime readers read intent immediately after a committed write. An extension's own
org setup prerequisite is a readiness gate where its handler needs initialized data, and a
template connector is callable only when the concrete connector is ready. These resource checks
cannot grant org intent. Client listings, asset delivery and UI contributions use the same
intent and keep their existing client approvals. Check use again wherever a stale cache could
authorize a call.

### Per-call budget

Project one boolean using the org ID and extension name in one indexed PG statement per call.
Bind the extension to its registered source by name and probe only the keys for that org and its
relevant dependencies. Use indexed recursive reachability seeded from those dependency roots
when needed. The extension projection omits `orgSees`, list DTOs, counts, install results and
config or provider loading. The caller applies its existing execution checks separately. Keep
the correlated form for client/UI set queries so a list issues one query. The added evaluator
latency budget is p95 ≤ 3 ms and p99 ≤ 10 ms on a warmed production-like PG connection, including
the DB round trip and excluding connection acquisition and other execution gates. Measure a
catalog with 1,000 orgs, 500 items, declared dependencies, and realistic switches. Record
`EXPLAIN (ANALYZE, BUFFERS)` and point benchmarks before review. Assert query shape and query
count in CI. Keep wall-clock benchmarks outside the test gate.

## Write intent once and reconcile effects

Create one scope service with a typed plugin/component target. Target adapters load and store
existing facts and describe domain-specific effects. The service owns offer validation, preview
diff, names and dependency checks, role recheck, lock order, mutation, audit and outbox. Preview
hashes bind to the proposed scope, its list and before/after impact, including orgs and agents that
lose access. Recompute under the existing catalog item and org lock order before commit. Preserve
scope-change, disable and uninstall confirms, required and builtin errors, and sensitive handoffs.
Extension switch-off keeps its own dependent checks and revokes site grants using the existing
transactional path. Permission influence changes invalidate the existing derived caches after
commit. A switch-on continues to collect no input.

When attaching or retiring a source changes an extension's default, preserve its previous
effective choice if the new source shape authorizes it. Write an explicit choice only where
the prior default would otherwise change and the org has no explicit choice. A retired source
grants no access. Serialize structural changes with the extension install lock and hold its
shared form while writing an org choice.

Store extension intent with the existing component switches. The bundle-off transaction deletes
its own extension switch row and writes the plugin's local off switch together. Clear the extension
row for an explicitly switched-off bundle even when several source items declare the same extension.
Dependency cleanup and platform scope, disable and update commands leave extension switches as
written. The no-source and multiple-source extension defaults remain explicitly opt-in. An
extension stop leaves the bundle and siblings intact. An uninstall disables install-owned
connectors and preserves credentials. A later enable reuses them and respects independent disables.

### Schema

All relations are in `capybara`. This is the complete schema delta. Existing scope inputs
`catalog_items`, `catalog_item_scope_orgs`, `catalog_item_org_switches`,
`component_scope_orgs`, `extension_installs` and `extension_catalog_sources` keep their
current keys and policies. Every org-owned command is bound to its org. Deployment-wide
set-based writes run with `asPlatform` and re-enter org scope for workers.

| Relation | Keys, columns and policy |
| --- | --- |
| `component_org_switches` | PK `(kind, component_id, org_id)`. Replace the 0081 kind check in a new migration to include `extension`. Store the registered extension name in `component_id text`, with the existing `enabled boolean NOT NULL`, `updated_by text NULL`, `updated_at timestamptz NOT NULL` and org FK. An absent row means follow the source/default. Index `(org_id, component_id) WHERE kind = 'extension'` for org reads. Keep the 0182 `org_scope` policy. |
| `catalog_dependency_edges` | Deployment-wide. PK `(item_id uuid, dependency_name text, template_id text)`. `item_version text` pins the source, `template_id` is empty for a manifest dependency, and `dependency_item_id uuid NULL` and `dependency_version text NULL` are either both set or both absent. The reverse index is `(dependency_item_id, dependency_version, item_id)` for resolved rows. Every traversal checks both selected versions and live catalog rows. The projection holds no FK row locks on items while publishing and has no `org_id` or RLS policy. |
| `plugin_effect_work` | New table. PK `(item_id uuid, org_id text)`, with catalog item FK `ON DELETE RESTRICT` and org FK `ON DELETE CASCADE`. `generation bigint NOT NULL CHECK (generation > 0)`, `state text NOT NULL CHECK (state IN ('pending','settled'))`, `generation_started_at timestamptz NOT NULL` records when intent owed the generation. `updated_at timestamptz NOT NULL` also tracks recovery. Partial index `(updated_at, item_id, org_id) WHERE state = 'pending'`. Keep settled rows as generation counters through the lifetime of the pair. Add the 0182-style `org_scope` policy with `USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))`. Enable and force RLS in the migration that creates this table. |
| `plugin_installs` | PK `id uuid`, one row per pair with an unconditional unique key `(org_id, item_id)` replacing the current partial index. Keep org and item FKs and `installed_by`, `installed_at`. `version text NULL` is the last applied version, including while an update or removal fails. `status text NOT NULL CHECK (status IN ('on','install_failed'))`, where `on` requires a version. Existing `error jsonb NULL` must be populated for `install_failed` and null for `on`. Error fields are `generation` (decimal string), `operation` (`install`, `update`, `uninstall` or `dependencies`), `code`, a safe `message`, and `attemptedAt` (ISO timestamp). The pending flag comes from work. Preserve the last failure during pending work, applied ownership during failure, and audit history on settlement. Successful removal deletes the effects row after cleanup and audit. Keep the existing `org_scope` policy. The nullable, unused `upgrade` column stays untouched. |
| `plugin_install_components` | Keep PK `(install_id, kind, ref)` and its cascading FK to `plugin_installs.id`. Retain effect ownership in existing connector and migration records. Remove retired extension enablement entries during conversion. This table has no `org_id`. Resolve access through the org-scoped parent install. |
| `outbox` | Keep PK `id bigint` and the pending uniqueness of `(queue, job_id)`. The writer supplies `queue`, `job_name`, `job_id`, `org_id` and `data jsonb` for each pair. Use the existing timestamps and dispatcher fields and the 0182 `org_scope` policy. |
| `catalog_requests` | Keep PK `id uuid`, `org_id text`, current FK columns and existing 0182 `org_scope` policy. For `kind='enable'` (org stage), extend existing `detail jsonb` with a typed `target` of `{kind,id}` plus the source picker subject where needed. Target kinds are `plugin`, `extension`, `skill`, `agent_template`, `connector_template`, `connector` and `model`. Encode a model ID as the canonical JSON tuple of provider and model so distinct names cannot collide. Convert legacy enable rows to the plugin target from `item_id` and replace pending enable uniqueness with `(org_id, detail->'target'->>'kind', detail->'target'->>'id')`, filtered to pending enable requests. Keep existing pending item uniqueness for the other kinds. |
| Retired state | Copy the selected `extension_org_configs.enabled` rows in A2, then drop the unused column in A4. Preserve its existing PK `(plugin, org_id)`, update metadata and `org_scope` policy. Remove `plugin_scope_sync_failures` (PK `(item_id, org_id)`, existing `org_scope`) after moving the latest effect error to `plugin_installs`. Keep config overrides, secrets and credentials in place. |

Effect rows represent per-org side effects such as migrations and template connectors. A plugin
with no effects needs no install row. Pending work, failed setup, needs configuration and ready
are separate diagnostics. Committed off intent cuts access while cleanup proceeds. A definitive
effect failure surfaces as `install_failed` on the plugin and in the existing admin inbox.

### Set-based work and delivery

1. In the intent mutation transaction, use one `INSERT … SELECT … ON CONFLICT DO UPDATE … RETURNING`
   for affected `(item_id, org_id)` pairs, incrementing each existing generation and setting
   `pending` and `updated_at`. Pass the returned rows to a set-based method on `OutboxService`
   in the same transaction. Use the existing registry and pending uniqueness contract. The
   outbox relay delivers after commit. Select old and new named members,
   explicit plugin and component opt-ins and exceptions, dependency roots, and existing pending, applied or failed
   effects that need convergence. An optional item without any such orgs writes zero work rows.
   An `all` effect change can select all eligible live orgs. A newly created org selects its
   applicable effects, including eligible dependency work. Serialize org creation with scope writes
   that change the candidate set using one transaction-scoped advisory lock through `XactLock`.
   Take it before the existing catalog and org locks. This prevents concurrent org creation and
   a scope expansion from missing each other. Workers use the existing org lock.
2. Use queue `cap-kernel-plugin-effects`, job `plugin-effect` and deterministic job ID
   `<itemId>-<orgId>-<generation>`. Keep the current required fields `{kind:"chunk",itemId,
   orgIds:[orgId]}` with one org per job. Derive the generation from the job ID after validating
   its pair prefix against the payload. The worker takes the existing per-org lock outside DB
   transactions and checks pending state and generation. It re-evaluates `orgUsable`, applies
   effects through the existing idempotent migration and connector paths, and conditionally
   settles only the matching pending generation. The settlement records applied ownership or
   the effect error and sets `settled` in the same transaction. Recheck generation before any
   effect transaction and before publishing the outcome. An in-flight external operation keeps
   its existing intent and ownership record so newer work can reconcile it. A failure to persist
   the result leaves the pair pending. The generation and org lock prevent stale work from
   overwriting a newer outcome.
3. A single bounded worker-only `@LockedInterval` selects stale pending rows by the partial
   index once a row has gone two minutes without an update. Re-owe the same job IDs through
   the outbox and update `updated_at` in that transaction. Keep the generation start time
   fixed so recovery cannot extend the load deadline. Rely on the existing queue and outbox deduplication for
   already-owed work. Pending includes a worker disappearing before settlement or a job that
   cannot apply an enabled extension on this replica. If no live replica reports the desired
   revision as loaded, or the generation is at least five minutes old, settle the install with
   `catalog.not_deployed`. Settled failures remain visible until an ordinary
   intent or deployment change owes a new generation. Keep operational failure reporting in
   the existing inbox. Remove old scope jobs and their recovery path. Template connectors keep
   their existing effect owner.

## SQL cutover

For A2 and A3, take a full `pg_dump` after stopping all kernel roles and other writers.
Migrate the existing database, then start the new roles together. Keep PostgreSQL, Redis and
storage. Rollback uses the dump and previous images. A2 widens the component kind check and
converts the extension switches once in SQL. Its new readers and writers start together. A3
ships in rc.166, converts the effect records before the new worker starts, and keeps the old
failure snapshots for one release.

A4 ships in rc.167 and drops the retired switch column and failure table in 0232. It refuses a
legacy switch write at or after 0228, a failure write at or after 0231, or obsolete ownership and
outbox rows. Older failure snapshots were already converted. The catalog-only drops allow a
rolling upgrade from rc.166. Erasure pauses on those older replicas when the schema fingerprint
changes and resumes on the new replicas. A deployment that skips rc.166 still stops its old
writers for 0228 and 0231. The migrations can run in order within that window. The
[upgrade guide](../../deploy/upgrade.md#plugin-schema-contract) covers both login modes.

- The A2 migration creates the deployment dependency projection. The kernel resolves and
  backfills existing versions before any new role serves reads. It writes the completion
  marker in the same transaction so an interrupted backfill can run again. New catalog
  version publications refresh the projection in their own transaction.

- For a single-source extension whose plugin is installed in the org, an old
  `enabled=false` becomes an explicit stop. A stored on becomes follow. A missing row is follow.
  With the plugin uninstalled, write no extension switch. A stored on without authorized intent
  writes no switch. Builtin and required extensions always follow their locked defaults.
- For genuinely config-declared or multiple-source extensions, keep a stored on only if the
  existing source authorization permits it. A false or absent row follows the default off.
  A retired source never becomes config-declared. Keep update actor and timestamp on copied rows.
  Keep config, secrets and connector credentials.
- In the A3 maintenance window, for each existing effects pair, retain the install ID that owns applied effects and preserve
  its ownership rows. Map a successful install to `on`, and map a failed record or latest
  scope error to `install_failed` with the last error and any still-applied version. Use the
  newest recorded attempt for the error when there are several rows. For an interrupted
  install or uninstall, carry its recorded ownership into the surviving pair and owe work
  from current intent. Seed mismatched and unfinished pairs with the same set-based insert
  and outbox path. Retire undelivered outbox entries for the old scope queue in the migration
  after creating their replacement work. The new worker consumes the new queue. A4 then
  drops the unused legacy switch column and setup failure table.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Catalog module boundary

The common scope writer reduces the catalog module in this batch. The Claude Code translator
move is tracked separately as a kernel-internal refactor. [Issue #1269](https://github.com/capybara-hq/core/issues/1269)

## One Plugins management surface

- **Org admin.** The workspace More entry is Plugins. List the offered, requestable and managed
  entries there. In plugin detail, Overview owns the bundle action and its existing enable or
  uninstall confirmation. The Extension tab has the one extension control, status, and org
  config. The tab never installs the bundle. A stopped extension stays listed while its plugin
  intent is on. Unconfigured and failed setup states explain the next action. Models uses the
  same switch action and confirmation and links to the Extension tab for config. Keep model-level
  controls on Models.
- **Super admin.** Plugins keeps the installed, marketplace, pending and sources flows. The
  Extension tab carries deployment state, permissions and config. Platform scope and org
  diagnostics stay on the plugin's overview or Organizations tab. Show a separate deployment
  extension action only where it controls extension deployment state.
- **Extensions without a single canonical plugin.** Both Plugins lists have a filtered section
  for deployment extensions and shared extensions. Their detail in the Plugins route family
  owns the same Extension tab. Source plugins link to it when more than one supplies it.
  These entries have no fabricated package, install or bundle switch. Admin lists explain why
  required or builtin switches are locked.
- **Members and guests.** The management pages require org admin or super admin access,
  including direct URLs and route prefetch. Contribution pages under `/p/…` and
  `/admin/p/…` keep their own audiences. Members retain a point-of-use request on an offered
  capability that is off and that their org admin can enable. Connector, agent-template and
  model pickers show the item in an unavailable state with **Ask to turn on**. The normal
  selectable set still contains only usable, ready capabilities. A request selects the actual
  owning switch, such as an off bundle, a stopped extension, a disabled component or an
  individually disabled model or connector. The kernel resolves the target from the picker
  subject and role. Show a pending state and reuse the org admins' inbox and member decision
  notices. Approval applies the same authorized switch and owes effects. Scope-hidden,
  platform-blocked, unshared and builtin-locked capabilities offer no request. The server
  checks eligibility at request and decision time. Each picker projection only exposes authorized
  candidate labels, request availability and pending state through its existing query. If the required switch changes while the request
  is pending, cancel it so the requester can submit the current target. The management page is unnecessary for the
  member flow.
- **Platform nav.** Four groups: Operations (Overview, Inbox, Audit), Access (Accounts,
  Organizations), Capabilities (Plugins, Skills, Agents, Connectors, Models)
  and Settings (Themes, Deployment settings). Agents and Connectors open their instance lists at
  `/admin/agents` and `/admin/connectors`. Templates are the second tab on each page (maintainer
  decision 2026-12-04). Contributed platform pages live in Capabilities
  after core entries and use their existing collision handling. Compact management screens
  stay pushed pages with shell back. Management pages do not enter the chat drawer.
- **Layout A.** Put the Extension controls and config first in one column. Keep summary facts
  below. Use the design `Switch` (`SwitchField` where state text helps) and its disabled form
  for locks. On compact the app shell owns the back action for the pushed page.
  The mockups include the Plugins list with locked builtin and failed-setup rows.

Use `ListPage` with `DataTable` for lists and the existing detail nameplate, tabs and
`FormSection` for configuration. Match query keys and shell authorization through route prefetch
and invalidate Plugins, Models, request state and capability projections from the shared mutation.
Use existing design primitives through all sizes. Pass translated human labels to UI messages.
Examples follow.

| Context | English | 中文 |
| --- | --- | --- |
| Bundle action | Disable plugin | 停用插件 |
| Extension action | Turn off extension | 停用扩展 |
| Extension confirmation | This organization will lose access to the features this extension provides. The plugin stays installed and settings are kept. | 本组织将无法使用此扩展提供的功能。插件仍然安装，配置会保留。 |
| Request | Ask to turn on | 申请启用 |
| Request pending | Request sent to organization admins | 已向组织管理员发送申请 |
| Setup failed | Setup failed in this organization | 未能为此组织完成设置 |
| Missing provider | Enable a provider for this feature first | 请先启用此功能的提供方 |
| Unapproved browser code | This plugin contains undeclared browser code. Ask the publisher for a new package. | 此插件包含未声明的浏览器代码。请向发布者索取新的安装包。 |

## Routes and acceptance

Keep current HTTP and Platform operations where the action survives the page move. Plugin
bundle and scope actions remain under catalog/plugin routes and corresponding `plugins.*`
operations. Component scope and switch routes use the shared domain service. Extension switch
and config routes and `extensions.*` operations keep their distinct semantics. Add
`POST /api/v1/orgs/:orgId/catalog-requests/enable` for a picker subject and a corresponding
`plugins.request-enable` Platform operation. Both use the same DTO, `catalog.request`
authorization and request service. The existing decision route and operation use the same
revalidated target and shared writer. Return the current pending request on a duplicate and
invalidate request state on a decision. Carry forward currently offered org-to-platform requests.
Any changed schema updates the shared DTO, operation input and web mirror together. Remove
the paired operation or explicit exclusion with a removed HTTP route. Retarget management and
inbox handoffs to Plugins or the capability picker. Keep the image transport exclusions.

Acceptance includes point/batch/preview parity, request and share boundaries, dependency diamonds,
SQL conversion, generation races, one outbox row per pair, indexed recovery of stale pending work,
zero unrelated optional work, switch resets only on org plugin-off, managed failure diagnostics,
Platform parity, and bilingual three-width list and detail coverage.

## AGENTS.md rules touched

- **Plugins and the catalog** updates the lines beginning “A platform item's scope” and “Install,
  upgrade and enable” to name the single intent evaluator, the independent component switch and
  the separate per-org side-effect record.
- **Extensions** updates “An extension call made for an org carries config” with the org intent
  and separate execution gates. The line about org-owned tool policy stays under its current rule.
- **Web UI** adds the Plugins management surface and guarded route to the page template and query
  cache rule. **Mobile and shells** keeps adaptation in the design template and shell.
- **Multi-replica discipline** applies “Writes run in @Transactional() methods” and the deterministic
  queue ID rule to the single scope writer and persisted effect work.
- **Migrations** applies “applied files are immutable” and the kernel schema and RLS rule to the
  stopped-role cutover. **Platform tool** applies “change a route's input = change the
  shared schema” to the affected routes.
- **Before 0.1.0** applies the direct format change during the stopped-role SQL cutover and keeps
  applied migrations immutable.
- **How work is done** applies “Design before code for larger changes” and its
  `## AGENTS.md rules touched` requirement, enforced by `pnpm check:agent-docs`.
