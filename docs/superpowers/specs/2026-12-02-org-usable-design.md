# Organization plugin and component enablement

Batch 5 proposal. The maintainer selects a layout and approves this design before implementation.
The [implementation plan](../plans/2026-12-02-org-usable.md) and
[interactive mockups](2026-12-02-org-usable-mockups.html) accompany it. Compare the
[organization admin layouts](2026-12-02-org-usable-org.png) and
[platform admin layouts](2026-12-02-org-usable-admin.png). Open the HTML from a checkout to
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
After a genuine off-to-on plugin transition the extension follows the plugin again. Org config,
secrets and connector credentials survive an uninstall. Keep org policy denials from
[#1232](https://github.com/capybara-hq/core/pull/1232) effective, including saved unavailable tool
keys.

This proposal amends the component design §5 scope table, rules 5 and 7, and §9. A non-builtin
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
and usable, and it supplies the dependent label in its row. Pending uploads remain owner-only. Preserve role-based disabled diagnostics for
admins and hide disabled rows from member projections. Org-owned content follows its existing
owner policy. Use the same projection at discovery and the direct icon and guide routes. Member
use of a capability and its icon is independent of access to management pages.

Deployment desired state and permission approval, availability on the serving replica, valid
effective config, provider dependency and cardinality checks, and model, tool and connector
policies gate execution separately. They are checked at the existing call boundaries. Content
lists and runtime readers read intent immediately after a committed write. An extension's own
org setup prerequisite is a readiness gate where its handler needs initialized data, and a
template connector is callable only when the concrete connector is ready. These resource checks
cannot grant org intent. Client listings, asset delivery and UI contributions use the same
intent and keep their existing client approvals. Check use again wherever a stale cache could
authorize a call.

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

Store extension intent in an org-scoped switch relation keyed by `(org_id, extension_name)`.
It is a component switch with an absent value for follow/default. Reuse the component switch
read and write path, with that key as the extension adapter. Keep config overrides and secret
storage in their existing relations. Never feed their presence back into the intent evaluator.
An extension stop does not alter plugin, skill, template or connector records. Plugin uninstall
disables install-owned connectors without deleting their credentials. Re-enable reuses them and
respects a person's independent disable. Shared dependencies and independently scoped components
remain effective whenever their own intent says so.

`plugin_installs` and its component ledger represent per-org effects such as migrations, managed
connector lifecycle and ownership of rollback. Treat `on` as a successfully applied effect set
with its version, and `install_failed` as a durable unsuccessful attempt carrying operation,
generation, time and actionable error. In-flight work has a visible pending state owned by the
work record. Keep the last failed attempt available during retry and the previously applied
version and ownership while an update or removal fails. Clear an open issue after a verified
success or cancellation and preserve history in audit. An item with no org effects needs no
install row. A failure never flips org intent or wipes resources that predate the attempt.
The UI can show pending setup, failure with retry, configuration required, and ready as distinct
outcomes. A disabled intent cuts access before cleanup succeeds, even after a failed uninstall.

### Candidate work and delivery

- A mutation records only affected effects in PG with its outbox wake in one transaction. Build
  candidates from indexed sets: prior and new named lists, local opt-ins or exceptions, affected
  dependency roots, and existing pending, applied or failed effects that need converging. An
  optional item with no such pairs owes no org work. Transitioning from `all` to `optional` also
  visits old effect owners so their cleanup is owed. An effect change that applies to every eligible org for an `all` item may enumerate live orgs. A new org considers applicable `all`, named and dependency work.
  Content-only items with no per-org effects create no per-org job.
- Retain the existing item and org job envelope where a large candidate set needs planning.
  Store planning progress in PG and materialize bounded pages with their cursor, work records
  and outbox rows in one transaction. Order by stable keys and use a committed generation and
  fixed bounds. A newer generation revisits changes beyond an earlier page's snapshot, including a
  concurrently created org (its own org-created wake covers the other side). Advance the cursor
  only after work is recorded. Job payloads keep their current required fields. Use the current
  chunk envelope with one org for isolated pair execution. Use deterministic IDs made from the
  work identity, generation and persisted wake sequence, with no colon.
- The worker uses the existing per-org `LockService` outside transactions. Under the org/catalog
  lock, claim the current generation and re-read `orgUsable` and effect progress. Fence commits
  against the claim and lease. Persist intent before external actions, use the existing
  idempotent install and connector operations, and recheck before settling. A late or duplicate
  job cannot overwrite a newer intent or delete another attempt's resources. An unloaded replica
  defers within the queue retry policy. It never applies a weaker final-attempt path.
- Keep a durable planning or pair work record until it succeeds, is superseded, or records a
  failure. On exhaustion record the last failed pair attempt as `install_failed`, or park planning
  failure with its last cursor and the existing admin failure/retry surface. A single bounded
  worker-owned recovery tick reads only indexed due/expired work records, renews a wake through
  the outbox and records exhaustion if a worker disappeared before settling its last claim.
  It never scans the catalog/org cross product or retries terminal entries automatically.
  Keep the admin inbox for failures and reuse dead-letter actions for planning. Add a scoped
  pair retry command for failed setup. Remove the old chunk loop,
  silent pair-error path, last-attempt override and overlapping scope recovery paths.
  Existing template connector lifecycle signals still go to the connector reconciler.

## SQL cutover and rollout

Use the next available kernel migration number at each merge. Applied files are immutable.
Expansion copies intent once in SQL while old API, gateway, worker and other writers are stopped
for the cutover. Keep PostgreSQL, Redis and storage. Take a backup of PG and record the running
images before cutover. Drain old scope work or transactionally map outstanding owed or failed
work into the new ledger during expansion. Include the remaining outbox and queued-job inventory
in release verification. Keep the existing required job fields, and never clear a Redis store or
an unrelated queue. Start only the new writer and reader after expansion. There is no dual
read/write path. Drop the retired column in a subsequent contract release once no deployed code
uses it.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Compare old authorized extension memberships and the new intent side by side in a disposable
  fixture and a read-only deployment preview. Required and live builtin extensions ignore old
  rows. For one eligible plugin source, preserve explicitly stopped extensions, convert on to
  follow, and distinguish a row left by an old uninstall from an intentional stop on an installed
  plugin. For config-declared and multiple-source cases, preserve an authorized explicit on or off.
  Off outside scope cannot become on by conversion. A previously stored on without authorized
  intent is reported and must be reviewed. Report a currently-installed extension with a missing
  old enablement row as a discrepancy to review before release. Never infer enablement from
  secrets. Preserve actor and timestamp where present.
- Snapshot the old applied effect inventory and failures, then map them to applied ownership and
  last attempt. Include `installing` and failed/uninstall/upgrade cases. Preserve connector and
  migration ownership, map retired extension-only ledger entries in SQL, and owe pending effect
  work with deterministic IDs directly into the migration's outbox. Require exact retained
  ownership and reviewed intent deltas before enabling regular traffic. Rollback across expansion
  restores the pre-cutover database backup and previous images.

## Catalog module boundary

Collapse the duplicated scope machinery first. Move the pure Claude translation and Claude
marketplace normalization out of the catalog in a separate implementation PR in this batch.
Keep a toolchain-owned leaf workspace package under `packages/plugin-tools/` with a narrow export
for pure translation. The kernel and `plugin-tools` may consume it. The main plugin-tools
package already imports the kernel for pack and check, so a direct reverse dependency would
cycle. Include the leaf in the normal publish and build order with the kernel dependency.
Keep fetching, URL network policy, staging, review authorization and persistence in the kernel.
Port pure policy helpers or supply already validated inputs through adapters. Preserve canonical
tree bytes, report order, redaction, digest and review hash, and all existing import refusals.
Record the before/after catalog line count. Keep SDK public reports unchanged unless a separately
reviewed public contract change is needed.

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
- **Members and guests.** No Plugins or Extensions management nav items or pages, including
  hand-typed links and prefetched payloads. Keep normal capability use and current authorized
  read projections used by model pickers, client surfaces, icons and setup. The web checks
  permission before loading management queries and uses existing access-denied behavior.
  Management operations keep their own server authorization. Review all existing setup,
  marketplace, inbox, Models, security and Platform links before retiring old page paths.
  Contribution pages under `/p/…` and `/admin/p/…` keep their own audiences.
- **Platform nav.** Four groups: Operations (Overview, Inbox, Audit), Access (Accounts,
  Organizations), Capabilities (Plugins, Skills, Agent templates, Connector templates, Models)
  and Settings (Themes, Deployment settings). Contributed platform pages live in Capabilities
  after core entries and use their existing collision handling. Compact management screens
  stay pushed pages with shell back. Management pages do not enter the chat drawer.
- **Layout decision.** Mockup A puts the Extension controls first in a linear form. Mockup B
  keeps a summary beside the controls when the design template fits and moves the summary
  below the controls at smaller widths. Both show the same roles, four groups and control
  semantics. Each shows the platform and org views in expanded, medium and compact forms.
  The maintainer selects one before implementation. Both layouts were rendered in Chromium and
  WebKit at 1,184, 768 and 390 pixels for both admin roles and both screens. Review covered
  English/light, Chinese/dark, horizontal overflow, compact targets and the extension-off
  confirmation leaving the bundle on.

Use `ListPage` with `DataTable` for lists and the existing object detail nameplate with tabs and
`FormSection` for configuration. Option B adapts with the design package's container-fit
template. Match query keys and initial shell authorization through route prefetch and invalidate
all affected Plugins, Models and capability projections from the shared mutation. Use existing
design primitives through all sizes. Pass translated human labels, never manifest keys, to UI
messages. Examples follow.

| Context | English | 中文 |
| --- | --- | --- |
| Bundle action | Disable plugin | 停用插件 |
| Extension action | Turn off extension | 停用扩展 |
| Extension confirmation | This organization will lose access to the features this extension provides. The plugin stays installed and settings are kept. | 本组织将无法使用此扩展提供的功能。插件仍然安装，配置会保留。 |
| Setup failed | Setup failed in this organization | 未能为此组织完成设置 |
| Missing provider | Enable a provider for this feature first | 请先启用此功能的提供方 |
| Unapproved browser code | This plugin contains undeclared browser code. Ask the publisher for a new package. | 此插件包含未声明的浏览器代码。请向发布者索取新的安装包。 |

## Routes and acceptance

Keep current HTTP and Platform operations where the action survives the page move. Plugin
bundle and scope actions remain under catalog/plugin routes and corresponding `plugins.*`
operations. Component scope and switch routes use the shared domain service. Extension switch
and config routes and `extensions.*` operations keep their distinct semantics. Add
`POST /api/v1/orgs/:orgId/catalog/:itemId/setup/retry` and `plugins.retry-setup` over the same
service and shared schema. Use the bundle switch authorization and offer gate. An org admin can
retry recorded setup for that org only. If the failed attempt is stale or already retried, return
the current state without owing another wake. Cleanup and planning failures remain available to
super admins in the existing operator surface. Any changed
schema updates the shared DTO, operation input and web mirror together. Remove the paired
operation or explicit exclusion with a removed HTTP route. Retarget management handoffs to
Plugins and the Extension tab, including existing inbox failures. Test browser and Platform
authorization, previews, action meaning, visible results and handoff parity. Keep the image
transport exclusions for icon endpoints.

Acceptance includes table-driven point/batch/preview parity, share and request boundaries,
dependency diamonds and disabled dependencies, SQL fixture conversion, fresh and inherited
scope transitions, replica races and stale claims, durable final-attempt loss recovery, zero
optional off-target writes, user-stopped extension across update, one real switch across Plugins
and Models, non-admin deep-link refusal and no management prefetch, bilingual copy and all
three size classes. The plan names the fixtures and gates.

## AGENTS.md rules touched

- **Plugins and the catalog** updates the lines beginning “A platform item's scope” and “Install,
  upgrade and enable” to name the single intent evaluator, the independent component switch and
  the separate per-org side-effect record.
- **Extensions** updates “An extension call made for an org carries config” with the org intent
  and separate execution gates. The line about org-owned tool policy stays under its current rule.
- **Dependency direction** updates “`kernel` -> `plugin-sdk`” and “`plugin-tools` -> `plugin-sdk`, `kernel`”
  to include the toolchain-owned pure translation leaf.
- **Web UI** adds the Plugins management surface and guarded route to the page template and query
  cache rule. **Mobile and shells** keeps adaptation in the design template and shell.
- **Multi-replica discipline** applies “Writes run in @Transactional() methods” and the deterministic
  queue ID rule to the single scope writer and persisted effect work.
- **Migrations** applies “applied files are immutable” and the kernel schema and RLS rule to the
  expansion and contract sequence. **Platform tool** applies “change a route's input = change the
  shared schema” to the affected routes.
- **How work is done** applies “Design before code for larger changes” and its
  `## AGENTS.md rules touched` requirement, enforced by `pnpm check:agent-docs`.
