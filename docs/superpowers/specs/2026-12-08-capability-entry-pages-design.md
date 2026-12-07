# Capability entry pages, extensions list and navigation groups

Draft for maintainer selection. Refs #1652. This design and its seeded `/dev/ui` prototype precede the implementation plan.

## Three levels of control

| Level | Owner and control | Effect when turned off |
| --- | --- | --- |
| Plugin package | Platform package page owns enable, disable, update and rollback. Org package page controls this org's use within platform scope. | The package stays in its inventory. Existing package scope and revision admission determine which components can serve. The extension inventory still shows an installed extension, with the effective package block when applicable. |
| Extension | Extension page owns desired run state, configuration and diagnostics. The org extension page owns the existing org switch and permitted overrides. | The extension still appears in the inventory. All its supplied items disappear from capability pages at the affected scope, including items already off. Failed, stopped and unconfigured extensions are diagnosed in the extension inventory. |
| Capability item | The capability page owns availability of a registered item in its applicable scope. A provider row opens extension configuration, and its switches affect only the named provider or child items. | The row stays visible to the admin who can re-enable it. The item drops out of effective pickers, defaults and dispatch at that scope. Sibling points from the same extension can keep serving. |

Store intent separately at each level. Turning an upper level back on re-evaluates the saved lower-level choices against current registrations, scope, grants and config. If Slack login is off while Slack directory sync is on, both items disappear when the extension stops. Restarting it makes both rows visible again and keeps sign-in off. A provider switch also preserves its child choices. Across scopes, an org can narrow availability and select defaults from what the platform and its package scope permit. A capability query must distinguish registered items from effective availability and cannot infer either from the manifest alone. A running extension with a capability-specific discovery error, such as a model vendor listing failure, has a provider row with an error that links to its extension.

## Capability inventory

The extension point registry in `packages/plugin-sdk/src/extension-point.ts` defines the 15 versioned contracts below. API paths omit `/api/v1`, and `O` stands for `/orgs/:orgId`. Names and routes in the entry columns are proposed. Platform capability routes share `/admin/capabilities` and org capability routes share `/capabilities`. Registry-only rows stay discoverable from the extension's capability list and, where relevant, the existing consumer UI.

| Extension point | Platform entry | Org entry | Item and current kernel support | Kernel gap or decision |
| --- | --- | --- | --- | --- |
| `model-provider@2` | 模型 `/admin/capabilities/models` | 功能 › 能力 › 模型 `/capabilities/models`, from `/settings/models` | Provider and model. Platform `GET /admin/models` projects provider state and models. `PATCH /admin/models/:provider/disabled` and `PATCH O/models/:provider/disabled` persist model IDs disabled at each scope. | An independent whole-provider item switch needs persisted state and runtime enforcement. An extension run switch or disabling all currently known models cannot represent it. Preserve the disabled model sets and existing impact preview/reporting. |
| `identity-source@1` | 登录方式 `/admin/capabilities/login-methods` | — | One external login method per current extension key, with visibility, order and provisioning through `GET /admin/login-sources`, `PUT /admin/login-sources/:plugin` and `PUT …/order`. The admin response includes saved entries for unloaded extensions. | Filter the capability projection by registration. Keep built-in password/bootstrap behavior and existing sign-in lockout safeguards. Stable method IDs and a migration are needed only if one extension later exports multiple methods. |
| `channel@1` | 渠道 `/admin/capabilities/channels` | 功能 › 能力 › 渠道 `/channels` | Platform channel provider and org connection instances. `O/channels` reads and mutates connections. `GET /admin/extensions/:name/channel-connections/summary` reads deployment-wide counts and failures. | Add independent provider availability enforced for new connections, ingress and outbound delivery. Retain existing connection records and configuration during a pause. |
| `directory@1` | 通讯录 `/admin/capabilities/directory` | 组织 › 成员 `/settings/members?tab=directory` | Directory provider and per-org sync status. `GET /admin/extensions/:name/directory/orgs`, `GET O/extensions/:extension/directory` and `POST …/sync` already exist. | Add independent platform provider enablement enforced by manual and scheduled sync. Preserve status and membership on pause. Add an org availability switch only if org admins need to pause independently. Manual sync remains an org members management action. |
| `web-search@1` | 网页工具 › 网页搜索 `/admin/capabilities/web-tools?tab=search` | 功能 › 能力 › 网页工具 `/capabilities/web-tools?tab=search` | Search provider. `GET O/extension-points` returns candidates, stored default and effective provider. `PUT O/extension-points/:point/default` writes the org default, and `GET …/available` exposes effective availability. | Add independent platform availability and platform default. Feed both into the shared resolution used by availability and execution. |
| `web-fetch@1` | 网页工具 › 网页读取 `/admin/capabilities/web-tools?tab=fetch` | 功能 › 能力 › 网页工具 `/capabilities/web-tools?tab=fetch` | Fetch provider. Same org endpoints as web search, with its own point key and selection. | Same gap as search. Scope state by point so disabling fetch leaves search intact, even on the same extension. |
| `device-provider@1` | 设备 `/admin/capabilities/devices` | 组织设置 only if exposing the org default. Personal devices stay at `/devices`. | Sandbox provider. `DeviceProviderSelection` resolves registered providers, org eligibility and platform/org default for new devices. `PATCH O/settings` accepts `deviceDefaultProvider` and `O/devices` operates instances. | Add a provider availability read/write for new provisioning. Preserve fixed provider binding, existing-device lifecycle and cleanup. See decision 4. |
| `object-store@1` | 设置 › 存储 `/admin/storage` | — | Single deployment provider. `StorageService` uses the loaded registry entry. | Expose redacted effective provider and health/front-door availability. Recommend no free toggle for the active store. Binding or replacing the store needs a separate data-preserving cutover design. |
| `push-provider@1` | 设置 › 推送 `/admin/push` | —. Personal preferences remain personal. | Delivery provider. `PushProviderHost` uses the registry. `/me/push-registrations` and `/me/push-preferences` manage personal registrations and preferences. | Add independent deployment enablement checked during advertising, registration and delivery. Keep existing sealed registrations for re-enable and define how jobs queued before a pause settle. |
| `connector@1` | Extension detail. Connector resources stay at `/admin/connectors`. | Resources › 连接器 `/connectors` | Connector instances and templates. `/admin/connectors` reads/patches instances. `O/connectors` manages org instances and `GET …/kinds` projects loaded protocol kinds. | Recommend keeping protocol diagnostics on extension detail. A protocol-wide switch would require runtime and creation enforcement. |
| `counter@1` | 设置 › 用量 `/admin/usage` | — | `GET /admin/overview/usage` already returns run and model totals. The SDK names the counter point. The existing isolated-extension usage telemetry has its own backing table. | Implement the counter consumption and aggregation contract for extension-fed figures, then expose read-only source and data-freshness diagnostics on Usage. Keep billing totals separate from counters lacking accounting guarantees. |
| `file-preview@1` | 文件预览 `/admin/capabilities/file-previews` | 功能 › 能力 › 文件预览 `/capabilities/file-previews`, from Appearance | A provider can register multiple previewer IDs. `GET O/file-previewers` and `PUT O/file-previewers` already read/write org order and disabled IDs in `file_previewers`. | Add platform provider availability. Apply it to preview resolution and the org projection while preserving order and per-previewer intent. Move the existing org editor into the hub and keep member reads. |
| `context@1` | 上下文 `/admin/capabilities/context` | 功能 › 能力 › 上下文 `/capabilities/context` | `PluginContextService` reads all eligible providers via `ExtensionPointDefaults.providersFor(org, "context")`. | Add platform and org point-specific availability enforced at run-start. Preserve replay and log model-visible input. |
| `trigger-source@1` | 触发源 `/admin/capabilities/trigger-sources` | 功能 › 能力 › 触发源 `/capabilities/trigger-sources` | `GET O/automations/event-sources` lists serving sources. `PATCH O/settings` writes `automations.eventSourcesOff`; dispatch and source admission use it. | Promote the existing org choice to this entry. Add platform source availability, honor both gates at authoring, acceptance and dispatch, and define what is skipped for existing subscriptions during a pause. |
| `conversation-target@1` | 本机智能体 `/admin/capabilities/local-agents` | Existing conversation/device surfaces | `GET O/conversation-targets` resolves personal targets from eligible providers. Availability currently follows extension state. | Add provider availability for new conversation starts. Define resume, mirroring and running conversation behavior. Preserve account and device authorization. |

Theme contributions and compiled client UI replacements sit outside the point registry. Keep theme and branded appearance management under 设置 › 主题 at `/admin/themes`, with existing org/personal appearance selection. Keep contributed platform pages as separate items after 能力 in 功能. 技能, 连接器 and 智能体 aggregate items from plugin packages and items people create.

### State and API boundaries

Use the point's existing state when it exists. For new item states, key by extension and point, plus a stable item ID only when the point exports several items. Keep stored and effective state distinct. Read desired state and eligible registration snapshots through a role-scoped projection. Apply the same eligibility at dispatch, including after replica changes. Writes should invalidate subscribed projections and record actor, scope, point and item in audit. They leave configuration, grants, extension lifecycle and package scope with their existing owners. Design transactional and repeatable writes with the implementation plan.

For web tools the proposed default order is eligible org override, eligible platform default, then the existing sole-candidate behavior. If several eligible providers remain and neither default applies, show that a choice is needed. Keep an unavailable stored choice visible as an explanation to the relevant admin without showing the stopped provider as a selectable item. Directory status uses the existing paged org view. Platform rows link to authorized org details, and manual sync remains on the org side. The org marketplace can use `GET O/catalog` for scoped imported items and `PUT O/catalog/:itemId/switch` for existing enablement. The current marketplace entries/requests routes expose external discovery; see decision 3.

## Navigation and routes

| Audience | Today | Proposal |
| --- | --- | --- |
| Super admin, platform console | 运营 › 概览、收件箱、审计日志. 账号与组织 › 账号、组织. 功能 › 插件、技能、智能体、连接器、模型 and extension pages. 设置 › 主题、部署设置. Market and sources are below 插件. | Keep 运营 and 账号与组织. 功能 › 市场、插件、扩展、智能体、技能、连接器、能力, then contributed platform pages. 设置 › 主题、推送、存储、用量、部署设置. |
| Org admin or owner, workspace | 新会话、智能体、自动化、个性化 › 技能、连接器、渠道、插件 (market is a tab). 更多 › 文件、设备、评估与运行. Org gear opens settings including 成员 and 模型. | Rename 个性化 to 功能 with the same entries in the same order as the platform's 功能 group. Keep the workspace's primary 智能体 shortcut and org gear. The latter leads to 组织 › 成员 › 通讯录同步. |
| Org member | 新会话、智能体、自动化、个性化 › 技能、连接器、渠道、插件 (read-only). 更多 › 文件、设备. | Rename 个性化 to 功能. Show read-only 插件 and 扩展, then 智能体、技能、连接器、能力. 能力 exposes the member's own channel connections where allowed. Keep existing member actions in the workbench. Guests keep their reduced experience, and the independent super admin role controls console access. |

| 功能 destination | Platform | Org admin | Org member |
| --- | --- | --- | --- |
| 市场 | Browse/import and manage sources | Browse scoped imports and enable for the org | Hidden |
| 插件 | Imported packages and revision controls | Installed and org-owned packages, scope-permitted enablement | Read scoped package projection |
| 扩展 | All installed extensions, runtime diagnostics and config | Org-effective inventory, switch and own config when allowed | Read scoped inventory and extension detail with the existing member projection |
| 智能体 | Platform inventory and templates | Workspace inventory and permitted creation | Workspace inventory and permitted creation |
| 技能 | Platform catalog and management | Org and contributed skills | Existing personal and shared access |
| 连接器 | Platform instances and templates | Org instances and templates | Existing allowed connections and personal credentials |
| 能力 | 模型、渠道、网页工具、设备、登录方式、通讯录、文件预览、上下文、本机智能体、触发源 | 渠道、模型、网页工具、文件预览、上下文、触发源. Device defaults can remain under org settings. Directory sync stays with 成员. | 渠道 for permitted personal connections and read-only 文件预览. Models remain discoverable in tasks and pickers. No org availability write. |

**Capability hub.** Use the existing SettingsPage and SectionNav. Expanded puts the capability menu in a left column and the active point's content beside it. At 768 the shell becomes an icon rail and the template stacks the section menu above the content. The ten entries take more vertical space in medium, which is visible in the prototype. At 390 the section menu becomes a horizontally scrolling row with the active page revealed. Web tools keep Search and Fetch tabs inside the content. The admin sidebar highlights 能力 on every capability sub-route. The org hub uses its role-filtered 功能 and 能力 navigation, while the platform hub uses its capability menu. Existing management access on touch remains a product decision. The compact catalog previews show the template even on touch.

| Current | Proposed destination |
| --- | --- |
| `/admin/plugins/market` | Redirect to `/admin/marketplace`; keep valid search/source query. |
| `/admin/plugins/sources` | Redirect to `/admin/marketplace/sources`. Market source management belongs with the market; reuse existing `/admin/marketplaces` APIs. |
| `/admin/plugins`, `/admin/plugins/:itemId` | Same addresses for imported packages and package detail. Links to extension detail use `/admin/plugins/extensions/:name`. |
| Extension detail only | Add index `/admin/plugins/extensions`, with static route precedence over the package ID and extension name. Details stay at their existing URLs. |
| `/admin/settings#login-methods` | Add `/admin/capabilities/login-methods`. Keep a linked anchor in deployment settings for old fragment bookmarks (server redirects cannot read the fragment). Retain `LoginMethodSheet` actions and link to extension configuration. |
| Org `/plugins` in-page market tab | Move marketplace to `/marketplace`; `/plugins` stays package inventory. Add `/plugins/extensions` for the org-scoped extension inventory. Existing in-page tab has no own address. |
| `/settings/models`, `/settings/models/:plugin` | Redirect to `/capabilities/models`, `/capabilities/models/:plugin` respectively. Preserve valid query. |
| `/admin/models`, `/admin/models/:plugin` | Redirect to `/admin/capabilities/models` and its provider detail. Keep existing API paths. |
| `/settings/appearance#file-previewers` | Keep Appearance and link from its old anchor to `/capabilities/file-previews`. |
| `/settings/automations` | Keep the settings page and link from its former Event Sources placement to `/capabilities/trigger-sources`. |
| `/admin/capabilities`, `/capabilities` | Land on the first allowed secondary entry, with stable sub-routes and a role-aware active item. |
| Existing channels, devices, connector, theme and member routes | Keep their routes. Directory is a route-backed tab on Members. |

New links should target canonical pages. Use simple web redirects for moved routes before 0.1.0, without keeping duplicate page implementations.

## Extension list and capability pages

Use a ListPage and DataTable for the extension inventory. One row per installed or configured extension, including ones that never reached a serving replica. Show display name, run state and sanitized reason, capability names, linked package(s), and running version. A failed trust admission or other failure sorts first, needs config next, then remaining rows by name with a stable ID tie-break. Search by extension or package name and filter by state or capability. Reuse `GET /admin/extensions` for declared points, desired state, replica observations and versions. Reuse catalog item links for package provenance. Add a redacted blocker projection or server-side sorting and paging if the list payload needs them. Keep retained data from uninstalled extensions in its existing management flow. The inventory links to extension detail for remediation and version changes belong on the package. Show an attention summary and keep state readable in compact row slots.

Start each capability view with one row per eligible providing extension, a linked display name, current item state and domain-specific controls. Group web search and extraction with tabs. Device rows describe new provisioning. Login keeps ordering and provisioning in the existing sheet. Directory exposes per-org outcomes with last run state and a link to the Members view. Storage shows one active provider and its status. Market uses tabs for browse and sources. Expanded and medium use the design templates and admin shell. Compact uses grouped table rows, shared tabs and the standard navigation entry. Empty states link to Extensions or Market where eligible. Product queries and mutations must cover loading, empty, failure, pending and invalidation after any layer changes.

## Open questions and recommendations

1. **Group label.** Keep 功能 at both scopes. 管理 is a possible platform alternative but reads as admin-only in the workspace. 工作台 fits everyday workspace tasks but gives weak cues for marketplace and extension administration.
2. **Org visibility.** Keep the same 功能 destinations across scopes. Recommend read-only package and extension inventory for members, using the existing scoped member projection and excluding diagnostics, credentials and switches. Keep personal devices in 更多 and org directory state under Members.
3. **Org marketplace boundary.** Use scoped imported packages as the enableable market. Decide whether to keep external-request discovery in a separate admin-only view. Recommend keeping that existing workflow as a secondary request entry while documenting the difference between requesting and enabling.
4. **Impact of provider controls.** Device switch blocks new provisioning and leaves bound devices manageable. Storage begins with a health view and a link to config, without an interchangeable store switch. Directory pause preserves people and last sync. Push pause retains registrations and skips pending delivery while paused.
5. **Trigger sources.** Include the platform and org entries because the org already has an independent source switch. Keep automation authoring on 自动化 and move just source availability. Recommend adding platform enforcement in the existing event resolution paths.
6. **Defaults and stop diagnostics.** Use the web default order above. Keep stopped extension rows and redacted reasons in Extensions. Record under the capability view when a saved default became unavailable while omitting it from choices.

## Prototype

All routes below start with `/dev/ui/pages/proto-cap-`.

- Platform navigation and capability hub: `nav`, `hub`. Extensions and Market: `extensions`, `extension`, `marketplace`, `market-sources`.
- Capability sections: `models`, `channels`, `web-tools`, `web-fetch`, `devices`, `login`, `directory`, `previews`, `context`, `local-agents`, `triggers`.
- Settings: `push`, `storage`, `usage`.
- Org administrator: `org`, `org-market`, `org-extensions`, `org-models`, `org-previews`, `org-channels`, `org-web-fetch`, `org-context`, `org-triggers`, `org-directory`.
- Org member: `member`, `member-channels`, `member-previews`, `member-extensions`.

Capture each route at 1280, 768 and 390 in light and dark. Compare the platform hub, org admin and member views side by side. The prototype uses seeded fixtures and existing design components.

## AGENTS.md rules touched

- **Web UI and mobile.** Use only design templates and components, shared responsive behavior, zh/en product translations, and role gates in the views and route-table prefetch. Keep table pagination and filters in the URL for paged projections. Extension pages remain the configuration entry. Update the navigation and active-route invariants together when implementing the hub.
- **Kernel and multi-replica discipline.** New API DTOs follow kernel conventions and Platform operation parity. Capability writes are transactional and audited, and any owed work uses the outbox. Org reads and writes use the org scope; a deployment summary uses marked platform scope. Any new org table ships enabled and forced RLS in its migration.
- **Extensions and plugin scope.** Existing extension grants, trust tiers, package revisions, org overrides and catalog scope remain inputs to effective availability. A new allow/deny operation must respect the existing interactive approval and narrowing boundaries.
- **Models, devices, replay and storage.** Enforce model denies at selection and execution. Device provisioning preserves provider binding and project/storage boundaries. Context changes require replay assessment. Storage cutover must preserve object identity and presigned upload enforcement.
- **Channels, directory, connectors and push.** Preserve channel ack and gateway ownership, existing directory sync authorization and outbox scheduling, connector protocol boundaries, and push token secrecy, job ownership and payload rules.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
