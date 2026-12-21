# Authoring: the plugin format

A plugin is a directory, packed into a `.tgz` with `capybara-plugin pack` (the published
`@capybara-hq/plugin-tools`; `npx capybara-plugin check` runs the checks).

```
<plugin>/
  .capybara-plugin/plugin.json   the manifest (required)
  package.json                   npm metadata; `version` equals plugin.json `version`
  skills/<name>/SKILL.md         skills (scanned unless plugin.json lists them)
  connectors/<id>.json           connector templates (scanned unless listed)
  agents/<name>.md               agent templates (scanned unless listed)
  themes/<id>.json               themes (scanned unless listed)
  src/index.ts                   the extension (optional; bundled by the packer)
  migrations/*.sql, ui/**        extension migrations and UI files (optional)
```

A plugin without `src/index.ts` is declarative: skills, templates and themes only, no code runs.

## plugin.json

Add `"$schema": "https://capybarahq.com/schemas/plugin.v1.schema.json"` for editor support. The
file is strict: an unknown key is an error. Fields (agent templates are listed under `agents`):

<!-- generated:plugin-manifest -->
| Field | Type | Required |
|---|---|---|
| `schemaVersion` | `1` | yes |
| `name` | string | yes |
| `version` | string | yes |
| `publisher` | string | yes |
| `description` | string or object | yes |
| `displayName` | object | no |
| `icon` | string | no |
| `icons` | object | no |
| `license` | string | no |
| `homepage` | string | no |
| `dependencies` | array of object | no |
| `skills` | array of object | no |
| `connectorTemplates` | array of object | no |
| `agents` | array of object | no |
| `automations` | array of object | no |
| `themes` | array of object | no |
| `setupGuides` | array of object | no |
| `suggestedAppearance` | object | no |
| `client` | object | no |
| `extension` | object | no |
<!-- /generated -->

Rules that the schema cannot show:

- `name`: `^[a-z0-9][a-z0-9-]{0,63}$`. With an extension it must equal the extension's name.
- `version`: an exact semver version, equal to `package.json` `version`. While the platform is in
  release candidates, ranges on official packages are written `^0.1.0-rc.0`.
- `description` is a string or `{ en, zh? }`; `displayName` is `{ zh, en }`.
- `icon` is a `./` path to an `.svg` or `.png` inside the plugin.
- `icons` maps up to 32 keys matching `^[a-z0-9][a-z0-9-]{0,63}$` to such a path or to
  `{ light, dark? }` paths. Each file is at most 64 KiB. Conversation targets and plugin avatars
  use the keys. A missing dark variant uses the light file.
- `skills`, `connectorTemplates`, `agents`, `themes` list paths starting with `./` that stay inside the plugin.
  Omit them to scan the default folders. Names and ids are unique within the plugin.
- `dependencies`: plugin name plus semver range; no self-dependency.
- Write permission purposes in the extension definition, where the capability is declared.
  A tool can use `{ value: "read", purpose: { zh: "读取任务", en: "Read tasks" } }`.
  To share an explanation, list the exact members in `covers`, such as
  `{ covers: ["channel@1", "identity-source@1"], purpose: { zh, en } }`.
  A route can include `purpose` beside `method`, `path` and `access`. A capability flag uses
  `{ purpose: { zh, en } }` in place of `true`. Config fields use Zod metadata and migration
  tables are listed on the migration declaration. Overlapping rows are invalid.
  The packer retains the inline declarations, and the catalog derives the reviewed keys.
  Missing purposes are warnings during rollout.
- `permissions.silentTools` lists registered tool names that need to run without asking.
  Every name must also appear in `permissions.tools` and have a bilingual purpose via
  `value` or `covers`. The super admin reviews each name as a separate sensitive permission.
- `permissions.fullAccess.rawEgress` uses the same `{ purpose: { zh, en } }` form.
  Legacy kernels on the current approval path refuse a package that declares full access.
- `permissions.net.privateEndpoints: [{ alias, purpose: { zh, en } }]` names the
  `net.privateEndpoints` aliases (at most 10, `PRIVATE_ENDPOINT_ALIAS_RE`: lower-case words joined
  by single hyphens) a super admin may grant for the extension's requests made outside an
  organization. The alias name is fixed by the manifest; the operator configures exactly that
  alias. One sensitive key `permissions.net.privateendpoints:<alias>` per alias. A kernel whose SDK
  predates the field refuses the manifest (unknown permissions key `net`): set
  `extension.manifest.sdk` to a range that starts at the SDK release adding it, so such a kernel
  reports an unmet SDK range instead.
- `agents`: at most 64 templates (see `agent-templates`).
- `automations`: at most 32 automation templates, `automations/<name>.json`, checked by
  `parseAutomationTemplate`: `name`, `title`, `description`, `agent` (an agent template of this
  plugin), `prompt`, `trigger` (`{ kind: "event", types, filter? }` with types declared in
  `permissions.triggers.emit`, or `{ kind: "cron", expr }`; never `once`), `mode` (`new`, or
  `subject` with an event trigger), `grants` (`{ toolKey, connector? }`: tools of this plugin's
  extension or of a connector template it bundles; no `network:` grants), optional `unattendedAsk`
  (`fail` / `wait`) and `coalesceSeconds` (1 to 86400; the deployment cap applies). Installing the
  plugin creates no automation: a member activates a template for themselves, and an upgrade that
  changes a template only offers the member the update.
- `themes`: at most 10 `<id>.json` files; the id is the file's base name. A theme file is checked
  by `parseThemeFile` (schema `https://capybarahq.com/schemas/theme.v1.schema.json`).
  Besides schemes and `fonts`, it may set `logo` (`mark`, `wordmark`, `favicon`, `illustration`,
  `appIcon`, `appIconMaskable`), `decoration` (`dither` or `none`), `avatars` (at most 12 presets) and
  `hideAvatarPresets`; every file it names is checked and packed, and nothing else is served.
- `setupGuides` (at most 8): `{ id, place, templates?, capability? }`. Each guide is a Markdown document at
  `guides/<id>.md` (English, required) and `guides/<id>.zh.md` (Chinese, optional), shown where a
  person sets up what the plugin brings. `place` is `channel-connection` (New channel and the channel
  detail; the extension must provide `channel@1`; one per plugin), `connector-template`
  (`templates` names one or more of the plugin's `connectors/<id>.json`, so one guide may serve
  several templates; a template has at most one guide) or
  `extension-deployment` (the super admin's page of the extension; its checks get the extension's
  platform deployment config and `orgId: null`, for credentials such as a push provider's key;
  `capability` may name the point the guide sets up, e.g. `identity-source@1`, which must be one
  the extension provides, and the page links the guide from that capability's section) or
  `device-connection` (how a member connects a machine through a device provider). See "Setup
  guides" below.
- `extension` is written by the packer; never write it by hand.

## Setup guides

A guide is CommonMark + GFM:

- It starts with exactly one `# Title` (the guide's title, at most 100 characters); use `##` to
  `####` below it.
- `{{name}}` variables come from the place, and none is ever a secret: everywhere `publicUrl`,
  `orgName`, `pluginName`, `pluginVersion`, `mode`; `channel-connection` adds `webhookUrl`,
  `signInCallbackUrl`, `connectionName`; `connector-template` adds `oauthCallbackUrl`,
  `signInCallbackUrl`, `templateId`, `templateName` (the template the guide is shown for),
  `connectorName`; `extension-deployment` adds `signInCallbackUrl` (no modes, admin audience
  only); `device-connection` has only `publicUrl`, `orgId`,
  `orgName`, `pluginName` (no modes, member audience only). In `yaml` / `json` code put a
  variable inside double quotes. Directive lines and fence info strings hold no variables.
- Sections: a line `::: mode webhook` (modes `long_connection`, `webhook`; channel guides) or
  `::: audience member` (audiences `admin`, `member`; connector template guides) opens one, `:::`
  closes it, both in column 0. Only a mode section may sit inside an audience section. Text outside
  every section applies to all.
- Checks: a line `::check <id> <label>` is a live status row. `<id>` is one of the extension's own
  checks (registered with `ctx.setup.check` and listed in `permissions.setupChecks`; see
  `extensions`) or a platform check `capybara:<id>` (`public-url`, `webhook-public`,
  `webhook-received`, `connection-active`, `oauth-client`, `connector-tools`,
  `connector-connected`, `oauth-token-endpoint`). The label is plain text, at most 80 characters.
- Code fences: `<language> title="<text>"`; every block gets a copy button. Indented code blocks are
  refused. Raw HTML shows as text, images are never loaded, and only `https:` links stay links.
- The zh document has the same sections, the same check ids and byte-equal code blocks.
- Limits: 64 KiB per document, 24 code blocks, 16 checks, 16 sections.

`capybara-plugin pack` and `check` validate the documents; `capybara-plugin guide <id> [--locale zh]
[--mode m] [--audience a] [--var name=value]` prints a guide as an admin will see it.

## Importing

Plugins reach a deployment through a marketplace (npm, archive, git or path sources) or a direct
import. The super admin reviews one import screen (permissions, components, scope) and confirms
it; an org can upload its own plugin, which the super admin approves if it carries an extension.
