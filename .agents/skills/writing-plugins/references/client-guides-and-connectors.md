# Writing plugins: Client code, setup guides, and connector templates

Part of [SKILL.md](../SKILL.md).

## Client code (`extension.client`, `suggestedAppearance`; spec `2026-11-09-client-extensions-design.md`)

Behaviour and delivery: [writing-extension-ui](../../writing-extension-ui/SKILL.md) (client code section). The format and the packer:

- **`extension.client`** (`PluginClientSection`, SDK `client-section.ts`; written by the packer, never by hand): `{ entry?: "./dist/client/client.mjs", realm?: "inPage" | "isolated" (required with an entry), styles?: ["./dist/client/styles/<name>.css"], assets?: ["./dist/client/assets/<path>"], integrity: { <path>: "sha384-<base64>" }, apiVersion }`. It needs an entry or one style file; `validateClientSection` checks it (`parsePluginManifest`, pack and the kernel's import use it). `CLIENT_LIMITS`: entry 1 048 576 bytes, 8 style files of at most 262 144, 64 assets of at most 2 097 152, 8 388 608 in all. Asset types: `.png .webp .svg .woff2 .mp3 .ogg .wav`. Every segment of a client file path is `[A-Za-z0-9._-]` (style names start with a letter or digit).
- **Standalone client styles** use a top-level packed `client` section. A source plugin with
  `client/styles/*.css` and no server or browser entry packs this section automatically, with its
  client assets. It needs no extension, client permission or realm. A browser entry requires
  `"client": { "realm": "inPage" }` (or `"isolated"`) in the source plugin manifest. The packer
  records it in `extension.client.realm` and refuses an entry without one (`client-realm`), and
  `validateClientSection` (SDK, pack and the kernel's import) refuses a section with an entry and
  no realm. The SDK accepts `inPage` and `isolated`, and the kernel refuses `isolated` until the
  remote-rendering host exists.
- **`permissions.client: true`** is declared exactly when the package has an `extension.client` section (`client-undeclared` from the packer in both directions; the kernel's import refuses a mismatch, `client.undeclared`). Components also need `permissions.ui.components`. Both keys are sensitive and block loading (writing-extensions).
- **Pack** (`packages/plugin-tools/src/pack/client.ts`): esbuild (`platform: "browser"`, `format: "esm"`, `target: "es2022"`, minified, one file, automatic JSX) of `src/client.tsx|ts`; externals are only `react`, `react-dom`, `react/jsx-runtime` and `@capybara-hq/plugin-client` (the host provides them through an import map); anything else is bundled. `client-import-forbidden` for an unresolved bare import, a Node builtin, `react-dom/server`, a dynamic `import()` of a non-relative URL, or any `@capybara-hq/*` other than `plugin-client`. `client-size` for a limit. CSS: each file is wrapped in `@layer extensions { … }`; `client-css-remote` for `@import`, a `url()` that is not `../assets/<own asset>`, `data:` or `#fragment`, the functions `image-set`, `-webkit-image-set`, `cross-fade`, `-webkit-cross-fade`, `element`, `-moz-element`, `paint`, `src`, `image`, and invisible characters (non-ASCII whitespace, zero-width, U+FEFF); the rule is one pure module in the SDK (`clientCssProblem` / `wrapClientCss`, `packages/plugin-sdk/src/client-css.ts`) that the packer and the kernel both import (the pack toolchain never imports the kernel), and the kernel re-checks stored bytes with its tokenizer (`client.invalid`). The full rules are in writing-extension-ui.
- **Check** (`capybara-plugin check`, `check/client.ts`, `check/deps.ts`): errors `client-import-forbidden`, `client-css-remote`, `client-size`, `client-api-version` (the packed section was built for a client API other than the toolchain's `CLIENT_API_VERSION`), `client-undeclared`, `appearance-invalid`; warnings `client-css-selector` (a selector not built from `[data-cap-part]`, `[data-cap-state]` or `cx-<plugin>-` classes, or a `:root` custom property not named `--cx-<plugin>-*`) and `ui-part-unknown` (a `data-cap-part` value not in `UI_PARTS`). The plugin dependency boundary allows `@capybara-hq/plugin-client` (dev and peer) next to `plugin-sdk`.
- **`@capybara-hq/plugin-client`** is a published package: `CLIENT_API_VERSION` is pinned equal to the SDK's (`check:plugin-client-api` and an SDK test); a bundle with a newer `apiVersion` than the kernel supports is refused at import (`client.api_unsupported`) and never listed or delivered; the kernel's gate is authoritative (the host stamps its own version into the import map, so the bundle's `apiVersion` is a repeated check in the web).
- **Theme file** (`themes/<id>.json`, `parseThemeFile`, schema `theme.v1`; spec `docs/superpowers/specs/2026-11-08-themes-design.md` §4, brand fields in `2026-11-22-theme-brand-coverage-design.md` §1): schemes, `fonts`, `logo` (`mark`, `wordmark`, `favicon`, `illustration`, `appIcon`, `appIconMaskable`), `decoration` (`dither` | `none`), `avatars` (at most 12 presets `{ id, name, file }`) and `hideAvatarPresets` (built-in ids from `BUILTIN_AVATAR_PRESET_IDS`; hiding all needs an `avatars` entry). App icons are square PNG ≥ 512 px ≤ 1 MiB (`appIconMaskable` needs `appIcon`). `themeAssetRefs` (SDK) is the one list of every file a theme names: `check` (`theme-asset`), `pack`, the kernel import and the delivery route all read it, so a new file field is added there only. A scheme that recolours `panel` without naming `field` (the form-control ground, white in the built-in light scheme) gets clear fields (`themeSchemeFallbacks`); name `field` for filled controls (layered shell spec §1, card step). `ThemeRef` carries `illustrationUrl`, `appIconUrl`, `appIconMaskableUrl`, `decoration` and `background`; avatar files are not in it.
- **`suggestedAppearance`** (top level of `plugin.json`; JSON Schema regenerated by `pnpm gen:package-schemas`): `{ theme?: "<theme file id>", replacements?: { "<slot ref>": "<component contribution id>" } }`. At least one of the two; `theme` names a theme the plugin carries; `replacements` needs an extension, has at most 8 entries (`PLUGIN_MANIFEST_LIMITS.appearanceReplacements`), each key a slot ref (`parseSlotRef`) and each value a contribution id. For a slot the SDK knows it must be `cardinality: "single"` and the value a `component` contribution of the manifest in that slot (`appearance-invalid` otherwise); an unknown slot is accepted and skipped when applied. Nothing applies on install; an admin applies it (writing-extension-ui: results in the order the author wrote the keys, at the org level `from` is the value in effect with `followsPlatform`, and a plugin with client code reloads the page after the apply). Two refs to one slot (`shell.brand` and `shell.brand@1`) are refused by the parser. Authors of overlay components mark decorative text beside their interactive elements `aria-hidden` themselves (the decoration layer hides only whole elements). There is no `decorations` field: decoration is on wherever the plugin is on and scopes itself with the `theme=` state token.
- **Bootstrap rule**: a bootstrap plugin may not carry client code: client files are kept in and delivered from object storage, which a bootstrap run may not have (the object store may be a bootstrap plugin itself). The kernel's bootstrap import refuses such a package (`client.invalid`, naming the plugin; a required entry then stops the start), and `check:bootstrap` reports it first (rule `bootstrap-client-code`: workspace entries from their pack, npm entries from the tarball in the network mode).
- Browser client code is accepted only by the super admin’s platform import path.

## Setup guides (`setupGuides`, spec `2026-11-09-setup-guides-v2-design.md`)

A guide is a Markdown document a plugin ships, rendered where a person sets up what it brings, with
live check rows. v2 replaced v1's steps and files directly (pre-0.1.0, no compatibility layer; spec
§15).

- **Declaration** (§4.1, SDK `setup-guide.ts`): `plugin.json` `setupGuides` (≤ 8) of `{ id, place,
  templates? }`. `id` `^[a-z0-9][a-z0-9-]{0,63}$`; the documents sit at the fixed paths
  `guides/<id>.md` (English, required) and `guides/<id>.zh.md` (optional; `setupGuideDocPath`).
  `place` is one of `SETUP_GUIDE_PLACES`: `channel-connection` (the extension must provide
  `channel@1`; at most one per plugin), `connector-template` (`templates` required: one or more
  of the plugin's own `connectors/<template>.json` (≤ `templatesPerGuide`), at most one guide per
  template; `{{templateId}}` / `{{templateName}}` are the template rendered for: the connector's,
  the `templateId` query, or the only one, else unresolved `no_template`) or
  `extension-deployment` (platform deployment config of the plugin's own extension, e.g. a push
  channel's credentials; at most one per plugin; the platform's super admin sees it; variables:
  the common ones plus `signInCallbackUrl`, the SSO callback of a login guide) or
  `device-connection` (a device provider's guide for connecting a machine: member audience only,
  variables `publicUrl`, `orgId`, `orgName`, `pluginName`; served to members with `agents.use`; `::check` lines are refused there (no target to check, `SetupGuidePlaceInfo.checks`);
  native shells offer no "connect this machine": the guide tells the person how to connect with
  `capybara-device`, maintainer decision 2026-11-23). The title is
  the document's `#` heading; there is no title, steps or files field.
- **The document** (§4.2): CommonMark + GFM with exactly one leading `# Title` (no further `#`),
  `{{name}}` variables, sections (a column-0 line `::: mode <mode>` or `::: audience <audience>`
  opens one, `:::` closes it; one `mode` section may nest inside an `audience` section, nothing
  else nests), check lines (`::check <id> <label>`: a plugin check id `^[a-z0-9][a-z0-9-]{0,47}$`
  or a kernel `capybara:<id>`, label ≤ 80 plain characters) and code fences `<language>
  [title="<text>"]`. Directive lines and fence info strings never hold variables; indented code
  blocks are refused. Limits are `SETUP_GUIDE_LIMITS` (64 KiB per document without NUL or
  U+E000–U+E0FF, 24 code blocks, 16 checks, 16 sections, 100-character titles and headings).
- **Places** (`SETUP_GUIDE_PLACE_INFO`, §9.1): each defines its modes, audiences (and the org action
  each needs), typed variables (`url` / `text` / `token`) and whether it records drift.
  `channel-connection`: modes `long_connection` / `webhook`, audience admin (`channels.manage`).
  `connector-template`: no modes, audiences admin (`connectors.manage`) and member
  (`connectors.use`). No variable is ever a secret, a config value or a client id (§6.3).
- **Languages** (§4.3): the zh document carries the same sections in the same order, the same check
  ids and byte-equal code blocks (titles aside); pack, check and import refuse a difference and
  name the block and the first differing line. Drift hashes only the English document.
- **Rendering** (§6, §7, `renderSetupGuide` in `setup-guide-render.ts`): parse first, substitute into
  the tree, escape per node (JSON escapes in `yaml` / `json` fences, so put the variable inside
  double quotes), sanitize (no raw HTML, no images, author links https only, no autolinks from
  text) and cut into blocks `markdown` / `code` / `check`. Deterministic.
- **Validation** (§4.5): `validateSetupGuide` is the one validator. `capybara-plugin pack` / `check`
  fail on its errors (and on a plugin check id missing from the extension's
  `permissions.setupChecks`, or any plugin check in a plugin without an extension) and print its
  warnings (e.g. a `text` variable outside double quotes in a `yaml` fence; never fatal). The kernel's
  `readPluginFiles` runs it at import with `allowUnknownVariables` (a newer variable stays as
  written) and fails the import with `catalog.invalid_manifest` naming the guide. An unknown
  `capybara:` check renders as `unknown`.
- **`capybara-plugin guide <id> [--locale en|zh] [--mode m] [--audience a] [--var name=value]…`**
  (`packages/plugin-tools/src/guide/cli.ts`) prints the guide rendered as the kernel would, then
  the unresolved variables: what an admin will see.
- **Storage and rendering in the kernel**: the documents are kept with the version like the icon
  (`catalog_files`, paths in `catalog_item_versions.files`). `PluginGuides`
  (`packages/kernel/src/extensions/plugin-guides.ts`) renders `GET
  /api/v1/orgs/:orgId/catalog/:itemId/guides/:guideId?mode=&audience=&locale=&connectionId=&name=&connectorId=`
  with the catalog visibility (`orgVisibleItems`), then the place and audience action, then the
  target (a live connection on the plugin, a connector made from the template; else
  `channel.not_found` / `connector.not_found`); `resolvePlace` (`guide-places.ts`) fills the
  variables and the `unresolved` reasons. A stored v1-shaped entry is skipped and logged, not a
  crash. The super admin's preview `GET /api/v1/admin/catalog/:itemId/guides/:guideId` renders with
  no org and no target.
- **Drift** (§11, `setupGuideHash`): sha256 over the code blocks and check lines of the English
  document after section selection (prose, headings and labels never count). Channel connections
  and connectors made from a template record `guide_ack` (writing-channels, writing-connectors).
- **Checks** run by the plugin's extension (`ctx.setup.check`, writing-extensions) or by the kernel
  (`capybara:*`); agents read guides through the Platform `setup` domain (writing-kernel-api).

## Connector templates (`connectors/<id>.json`, C30)

```json
{
  "$schema": "https://capybarahq.com/schemas/connector-template.v1.schema.json",
  "displayName": { "zh": "Acme CRM", "en": "Acme CRM" },
  "description": "Acme CRM over MCP",
  "icon": "./icons/crm.svg",
  "template": {
    "plugin": "connector-mcp",
    "pluginVersion": "^0.1.0-rc.0",
    "connector": "mcp",
    "endpoint": { "url": "https://mcp.acme.example/mcp" },
    "editableEndpoint": ["url"],
    "auth": { "type": "bearer", "ownership": "org" },
    "defaultToolPolicies": { "search": "allow", "delete_record": "deny" }
  }
}
```

The file is strict; `template` is validated by `validateConnectorTemplate`, and values are never echoed in errors.

- `plugin` / `connector`: the connector extension's name and its `Connector.kind`. At import, when that connector is **loaded on the replica serving the request**, the endpoint is validated against its `endpointSchema`, every `editableEndpoint` path must be a field of that schema, and `pluginVersion` must be satisfied by the loaded version. When the connector is this plugin's own extension or comes from one of its dependencies, only the static checks run now (the review shows `endpointChecked: false`). Any other connector that is not loaded -> 422 `catalog.invalid_manifest`. At org install it is checked again against the connector loaded at that time (not loaded, or not at `pluginVersion` -> `catalog.not_deployed`).
- `endpoint`: the preset, visible to every org; **no credential-like keys at any level** (`token`, `apiKey`, `secret`, `password`, `authorization`, `cookie` and so on, ignoring case and `-` / `_`); headers, query and URL userinfo are checked by the connector install rules too.
- `editableEndpoint`: the dotted paths an org may change at install (letters, digits, `_`, `-`, <= 50, no duplicates, not credential-like). List only fields that really differ by org (the `url` of a self-hosted service, a tenant id). Changing another path -> 400 `validation_failed`; the merged endpoint is re-checked against the schema, the credential rules and the OAuth address policy.
- `auth`: the shape of the connector install API's auth methods (`none` / `bearer` / `basic` / `api_key` / `headers` / `oauth_code` / `oauth_client`), **without credentials** (extra fields are rejected). An org fills in only `credential` (static) or `client: { clientId, clientSecret? }` (OAuth). `ownership` defaults to `auth.ownership` and must match it when given; not allowed with `auth.type = none`.
- `defaultToolPolicies`: local tool name (without `<slug>__`) -> `allow` / `ask` / `deny`, recorded as `policy_source 'template'` (retained through drift review while the tool source is unchanged). For an authorization-code connector it applies when the first member connects. When unsure, do not write `allow`.
- `description` (file level, optional): a string (one text for both languages) or `{ zh, en }`, each text <= 1024 characters (`CONNECTOR_TEMPLATE_LIMITS.descriptionChars`). Stored in the template file (`platform_connector_templates.file`, jsonb); API views carry `description` (the English or only text) and `descriptionZh` (null for a plain string): component lists, `OrgCatalogTemplate`, `PluginReviewTemplate`, and the connectors made from a platform template as `templateDescription` / `templateDescriptionZh` (`PluginIcons.templateDescriptions`, the template's current version under its icon's visibility gate; null for a custom connector). A connector's own `description` (`connectors.description`, migration 0181, plain text <= 1024, set by org admins at create or PATCH, null or blank clears it) comes first on the pages, then the template's for the locale (`connectorDescriptionOf`); the web picks template texts by locale (`componentDescription`, `descriptionOf`).
- `icon` (file level): a safe path relative to the plugin root (a leading `./` is optional), `.svg` / `.png`, checked like the plugin icon. Stored as a display file and served for the platform template's current version: `GET /api/v1/orgs/:orgId/connector-templates/:templateId/icon` (`connectors.use`; the template's plugin must be shown by the org's catalog and the template pass the share gate, else 404 `component.not_found`) and `GET /api/v1/admin/catalog/connector-templates/:templateId/icon` (`:templateId` = the platform template id; both Platform exclusions). Template cards (the component lists), the install wizard's templates (`OrgCatalogTemplate.icon` in the org item detail, `PluginIcons.ofItemTemplates`) and the connectors made from a template show the template's own icon, else its plugin's, else none (`PluginIcons.ofTemplatesOrItems`). A connector's icon URL is its own route, `GET /api/v1/orgs/:orgId/connectors/:connectorId/icon` (`connectors.use`, `PluginIcons.ofConnectors` / `readConnectorIcon`, same visibility gate, `?v=t-<version>` or `p-<version>`), so guests, who read connectors but not the catalog (`catalog.read`), can load it.
- `defaultEnabled` (file level, optional boolean, default `true`): `false` ships the template switched off. While it follows its plugin it is off in every org, even where the plugin is on, until an org admin switches it on (`PUT /orgs/:orgId/components/connector_template/:id/switch { enabled: true }`); while off it creates no connector at install. Read from the platform row's `file` (`loadComponents` -> `defaultOff`, `componentOn`); ignored for a builtin plugin and for a template the super admin gave its own scope. Previews count it: moving it from its own scope back to follow lists the orgs it turns off in; a platform update takes an added template's value from the target's file (shipped off: no `needsConfig`), and one that flips it lists each org without a switch under `needsConfig` (now on) or `turnedOff` (now off; agents using it, connectors kept). Use it for a template most orgs that turn the plugin on do not want (Slack's personal connector next to its bot).
