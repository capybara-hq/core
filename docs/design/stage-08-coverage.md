# Stage 08 adoption observations

[Coverage rules](spec.md#99-route-and-plugin-coverage) · [Delivery plan](../superpowers/plans/2026-12-25-capybara-design-adoption.md)

## December 30 checkpoint

The [template inventory](spec.md#99-route-and-plugin-coverage) and the App Router
file list at core `fb775c5d5` agree on all 112 paths below. The 19 plugin cases cover
four organization page registrations and eight slots at plugins
[`fbcbe612`](https://github.com/capybara-hq/plugins/tree/fbcbe612d8a288efc23cf07d401cff92c06813e6/plugins).
A page can have several query states. Inventory counts establish scope only.

- **Touch Web**. The [Chromium run](https://github.com/capybara-hq/core/actions/runs/52601775760)
  at `e5c4ffee0` exercised the [console entry at 390px](https://github.com/capybara-hq/core/blob/e5c4ffee07cca992348216b9d1c90a32d8684b8c/apps/web/e2e/design-adoption.spec.ts#L149-L165).
  Management overview at 956px, evaluations at 320px and audit settings at 1440px
  rendered their Web templates without the desktop notice. Only the separate
  [simulated iOS shell](https://github.com/capybara-hq/core/blob/e5c4ffee07cca992348216b9d1c90a32d8684b8c/apps/web/e2e/design-adoption.spec.ts#L289-L320)
  exercised the handoff for evaluations and audit settings. Touch alone does not select that shell.
- **Installed plugins**. An isolated production build on `e5c4ffee0` with
  #2909 (`84b06b7ca`), #2910 (`409679d18`) and #2913 (`22a9848f1`) loaded
  collab and memory `0.1.0-rc.21`. The local handoff under `08-data280/keys/gate44`
  records 72 role and route combinations in `host/actual.csv` (including 16 expected
  denials), 32 graph interaction cases and eight project list cases. The role
  checks used member, org admin and super admin accounts at 320, 390, 840 and 1440px.
  Project and graph interactions used fixtures.
- **Open checks**. In the same build, the selected node can fall below the graph
  at 932 × 360 (`gate44/land.csv`). At 932 × 320 the full sidebar can clip keyboard
  stops (`short45/walk.json`). Both paths are relative to `08-data280/keys`.
  Hardware input, screen reader output and deployment sign-off remain separate.

## Earlier browser observations

The original sweep used core `c8983ee03` and plugins `7c71c1f2`. Its local evidence
paths are relative to `08-D-dev`. The tables retain historical results and mark
unverified cases as pending. The local agent setup row tracks the current entry.

- **Browser**. Chromium against an isolated Web development server and test kernel.
  The static sweep exercised 66 routes at four locale and size combinations, with
  three more entries in the guest and marketplace pass. It checked the rendered
  template, page overflow, primary heading and current section bounds. The conversation
  shell omits the page heading. The capabilities entry redirects to channels.
- **Negative cases**. The missing-data pass used an absent identifier or no parameters.
  The table records the rendered template only. An unavailable detail cannot demonstrate
  the success state or correct access controls. A guest reaching login cannot establish
  that the setup or password change flow works.
- **Focused cases**. The ten viewport widths include 791 and 792. Container widths and
  actual devices require separate runs. The plugin checks used a bootstrap catalog,
  separate browser contexts and real organization memberships. The administrator
  detail was denied to both org roles without a platform API request. The scoped
  rerun at core `3fa447eac` covered 400 captures including the components tab. The English
  trigger sources link clipped after resizing in the first sweep. After tracking label
  size changes, the current link stayed in view in both languages.
- **Official plugins**. The host loaded local packs through the isolated catalog.
  Project queries and memory views used test data via Playwright. The issue list restored
  row 83 at y=474.5 on desktop and y=411 on compact after Back. The selected graph
  used three memories and reduced motion. Opening its controls preserved canvas pixels. At plugins `afed8739`, opening a
  search hit moved focus to the detail panel and closing returned it to search.
  At plugins `b075be5f`, the workflow list owns the inset within its flush settings card.
  The owner fixture exposed General and the member fixture omitted it.
  These runs do not verify live service data, release packages or operating system input.
- **Input boundaries**. Chromium and WebKit each passed four navigation scenarios
  (`playwright-both.log` and `webkit-both.log`). A narrow fine pointer retains management
  pages. The earlier touch run predates the Web and shell distinction above.
- **Open work**. Pending entries, unsupported fixture variants, real phone keyboard,
  assistive technology, Windows and deployment permissions remain separate gates.

## Core routes

| Route or registration | Template | Role | Fixture and interaction | Locale and width | Theme | Observation | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/[...rest]` | StatusPage via not-found | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/account/connections` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_connections-zh-light-1440.png` |
| `/account/grants` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_grants-zh-light-1440.png` |
| `/account/identities` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_identities-zh-light-1440.png` |
| `/account/notifications` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_notifications-zh-light-1440.png` |
| `/account/preferences` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_preferences-zh-light-1440.png` |
| `/account/profile` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_profile-zh-light-1440.png` |
| `/account/shares` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_account_shares-zh-light-1440.png` |
| `/admin/accounts` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_accounts-zh-light-1440.png` |
| `/admin/agents/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/agents` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_agents-zh-light-1440.png` |
| `/admin/agents/templates/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/agents/templates` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_agents_templates-zh-light-1440.png` |
| `/admin/audit` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_audit-zh-light-1440.png` |
| `/admin/capabilities/[section]` | SettingsPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/capabilities/models/[plugin]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/capabilities` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_capabilities-zh-light-1440.png` |
| `/admin/capacity` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_capacity-zh-light-1440.png` |
| `/admin/connectors/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/connectors` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_connectors-zh-light-1440.png` |
| `/admin/connectors/templates/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/connectors/templates` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_connectors_templates-zh-light-1440.png` |
| `/admin/erasure-requests/[workId]` | DetailPage+FormPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/inbox` | InboxPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_inbox-zh-light-1440.png` |
| `/admin/marketplace` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `extra/_admin_marketplace-zh-light-1440.png` |
| `/admin/marketplace/sources` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_marketplace_sources-zh-light-1440.png` |
| `/admin/orgs` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_orgs-zh-light-1440.png` |
| `/admin/p/[plugin]/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. DetailPage | `missing/observed.json` |
| `/admin` | OverviewPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin-zh-light-1440.png` |
| `/admin/plugins/[itemId]` | DetailPage | Member, org admin, super admin | OpenAI, inspect denial and platform requests | zh/en 320/390/768/791/792/840/841/1024/1440/1920 | Both | Geometry checked after theme scope follow-up | `scope-{zh,en}/observed.json` |
| `/admin/plugins/extensions/[name]` | DetailPage+SettingsPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/plugins/extensions/[name]/permissions` | WizardPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/plugins/extensions` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_plugins_extensions-zh-light-1440.png` |
| `/admin/plugins/import` | WizardPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_plugins_import-zh-light-1440.png` |
| `/admin/plugins/inventory` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_plugins_inventory-zh-light-1440.png` |
| `/admin/plugins` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_plugins-zh-light-1440.png` |
| `/admin/plugins/pending` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_plugins_pending-zh-light-1440.png` |
| `/admin/push` | DetailPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_push-zh-light-1440.png` |
| `/admin/settings` | FormPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_settings-zh-light-1440.png` |
| `/admin/skills/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/skills` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_skills-zh-light-1440.png` |
| `/admin/storage` | DetailPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_storage-zh-light-1440.png` |
| `/admin/themes/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/admin/themes` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_themes-zh-light-1440.png` |
| `/admin/usage` | OverviewPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_admin_usage-zh-light-1440.png` |
| `/agents/[id]` | SettingsPage | Super admin | Long summary, Enter, End, Escape | zh/en 320/390/768/791/792/840/841/1024/1440/1920 | Both | Geometry checked | `final-{zh,en}/observed.json` |
| `/agents/new` | FormPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_agents_new-zh-light-1440.png` |
| `/agents` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_agents-zh-light-1440.png` |
| `/agents/templates/[id]` | OverviewPage+SettingsPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/automations/[id]` | FormPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/automations/new` | FormPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_automations_new-zh-light-1440.png` |
| `/automations` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_automations-zh-light-1440.png` |
| `/capabilities/context` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_capabilities_context-zh-light-1440.png` |
| `/capabilities/file-previews` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_capabilities_file-previews-zh-light-1440.png` |
| `/capabilities/models/[plugin]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/capabilities/models` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_capabilities_models-zh-light-1440.png` |
| `/capabilities` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Redirect to /channels as specified by the view | `sweep/_capabilities-zh-light-1440.png` |
| `/capabilities/trigger-sources` | SettingsPage | Super admin | Active section stays visible on resize | zh/en 320/390/768/791/792/840/841/1024/1440/1920 | Both | Geometry checked | `final-{zh,en}/observed.json` |
| `/capabilities/web-tools` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_capabilities_web-tools-zh-light-1440.png` |
| `/channels/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/channels/new` | FormPage+OverviewPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_channels_new-zh-light-1440.png` |
| `/channels` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_channels-zh-light-1440.png` |
| `/chat/[conversationId]` | ConversationPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/connectors/[connectorId]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/connectors/install` | WizardPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_connectors_install-zh-light-1440.png` |
| `/connectors` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_connectors-zh-light-1440.png` |
| `/conversations` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_conversations-zh-light-1440.png` |
| `/devices/[id]` | DetailPage | Super admin | Personal device, resize | zh/en 320/390/768/791/792/840/841/1024/1440/1920 | Both | Geometry checked | `final-{zh,en}/observed.json` |
| `/devices` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_devices-zh-light-1440.png` |
| `/evals/[setId]/cases/[caseId]` | TracePage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/evals/[setId]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/evals/[setId]/run` | WizardPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/evals/new` | FormPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_evals_new-zh-light-1440.png` |
| `/evals` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_evals-zh-light-1440.png` |
| `/evals/runs/[runId]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/files` | LibraryPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_files-zh-light-1440.png` |
| `/inbox` | InboxPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_inbox-zh-light-1440.png` |
| `/marketplace` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_marketplace-zh-light-1440.png` |
| `/onboarding/[step]` | ConversationPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/p/[plugin]/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. DetailPage | `missing/observed.json` |
| `/` | ConversationPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Conversation shell, no page heading expected | `sweep/_-zh-light-1440.png` |
| `/plugins/[itemId]/enable` | WizardPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/plugins/[itemId]` | DetailPage | Member, org admin, super admin | OpenAI, read requests per role | zh/en 320/390/768/791/792/840/841/1024/1440/1920 | Both | Geometry checked after theme scope follow-up | `scope-{zh,en}/observed.json` |
| `/plugins/extensions/[name]` | DetailPage+SettingsPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/plugins/extensions` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_plugins_extensions-zh-light-1440.png` |
| `/plugins` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_plugins-zh-light-1440.png` |
| `/settings/appearance` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_appearance-zh-light-1440.png` |
| `/settings/audit` | SettingsPage | Super admin | Active section stays visible on resize | zh/en 320/390/768/791/792/840/841/1024/1440/1920 | Both | Geometry checked | `final-{zh,en}/observed.json` |
| `/settings/automations` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_automations-zh-light-1440.png` |
| `/settings/members` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_members-zh-light-1440.png` |
| `/settings/navigation` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_navigation-zh-light-1440.png` |
| `/settings/organization` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_organization-zh-light-1440.png` |
| `/settings/sandbox` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_sandbox-zh-light-1440.png` |
| `/settings/security` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_security-zh-light-1440.png` |
| `/settings/shares` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_shares-zh-light-1440.png` |
| `/settings/tokens` | SettingsPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_settings_tokens-zh-light-1440.png` |
| `/skills/[id]` | DetailPage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/skills` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_skills-zh-light-1440.png` |
| `/trajectories/[conversationId]` | TracePage | super | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/trajectories` | ListPage | Super admin | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_trajectories-zh-light-1440.png` |
| `/apps/authorize` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/bind/[token]` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/change-password` | AuthPage | Guest | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Guest result only, observed /login via AuthPage | `extra/_change-password-zh-light-1440.png` |
| `/devices/link` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/handoff/[ticket]` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/handoff/done` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/invite/[token]` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/login/link` | AuthPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. AuthPage | `missing/observed.json` |
| `/login` | AuthPage | Guest | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Geometry checked | `sweep/_login-zh-light-1440.png` |
| `/s/[code]` | SharedFilePage+StatusPage | guest | Missing identifier or absent parameters, direct navigation | zh 1440/390, en 320 | zh light, en dark | Fallback only, success state pending. StatusPage | `missing/observed.json` |
| `/setup` | AuthPage | Guest | Direct visit, resize, heading and overflow | zh 1440/390, en 1024/320 | zh light, en dark | Guest result only, observed /login via AuthPage | `extra/_setup-zh-light-1440.png` |
| `/dev/ui/[[...slug]]` | Catalog | Catalog | catalog only | zh 1440 and 390 | Both | Reference sample only, full catalog CI pending | `compare/index.html` |

## Plugin surfaces

| Route or registration | Template | Role | Fixture and interaction | Locale and width | Theme | Observation | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `collab · org.page index` | ListPage | Test admin, owner fixture | project cards | en 390/1440 | System default | Opened via project card | `../08-D-plugins/collab-green.log` |
| `collab · org.page ?project=KEY` | ListPage | Test admin, owner fixture | board | en 390/1440 | System default | Opened via project card | `../08-D-plugins/collab-green.log` |
| `collab · org.page ?project=KEY&view=list` | ListPage | Test admin, owner fixture | filters, sort, URL page, Back and reload | en 390/1440 | System default | Page, filter and sort retained. Anchor restored on Back | `../08-D-plugins/collab-green.log` |
| `collab · org.page ?project=KEY&settings=1` | SettingsPage | Test admin, owner and member fixtures | Keyboard section changes and workflow rows | zh/en 320/390/1440 | Both | Current section visible on 108 visits, no page overflow | `settings2/observed.json` |
| `collab · org.page ?item=KEY-n` | DetailPage | Test admin, owner fixture | summary and history | en 390/1440 | System default | Page, filter and sort retained. Anchor restored on Back | `../08-D-plugins/collab-green.log` |
| `collab · conversation.panel ItemPanel` | slot | — | slot | — | — | Pending | — |
| `collab · conversation.properties.section ItemProperties` | slot | — | slot | — | — | Pending | — |
| `collab · agent.detail.section AgentItems` | slot | — | slot | — | — | Pending | — |
| `local-agents · org.page index` | ListPage | — | device grouping, name, version, actions | — | — | Pending | — |
| `local-agents · org.page ?view=settings` | DetailPage | — | settings | — | — | Pending | — |
| `local-agents · org.page ?view=detail` | FormPage or DetailPage | — | deviceId, kind, unavailable fallback | — | — | Pending | — |
| `local-agents · org.page ?view=setup&deviceId=ID` | DetailPage | Test fixture | [Single device setup](https://github.com/capybara-hq/plugins/blob/fbcbe612d8a288efc23cf07d401cff92c06813e6/plugins/local-agents/src/client/page.tsx#L79-L80) | zh/en | — | Explicit selection and invalid IDs tested. Browser review pending | [Client tests](https://github.com/capybara-hq/plugins/blob/fbcbe612d8a288efc23cf07d401cff92c06813e6/plugins/local-agents/test/client.test.ts#L1142) |
| `memory · org.page overview` | host DetailPage | Test admin, member fixture | legend and actions, selected node, zoom, touch | zh 320/390/840/1440 | Light | Identical selected canvas before and after toggling controls | `../08-D-plugins/focus.log` |
| `theme-cyberpunk · conversation.properties.section RunHud` | slot | — | slot | — | — | Pending | — |
| `theme-cyberpunk · shell.overlay Scanlines` | slot | — | slot | — | — | Pending | — |
| `theme-cyberpunk · shell.overlay Boot` | slot | — | slot | — | — | Pending | — |
| `theme-cyberpunk · shell.brand Brand` | slot | — | slot | — | — | Pending | — |
| `theme-cyberpunk · conversation.empty Hero` | slot | — | slot | — | — | Pending | — |
| `example-board · org.page board` | host DetailPage + embed | — | check host boundary only | — | — | Pending | — |
