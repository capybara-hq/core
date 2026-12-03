# An extension's org switch acts on the extension only

Batch 5 proposes moving the extension controls into Plugins and replacing the storage and list
projection for the independent switch. The org bundle-off command clears its extension switch
in the same transaction. Platform scope changes preserve extension switches. See
[Organization plugin and component enablement](2026-12-02-org-usable-design.md).

The organization security policy now governs extension tool denials. Its security page shows
saved unavailable keys and keeps them effective if the extension returns. The approval and
routing rules are in [organization security ceilings](2026-12-01-org-security-ceilings-design.md).
The prior extension switch implementation below is the source converted by the expansion migration.

Date: 2026-12-02. Status: decided by the maintainer during the launch polish (2026-12-02); this
document records the rule and what changes. Implementation: one batch, executed by Codex.

## 1. Why

A plugin is a bundle: at most one extension plus skills, connector templates and agent templates.
The plugin component management design already says an org admin's switch on a component acts on
that component only (2026-11-05 spec §5 item 5: "on a plugin it switches all components that follow
the plugin; on a component, only that component"). Skills and templates follow it
(`component_org_switches`). The extension does not:

- `OrgExtensionSwitch.put` (`packages/kernel/src/catalog/org-extension-switch.ts`) forwards the
  switch of an extension that ships in exactly one catalog plugin to that plugin's org switch
  (`OrgExtensionConfigs.switchPlan` → `OrgCatalogService.setSwitch`, since 6184a464e). Switching
  the extension off therefore **uninstalls the plugin in the org**: its install row goes, its skills
  and templates go offline, its connectors are disabled, and the audit says
  `{"reason":"plugin_uninstall"}`.
- Every model provider ships in one plugin, so the provider switch on the org Models page, the
  switch on the org Extensions page and 停用 on the Plugins page are the same uninstall in three
  places.
- An org cannot keep a provider installed and configured but unused. The only way today is to
  disable each of its models one by one on the provider's detail page.
- The org Extensions page lists extensions of plugins the org has not installed (or has
  uninstalled), with a switch that installs the whole plugin.

Seen by the maintainer on 2026-12-02: switching 待办清单 (todo) off on the Extensions page
uninstalled the todo plugin; switching OpenAI off on the Models page did the same.

## 2. The rule

Three levels, each with its own switch; only the first uninstalls.

| Level | Where | On | Off |
|---|---|---|---|
| Plugin (the bundle) | Plugins page: 启用 / 停用 | Installs the plugin in the org; its components follow (the extension is enabled) | Uninstalls it: components go offline and leave their lists; the org's config copy, secrets and connector credentials stay (unchanged rules) |
| Component (extension, skill, connector template, agent template) | Extensions page (and the Models page for model providers); the skills / templates pages | Starts that component in the org | Stops that component only: the plugin stays installed, the component stays in its list, its config stays; switching it on again needs no install |
| Inside a component | Per model, per tool, a connector, a channel connection | (existing switches) | (existing switches, none uninstalls) |

So for a model provider: the Models page switch is the extension switch. Off means the org does not
use the provider (its models are not offered and calls are refused, as for any disabled extension)
while the plugin, its install and the org's config copy stay. This is the "configured but switched
off" state the maintainer asked for; no new provider-level state is added.

## 3. Behavior

### 3.1 The extension switch (`PUT /api/v1/orgs/:orgId/extensions/:plugin`)

- **Plugin installed in the org** (a live `plugin_installs` row for a source item): `enabled` is a
  direct write of `extension_org_configs.enabled` through `OrgExtensionConfigs.put`, the path
  config-declared extensions already take. No uninstall, no install, no preview hash.
- **Plugin not installed in the org**: switching on is refused with a new error
  `extension.plugin_not_installed` ("Enable the plugin <name> on the Plugins page first"). Switching
  off is a no-op that returns the view. The web never offers this switch (§3.3).
- **Required / builtin** (`plugin.scope_locked`, `extension.required`): unchanged.
- **Several source items**: already the direct path; unchanged.
- Audit: the direct write's `org.plugin_config.updated` keeps `{enabled}`; it gains
  `reason: "org_switch"` so it reads apart from `plugin_uninstall`.
- `OrgExtensionConfigs.switchPlan` keeps `locked` and drops the `item` branch; the forwarding in
  `OrgExtensionSwitch` (the install saga path, the `preview` result) goes. Whether
  `OrgExtensionSwitch` stays as a class or folds into the controller is the builder's call.

### 3.2 The plugin switch

- **On** (install): enables the extension as today (`PluginInstaller.enableExtension`).
- **Upgrade**: keeps the org's extension switch. Today the upgrade calls `enableExtension`, which
  re-enables an extension the org had switched off (`ifDisabled` only skips an already enabled
  one). The upgrade must leave a disabled extension disabled and record the component as before.
- **On while already installed**: no change to the extension switch (an org that stopped the
  extension keeps it stopped).
- **Off** (uninstall): unchanged, including the preview and confirmation, `disableIn` and its
  `plugin_uninstall` reason. A later install starts the extension again (a fresh install enables it).

### 3.3 Lists

- **Org Extensions page**: lists the extensions whose plugin is installed in the org, plus the ones
  without a plugin path (required, config-declared, several sources). An extension whose plugin is
  offered but not installed is not listed; the page's description points to the Plugins page for
  more. (`OrgExtensionConfigs.list` or its web consumer filters on the live install; the builder
  picks where, one rule for every consumer.)
- **Org Models page** (模型服务): the same rule, so it lists the providers of installed plugins.
  Below the list, one quiet line links to the Plugins page ("在插件页启用更多模型服务" / "Enable more
  model services on the Plugins page") when the catalog offers model plugins the org has not
  installed.
- **Plugins page**: unchanged (it lists what the scope offers, installed or not).

### 3.4 Confirmations and copy

- Switching an extension off (Extensions page, Models page, provider detail page): one confirmation,
  no hash: title "停用 <name>？" / "Turn off <name>?", body "本组织将不能使用它的能力（模型、工具、
  渠道等）。插件仍然安装，配置保留，随时可以重新启用。" / "This organization can no longer use what it
  provides (models, tools, channels…). The plugin stays installed and its config is kept; turn it on
  again at any time." Switching on needs no confirmation.
- The Plugins page's 停用 keeps its uninstall preview; its body says the plugin's components (the
  extension, skills, templates) go offline and the config is kept.
- Losing access while in use (2026-11-05 spec §5 item 8) stays for the uninstall. Listing the
  affected agents when only the extension is switched off is not part of this batch.

### 3.5 Platform tool

`extensions.set-enabled` calls the same service, so it follows §3.1 without new logic; its
description says it switches the extension only and that the plugin must be installed
(`plugins.*` operations install and uninstall). `platform-parity.test.ts` and
`pnpm check:platform-ops` stay green.

## 4. What does not change

- The enabled-set query (`extensions/enabled.ts`): an extension is on in an org when its
  `extension_org_configs.enabled` is true (or it is always on). A stopped extension is off
  everywhere it is read (model lists, `ModelEnablement.enabledIn`, tools, channels, hooks).
- Org config copies (`extension_org_overrides`) and secrets: kept on switch-off and on uninstall, as
  today (migration 0086's comment).
- Per-model disable (`model_disabled`), organization tool ceilings (`org_tool_policies`), connector and
  channel connection switches.
- Skills, connector templates and agent templates switches (`component_org_switches`).
- Builtin plugins and required bootstrap extensions stay on.

Before 0.1.0 there is no compatibility path for the old forwarding: orgs whose plugins the old
switch uninstalled see them as not installed and enable them on the Plugins page.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## 5. Tests

- Kernel (integration): with the plugin installed, switching its extension off leaves the install
  row, the skills and the connectors untouched, writes `enabled=false` with `reason: "org_switch"`,
  and the extension's models / tools are no longer offered; switching it on again needs no install.
- Kernel: switching on an extension whose plugin is not installed returns
  `extension.plugin_not_installed`.
- Kernel: an upgrade of a plugin whose extension the org switched off keeps it off.
- Kernel: uninstalling the plugin still disables the extension with `plugin_uninstall`, and the
  org copy survives (existing tests stay).
- Web: the Extensions and Models pages list only installed plugins' extensions (plus the plugin-less
  ones); the switch-off confirmation text; no uninstall preview from these pages.
- Platform parity test unchanged in shape.

## 6. Implementation tasks (one batch)

1. Kernel `switchPlan` / `OrgExtensionSwitch`: the extension switch writes the extension only;
   `extension.plugin_not_installed`; `reason: "org_switch"` on the direct write's audit.
2. Kernel upgrade: keep a switched-off extension off (`enableExtension` used by the upgrade).
3. Kernel or web list filter: only installed plugins' extensions (plus plugin-less ones) on the org
   Extensions and Models pages; the Models page's link line.
4. Web confirmations and copy (§3.4); the Plugins page's 停用 body.
5. Platform operation description; error code registered with an actionable message.
6. Spec updates: 2026-11-05 plugin component management §5 item 5 (note that the extension now
   follows it) and §9's 扩展 row (installed plugins' extensions only); this document linked from
   them.

## AGENTS.md rules touched

- **Plugins and the catalog** gains one sentence: "An org's plugin switch installs and uninstalls
  (the only org switch that uninstalls); a component's switch, the extension's included, starts or
  stops that component only and keeps the plugin installed."
- **Extensions**: "org admins may switch off single extension tools" stays; no other change.
