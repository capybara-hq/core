# Stage 08 adoption observations

[Coverage rules](spec.md#99-route-and-plugin-coverage) · [Delivery plan](../superpowers/plans/2026-12-25-capybara-design-adoption.md)

## December 30 checkpoint

The [template inventory](spec.md#99-route-and-plugin-coverage) and the App Router
file list at core `fb775c5d5` agree on all 112 paths below. The 19 historical plugin cases cover
four organization pages and eight other registrations at plugins
[`fbcbe612`](https://github.com/capybara-hq/plugins/tree/fbcbe612d8a288efc23cf07d401cff92c06813e6/plugins).
A page can have several query states. The [full inventory](#plugin-registration-inventory)
also includes registrations outside the historical matrix.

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
- **Original findings**. In the same build, the selected node can fall below the graph
  at 932 × 360 (`gate44/land.csv`). At 932 × 320 the full sidebar can clip keyboard
  stops (`short45/walk.json`). Both paths are relative to `08-data280/keys`.
  Hardware input, screen reader output and deployment sign-off remain separate.

## Follow-up checks on December 30

The evidence paths below are relative to the local handoff directory
`08-data280/keys`. Each run used its own build and test data.

- **Inventory**. Core `9146cff52` still had 112 routes (`audit89/routes89.csv`).
  Plugins `54ddbd477` had 23 registered surfaces in the 32 packages inspected
  (`audit89/surface-register.csv`). The register counts each contribution once.
  Several interactive states can belong to a single registration.
- **Short windows**. Core #2930 combined navigation and conversation scrolling
  below 480px. At candidate `ad98e0501`, the workspace catalog passed 80 checks
  across Chromium and WebKit. With focus initially on the last conversation menu button, 28 observations
  across repeated height changes retained focus. Another 72 cases exercised window
  sizes across layout boundaries (`shell90/verified.txt`, `shell90/natural.log`).
  The installed memory build from [plugins #691](https://github.com/capybara-hq/plugins/pull/691)
  kept the selected node visible at 932 × 360. Across four sizes, two themes and
  both browsers, all 16 cases passed. Long details scroll independently
  (`memory67/{chromium,webkit}-{dark,light}.log`).
- **Embedded board**. The isolated host build at `c90f79249` with the example
  board from [plugins #692](https://github.com/capybara-hq/plugins/pull/692)
  exercised creation, moves, reloads and synchronization between two windows.
  The full-page host keeps its heading visible while the board scrolls
  (`gate78/board.mts`, `gate78/scroll78.mts`, `gate78/pair78.mts`).
  This run does not establish availability in an upgraded deployment.
- **Identity and erasure**. Isolated views for `/apps/authorize`, `/login/link`,
  `/handoff/[ticket]` and `/admin/erasure-requests/[workId]` exercised keyboard
  navigation using fixture data. The 128 cases covered Chromium and WebKit,
  Chinese and English, both themes and four widths (`audit89/matrix.log`).
  Valid live entry flows, access checks and completed operations remain open.

### Revisiting 37 routes with fallback-only observations

The [original route table](#core-routes) preserves what the first pass rendered.
The additional evidence below is scoped to the named fixture and build.

**13 routes in isolated browsers.** A super admin who owned the test organization
opened 22 pages in Chromium and WebKit, including ten capability sections.
Each page used English light at 320px, Chinese dark at 390px, English dark at
840px and Chinese light at 1440px. All 176 captures fit horizontally. The first
content focus target was visible and its center was unobstructed. These observations
do not cover the remaining tab order, writes or other roles.

The capability sections and run wizard used `24a42a9c8` (`zones81/results.csv`).
Other rows used Web `c90f79249` and kernel `41b6d1b16` (`routes80/isolated/results.csv`).
The automation fixture exposed a time zone error tracked in #2937. The original
observation remains a failure for that behavior.

| Route | Template | Fixture |
| --- | --- | --- |
| `/admin/agents/[id]` | DetailPage | Setup agent |
| `/admin/agents/templates/[id]` | DetailPage | review-notes |
| `/admin/capabilities/[section]` | SettingsPage | All ten sections |
| `/admin/connectors/[id]` | DetailPage | Project reports |
| `/admin/connectors/templates/[id]` | DetailPage | GitHub |
| `/admin/plugins/extensions/[name]/permissions` | WizardPage | crm-core |
| `/admin/skills/[id]` | DetailPage | crm-notes |
| `/admin/themes/[id]` | DetailPage | Brand Kit |
| `/agents/templates/[id]` | SettingsPage | review-notes |
| `/automations/[id]` | FormPage | Weekly digest (time zone error) |
| `/evals/[setId]/cases/[caseId]` | TracePage | echo:eval me please |
| `/evals/[setId]/run` | WizardPage | First step of the run wizard |
| `/onboarding/[step]` | ConversationPage | invite a few colleagues |

**17 routes with workflow evidence.** Each scenario links to the exact test revision
and its successful browser job. Scope is limited to the assertions in that test.
A passing navigation or submission does not verify other sizes, themes or roles.

| Route | Role | Scenario | Run |
| --- | --- | --- | --- |
| `/admin/capabilities/models/[plugin]` | Super admin | [Open a provider, check its models and the missing provider response](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/models.spec.ts#L149-L169) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/admin/p/[plugin]/[id]` | Super admin and member | [Follow the platform navigation and verify denial for a member](https://github.com/capybara-hq/core/blob/23cfa5262dce24ad768516fcddcb9982852485f4/apps/web/e2e/ui-slots.spec.ts#L287) | [Job 163026667548](https://github.com/capybara-hq/core/actions/runs/52678393144/job/163026667548) |
| `/admin/plugins/extensions/[name]` | Platform test admin | [Save a preset and model, reload and check configuration status](https://github.com/capybara-hq/core/blob/23cfa5262dce24ad768516fcddcb9982852485f4/apps/web/e2e/extension-config-form.spec.ts#L15) | [Job 163026667577](https://github.com/capybara-hq/core/actions/runs/52678393144/job/163026667577) |
| `/capabilities/models/[plugin]` | Super admin | [Open the provider and check its model table and controls](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/models.spec.ts#L171-L193) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/channels/[id]` | Super admin | [Inspect the channel detail and check that the secret stays hidden](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/im-channels.spec.ts#L90-L112) | [Job 162915921710](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921710) |
| `/chat/[conversationId]` | Super admin | [Stream, stop, interrupt and reload the conversation history](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/chat.spec.ts#L87-L164) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/connectors/[connectorId]` | Super admin | [Open an installed connector and check its tool switches](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/connector-openapi-wizard.spec.ts#L80-L102) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/evals/[setId]` | Super admin | [Sample a conversation and check the new evaluation case](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/evals.spec.ts#L35-L52) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/evals/runs/[runId]` | Super admin | [Open a completed evaluation and check the pass rate after grading](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/evals.spec.ts#L73-L97) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/plugins/[itemId]/enable` | Org test admin | [Review dependencies and enable the CRM bundle](https://github.com/capybara-hq/core/blob/23cfa5262dce24ad768516fcddcb9982852485f4/apps/web/e2e/catalog-flow.spec.ts#L52) | [Job 163026667577](https://github.com/capybara-hq/core/actions/runs/52678393144/job/163026667577) |
| `/plugins/extensions/[name]` | Org test admin | [Follow the old link and open the appearance confirmation](https://github.com/capybara-hq/core/blob/23cfa5262dce24ad768516fcddcb9982852485f4/apps/web/e2e/client-extensions.spec.ts#L191) | [Job 163026667577](https://github.com/capybara-hq/core/actions/runs/52678393144/job/163026667577) |
| `/skills/[id]` | Super admin | [Read SKILL.md after uploading a skill package](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/skills.spec.ts#L121-L148) | [Job 162915921710](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921710) |
| `/trajectories/[conversationId]` | Test admin | [Inspect the waterfall, approvals and results of a completed run](https://github.com/capybara-hq/core/blob/23cfa5262dce24ad768516fcddcb9982852485f4/apps/web/e2e/tools.spec.ts#L195) | [Job 163026667548](https://github.com/capybara-hq/core/actions/runs/52678393144/job/163026667548) |
| `/bind/[token]` | Guest to super admin | [Return from sign-in and confirm the binding once](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/im-channels.spec.ts#L122-L166) | [Job 162915921710](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921710) |
| `/devices/link` | Super admin | [Confirm a device and check the completion heading](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/device-connect.spec.ts#L65-L113) | [Job 162915921710](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921710) |
| `/invite/[token]` | Guest to new member | [Register from an invitation and enter the home page](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/members.spec.ts#L43-L70) | [Job 162915921540](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921540) |
| `/s/[code]` | Guest | [Open a shared HTML report without signing in](https://github.com/capybara-hq/core/blob/d6751da02beb866ddd0e6cd284402cf064a7fee7/apps/web/e2e/file-sharing.spec.ts#L195-L226) | [Job 162915921710](https://github.com/capybara-hq/core/actions/runs/52644935831/job/162915921710) |

**Seven other routes.** The catch-all route intentionally renders a fallback.
At `f13e94357`, eight isolated visits to `/handoff/done` rendered the completion
page without horizontal overflow using simulated parameters
(`routes68/auth/data.jsonl`). The installed plugin checks above cover sample
pages under `/p/[plugin]/[id]`. The four identity and erasure routes above still
need valid entry data. A component fixture cannot verify the transition from
the previous page or the permissions of the signed-in user.

## Earlier browser observations

The original sweep used core `c8983ee03` and plugins `7c71c1f2`. Its local evidence
paths are relative to `08-D-dev`. The tables retain historical results and mark
unverified cases as pending. The plugin table below identifies later checks separately.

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

## Plugin registration inventory

At [plugins `e1848eb3`](https://github.com/capybara-hq/plugins/tree/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins),
eight plugins declare **23 registrations** across nine slots. Four use `org.page` and
19 use other slots. By kind there are 11 components, nine embeds and three views.
The [historical observations](#plugin-surfaces) describe 19 cases for 12 registrations.
The 11 additional entries include two conversation embeds, six
[file preview embeds][file-preview] generated from the [previewer list][previewers]
and three todo views.

**All 23 are unverified at this revision.** History indicates an earlier observation
only. Each linked plugin owns the content check. The Web design owner covers host
layout, scrolling and focus. The last column describes potential impact.

| Plugin owner | ID | Slot | Kind | History | Check still needed | User impact |
| --- | --- | --- | --- | --- | --- | --- |
| [browser][browser] | `browser` | `conversation.panel` | embed | None | Take over the live browser and disconnect the device | Users may lose control without a clear status |
| [example-board][example-board] | `board-conv` | `conversation.panel` | embed | None | Move a card and switch conversations | Cards may appear in the wrong conversation |
| [file-preview][file-preview] | `code` | `file.preview` | embed | None | Scroll a long source line on a narrow screen | Code may be clipped |
| [file-preview][file-preview] | `zip` | `file.preview` | embed | None | Read long nested archive paths | Similar entries may be indistinguishable |
| [file-preview][file-preview] | `sheet` | `file.preview` | embed | None | Reach the last column of a wide workbook | Values may be out of reach |
| [file-preview][file-preview] | `docx` | `file.preview` | embed | None | Scroll past a wide table to the final paragraph | Later text may be hidden |
| [file-preview][file-preview] | `pdf` | `file.preview` | embed | None | Reach the last page of a multipage PDF | Readers may miss pages |
| [file-preview][file-preview] | `svg` | `file.preview` | embed | None | Resize a wide drawing in a narrow frame | Edges may be cropped |
| [todo][todo] | `tasks-panel` | `conversation.panel` | view | None | Update the list and compare the progress badge | Progress may be stale |
| [todo][todo] | `tasks-section` | `conversation.properties.section` | view | None | Follow a task link after a list update | The link may target the wrong task |
| [todo][todo] | `tasks-card` | `conversation.tool-result.card` | view | None | Compare two successive updates and their snapshots | Earlier cards may show later tasks |
| [collab][collab] | `projects` | `org.page` | component | Yes | Filter and return from a page-two item | Readers may lose their place |
| [collab][collab] | `item-panel` | `conversation.panel` | component | Yes | Open the assigned item from the panel | The conversation may lead to the wrong item |
| [collab][collab] | `item-properties` | `conversation.properties.section` | component | Yes | Follow the item link after switching conversations | Properties may retain a stale link |
| [collab][collab] | `agent-items` | `agent.detail.section` | component | Yes | Select a task from the agent’s list | Users may open another agent’s task |
| [example-board][example-board] | `board` | `org.page` | embed | Yes | Tab through a long board in WebKit | Focus may leave the visible frame |
| [local-agents][local-agents] | `agents` | `org.page` | component | Yes | Compare live setup with an unknown device | Users may wait for a scan that cannot finish |
| [memory][memory] | `overview` | `org.page` | component | Yes | Select a low node in a short landscape window | The selected node may leave the graph |
| [theme-cyberpunk][theme-cyberpunk] | `run-hud` | `conversation.properties.section` | component | Yes | Switch runs while properties are open | Readers may see stale run data |
| [theme-cyberpunk][theme-cyberpunk] | `scanlines` | `shell.overlay` | component | Yes | Activate controls beneath the overlay | The overlay may intercept input |
| [theme-cyberpunk][theme-cyberpunk] | `boot` | `shell.overlay` | component | Yes | Try Escape and reduced motion on startup | Users may be unable to skip motion |
| [theme-cyberpunk][theme-cyberpunk] | `brand` | `shell.brand` | component | Yes | Restore defaults and reopen the menu | The previous brand may persist |
| [theme-cyberpunk][theme-cyberpunk] | `hero` | `conversation.empty` | component | Yes | Open a new conversation after changing themes | The wrong greeting may appear |

[browser]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/browser/src/index.ts#L19
[collab]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/collab/src/index.ts#L35
[example-board]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/example-board/src/index.ts#L285
[file-preview]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/file-preview/src/index.ts#L24
[local-agents]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/local-agents/src/index.ts#L30
[memory]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/memory/src/index.ts#L31
[theme-cyberpunk]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/theme-cyberpunk/src/index.ts#L28
[todo]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/todo/src/index.ts#L361
[previewers]: https://github.com/capybara-hq/plugins/blob/e1848eb3fb88f0d8e0c5b89fc81edb999c04cc72/plugins/file-preview/src/previewers.ts#L23

## Plugin surfaces

The December 30 plugin checks used an isolated production build of core
`34300db08` with #2909 (`84b06b7ca`), #2910 (`409679d18`), #2913 (`22a9848f1`)
and #2916 (`7cfb8a5ff`). These observations apply to that combination before merge.
The host loaded the published packages for collab rc.21, local-agents rc.34 and
theme-cyberpunk rc.24 after checking their SHA-512 digests against the marketplace.
The private example-board rc.7 was packed locally from plugins `fbcbe612`.
The local evidence directories below are relative to `08-data280/keys`.

- **Matrix** means Chromium and WebKit at 320px (English, light), 390px (Chinese,
  dark), 840px (English, dark) and 1440px (Chinese, light). The two narrow widths
  used touch emulation. Heights were 800px for plugin components and 810px for
  the board. The separate brand switch check used 780px. Earlier results retain
  their own fixture and evidence paths.
- **Local agent limits.** The [single-device tests](https://github.com/capybara-hq/plugins/blob/fbcbe612d8a288efc23cf07d401cff92c06813e6/plugins/local-agents/test/client.test.ts#L1143)
  cover explicit choices and invalid IDs. The browser runs used the test device provider.
  The [detail fallback](https://github.com/capybara-hq/plugins/blob/fbcbe612d8a288efc23cf07d401cff92c06813e6/plugins/local-agents/src/client/page.tsx#L149-L163)
  displays “Looking for installed agents…” even for an unknown device. The 320px
  English capture also shows “Local agents / Local agents” in the path. The local
  agents plugin owner should distinguish a missing target from active detection
  so the user knows whether waiting can help. See
  `docs51/super-chromium-320-en-light-unavailable.png`.
- **Assignment timing.** Six initial assignments each produced one matching conversation.
  With the [default window](../../packages/kernel/src/orgs/settings-service/schemas.ts#L116),
  delivery to automation run creation took 30.01–30.02 seconds. The first 18-second
  observation ended early. Six more assignments with a one-second window took
  1.29–1.53 seconds. All twelve runs completed with the test model. See
  `board50/two-windows-final.log`, `board50/tworuns.log`, `board50/read.log` and `board50/one.log`.
- **Embedded board keyboard gap.** Starting at the first card action, the test visited
  24 buttons, the title field and the add button, then tabbed out. Chromium kept all
  104 target centers in view. With Option+Tab on macOS WebKit, 10, 12, 10 and 4 centers
  respectively fell outside the visible frame at the four widths above. The first miss
  at each width persisted after allowing 2.8 seconds for scrolling. The Web design
  owner still needs to address this for long embeds. A local height cap kept targets
  visible but added an inner scroll area. See `board50/{walk,steady,pair}*-path.json`.

| Route or registration | Template | Role | Fixture and interaction | Locale and width | Theme | Observation | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `collab · org.page index` | ListPage | Test admin, owner fixture | project cards | en 390/1440 | System default | Opened via project card | `../08-D-plugins/collab-green.log` |
| `collab · org.page ?project=KEY` | ListPage | Test admin, owner fixture | board | en 390/1440 | System default | Opened via project card | `../08-D-plugins/collab-green.log` |
| `collab · org.page ?project=KEY&view=list` | ListPage | Test admin, owner fixture | filters, sort, URL page, Back and reload | en 390/1440 | System default | Page, filter and sort retained. Anchor restored on Back | `../08-D-plugins/collab-green.log` |
| `collab · org.page ?project=KEY&settings=1` | SettingsPage | Test admin, owner and member fixtures | Keyboard section changes and workflow rows | zh/en 320/390/1440 | Both | Current section visible on 108 visits, no page overflow | `settings2/observed.json` |
| `collab · org.page ?item=KEY-n` | DetailPage | Test admin, owner fixture | summary and history | en 390/1440 | System default | Page, filter and sort retained. Anchor restored on Back | `../08-D-plugins/collab-green.log` |
| `collab · conversation.panel ItemPanel` | slot | Super admin | Open the assigned conversation panel and follow the item action | Matrix | Both | Reached the linked item URL | `host49/second.log` |
| `collab · conversation.properties.section ItemProperties` | slot | Super admin | Open properties and follow the assigned item | Matrix | Both | Reached the linked item URL | `host49/second.log` |
| `collab · agent.detail.section AgentItems` | slot | Super admin | Open the agent’s items and select the assigned task | Matrix | Both | Reached the linked item URL | `host49/second.log` |
| `local-agents · org.page index` | ListPage | Member, super admin | Return from setup | Matrix | Both | Both roles saw the offline device. The member also saw an empty list with the test provider off. Online tools pending | `host49/{member3,local2,none}.log` |
| `local-agents · org.page ?view=settings` | DetailPage | Member, org admin, super admin | Select Settings, follow the offline device link, use browser Back | Matrix | Both | Device URL opened and Back restored settings | `docs51/observations.csv` |
| `local-agents · org.page ?view=detail` | DetailPage fallback | Member, org admin, super admin | Open an unknown device with kind claude, then return | Matrix | Both | List restored. Misleading scan message. Live detail pending | `docs51/observations.csv` |
| `local-agents · org.page ?view=setup&deviceId=ID` | DetailPage | Member, super admin | Omit the device, return by touch or Enter, then open an unknown device | Matrix | Both | Both unavailable states offered a return action. Online setup pending | `host49/{member3,local2,none}.log` |
| `memory · org.page overview` | host DetailPage | Test admin, member fixture | legend and actions, selected node, zoom, touch | zh 320/390/840/1440 | Light | Identical selected canvas before and after toggling controls | `../08-D-plugins/focus.log` |
| `theme-cyberpunk · conversation.properties.section RunHud` | slot | Super admin | Open properties on an assigned conversation | Matrix | Both | Run HUD visible | `host49/second.log` |
| `theme-cyberpunk · shell.overlay Scanlines` | slot | Super admin | Open the themed workspace | Matrix | Both | Overlay visible | `host49/second.log` |
| `theme-cyberpunk · shell.overlay Boot` | slot | Super admin | Escape during startup at 390/840, reduced motion at 320/1440 | Matrix | Both | Reached the post-animation state | `host49/second.log` |
| `theme-cyberpunk · shell.brand Brand` | slot | Super admin | Open the menu with the replacement selected and again after restoring defaults | zh 320/390 | System default | Theme mark appeared and cleared | `host49/reset.log` |
| `theme-cyberpunk · conversation.empty Hero` | slot | Super admin | Select the theme and welcome replacement, then open a new chat | Matrix | Both | Themed greeting visible | `host49/second.log` |
| `example-board · org.page board` | host DetailPage + embed | Super admin | Add a card, move it and reload | Matrix | Both | Move persisted. WebKit keyboard gap above | `board50/verify.log` |
