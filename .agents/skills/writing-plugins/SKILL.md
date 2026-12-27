---
name: writing-plugins
description: 'Use when changing the plugin package format, SDK parsers and JSON Schemas, capybara-plugin toolchain (packages/plugin-tools), kernel catalog (src/catalog), marketplaces, platform import review, plugin scope, client code packing, Claude Code plugin import, bootstrap.json, or org install and upgrade flows.'
---

# Writing plugins

Terms: a **plugin** is the install and distribution unit: a bundle of at most one **extension** (in-process code, `.agents/skills/writing-extensions`), skills, connector templates and agent templates (`agents/<name>.md`, sub-agents a parent agent can dispatch), possibly depending on other plugins. The **catalog** is what a deployment has imported for its orgs to install; it holds one kind of item, the plugin. A **marketplace** is a `marketplace.json` listing importable plugins.

Spec: `docs/superpowers/specs/2026-10-22-package-ecosystem-design.md` §4, §5.2, §6, §10, amended by `2026-11-05-plugin-component-management-design.md` (scope replaces policy, grants and the install-deployment step).

This skill covers what core owns: the plugin format as the SDK parsers and the kernel readers enforce it, the `capybara-plugin` toolchain (`packages/plugin-tools`), the catalog (readers, network rules and git access of marketplaces, platform import and review, the CLI, Claude Code translation, bootstrap plugins, org install, upgrade and uninstall). **Writing, packing, versioning and releasing a plugin** is in [writing-plugins in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-plugins); the official plugins live in that repository (the official marketplace `https://github.com/capybara-hq/plugins.git`). Core's only plugin is `plugins/model-fake`; the fake extensions under `packages/testing/fixtures/extensions/*` use the same layout. Core's writing skills cover the kernel side; a contract change needs a PR in core first, then the plugins follow.

**The official marketplace** is a git marketplace, on by default (`marketplaces.official.enabled`; `marketplaces.official.url` defaults to `https://github.com/capybara-hq/plugins.git`). Offline deployments set it to `false`, and every test kernel config, the e2e stack and the docker smoke tests turn it off unless the test is about it (checked by `packages/kernel/test/offline-configs.test.ts`).

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Plugins and the catalog:** plugin tgz with `.capybara-plugin/plugin.json`; downloads always
  verified against recorded integrity. Official bootstrap pins and marketplace imports and upgrades
  require verified npm publish and workflow attestations against the bundled trust root by default. Only
  a super admin can choose audited pin-only admission for the official marketplace. Bootstrap
  startup checks the reviewed SHA-512; every admin-supplied URL goes through
  `packages/kernel/src/net` (and a URL a person supplies to a plugin, an overridable config URL included, through `ctx.net`). A
  platform item's scope (`all` / `optional` / `named`; an org admin may switch `all` off too,
  only built-in items are fixed) decides where it
  is on. Org uploads accept declarative packages only. A super admin imports packages with
  extensions or browser client code as platform plugins. An import or upgrade review binds the
  extension revision's permission review (`review:v1:` hash over purposes, scope, provenance,
  approver authority and realms); its confirm records the revision grant (full access with one
  acknowledgement per realm).
  widening a plugin's scope is the web's (Platform and token writes only narrow). Install, upgrade and enable collect no input: every connector template that is on becomes a
  connector in the org, one that needs an org credential or OAuth client waits as `needs_config`
  (待配置) until an admin configures it on the connectors page; a `needs_config` connector is never
  called. An org's plugin switch installs and uninstalls (the only org switch that uninstalls); a
  component's switch, the extension's included, starts or stops that component only and keeps the
  plugin installed. A platform item's skills, agent templates and connector templates are platform components, one version per
  deployment, never copied into orgs; an org-owned item reaches another org only through the share
  gate (`owner_org_id IS NULL OR shareable`). An agent template describes a whole agent: any member
  creates a private copy from it (a missing connector becomes a pending entry, a setup request goes
  to the org admins), org admins save agents as org templates; spec §15 of
  `docs/superpowers/specs/2026-11-05-plugin-component-management-design.md`.

## Layout

A plugin is a directory, packed into an npm-pack tgz:

```
<plugin>/
  .capybara-plugin/plugin.json   the plugin manifest (required in the source; the packer adds `extension`)
  package.json                   npm metadata; `version` equals plugin.json `version`
  skills/<name>/SKILL.md …       skills (scanned unless plugin.json lists them)
  connectors/<id>.json           connector templates (scanned unless plugin.json lists them)
  agents/<name>.md               agent templates for sub-agents (scanned unless plugin.json lists them)
  src/index.ts                   extension source (optional; bundled into dist/index.mjs)
  migrations/*.sql, ui/**        extension migrations and UI files (optional)
  src/client.tsx (or .ts)        browser entry of the extension (optional; bundled into dist/client/client.mjs)
  client/styles/*.css            plugin CSS (optional; each file wrapped in `@layer extensions`)
  client/assets/**               files plugin CSS and code refer to (optional)
  README.md, LICENSE, NOTICE
```

`pnpm pack-plugin <dir> [--out <dir>]` (`capybara-plugin pack` of the published `@capybara-hq/plugin-tools`, `packages/plugin-tools`; outside this repository `npx capybara-plugin pack <dir>`, and `capybara-plugin check` runs the plugin checks) packs it: it validates the source `plugin.json`, bundles `src/index.ts` when it exists (a plugin without one is **declarative**: no esbuild runs and the package has no `peerDependencies`), ships `skills/**`, `connectors/*.json`, `agents/*.md`, the listed paths and icons, writes `package.json` (no `capybara` section) and the final `.capybara-plugin/plugin.json` with `extension = { entry: "./dist/index.mjs", manifest: <static extension manifest>, migrations?: "./migrations", ui?: "./ui", configSchemas?: { deployment? } }`, and produces a reproducible tgz. `configSchemas` are the extension's config schemas as form JSON Schemas (the SDK's `configJsonSchema`, with the `x-ui` hints of `ui()`; each ≤ 96 KiB), so a replica that has not loaded the extension still draws its form (extension config forms spec §4.5); the packer refuses hints with problems (`validateConfigUi` at the level, or `options` / `presets` on a secret, which the JSON Schema would drop). The packer fails early on a missing listed path, a skill directory without `SKILL.md`, an invalid `connectors/*.json` or `agents/*.md` and an empty plugin (`a plugin must contain an extension, a skill, a connector template or an agent template`).

The format and its validation are pure functions in the SDK: `packages/plugin-sdk/src/plugin-manifest.ts` (`parsePluginManifest`, `parseConnectorTemplateFile`, `PLUGIN_MANIFEST_LIMITS`), `plugin-package.ts` (`validatePluginPackageJsonFor`, `validateConnectorTemplate`), `marketplace.ts` (`parseMarketplaceManifest`, `marketplaceEntryVersion`). The kernel reads a plugin in `packages/kernel/src/catalog/plugin-package.ts`: `readPluginPackage` unpacks a tgz and hands its files to `readPluginFiles(files, opts)`, which a git tree goes through too, so tgz and git share every check. The plugin is always hostile input, every problem is collected, and nothing is written until all checks pass.

- **From git, `package.json` is optional** (spec §4.1 needs it only for npm): the package name is then null and the item is identified by its git source (host, repo, path), so an unrelated repo with the same plugin name never adds versions to it. A plugin **with an extension** still needs `package.json` (its `peerDependencies` ranges are checked), and its whole folder is packed into a deterministic tgz (`packPackageTgz`) and read like an upload. A folder without `plugin.json` but with `skills/` is a **skills-only plugin**: named after the marketplace entry (a direct import: the last segment of `path`, else of the repo URL without `.git`), versioned per spec §5.3, published by the marketplace's `owner.name` (else `<host>/<owner>` of the repo). An archive without `plugin.json` is a skills-only plugin the same way.
- **Content digest** (`contentDigest`, computed for every import, stored on the version): sha256 hex over the sorted file list, one line `path + "\0" + sha256(content) + "\n"` per file, so a tgz and a git tree of the same files have the same digest whatever the archive bytes.
- **Versions** (`versions.ts`, spec §5.3): `plugin.json` version, else the entry's `version`, else `0.0.0-git.g<sha12>` (git) / `0.0.0-sha256.h<12>` (archive). Re-importing an imported release with **another** digest records `<version>+git.<sha12>` (git) or `<version>+sha256.<12>` (archive, npm, upload) and never overwrites the imported version; the same digest is `catalog.version_exists` ("already imported"). Ordering is semver ignoring build metadata, ties by import time; ranges ignore build metadata.

**JSON Schemas**: `packages/plugin-sdk/schemas/plugin.v1.schema.json`, `connector-template.v1.schema.json` and `marketplace.v1.schema.json` are generated from the zod schemas by `pnpm gen:package-schemas` and drift-checked by `check:package-schemas`; regenerate them after changing a schema. Files may set `$schema` to `https://capybarahq.com/schemas/<file>`. Rules JSON Schema cannot express (path safety and nesting, uniqueness, no self-dependency, the extension's name and version equal to the plugin's, template static rules, unique `(name, version)` in a marketplace) are decided only by the parsers, so external CI must run them too.

## References

Read the reference file matching the area you are changing:

| Reference | When to open |
|---|---|
| [references/manifest-and-toolchain.md](references/manifest-and-toolchain.md) | `capybara-plugin` toolchain (`pack`, `check`, `sync-versions`, `marketplace`, `release`) and `plugin.json` schema, dependencies, and versions |
| [references/client-guides-and-connectors.md](references/client-guides-and-connectors.md) | Client code (`extension.client`, `suggestedAppearance`), `setupGuides`, and connector templates (`connectors/<id>.json`) |
| [references/marketplaces.md](references/marketplaces.md) | `marketplace.json` format, HTTP/git marketplaces, npm/archive/git sources, network rules, and provenance checks |
| [references/platform-import-and-scope.md](references/platform-import-and-scope.md) | Platform import review (`/api/v1/admin/catalog/*`, `reviewHash`), plugin scope, platform components, org uploads, CLI, and agent templates |
| [references/claude-code-and-bootstrap.md](references/claude-code-and-bootstrap.md) | Claude Code plugin translation (`src/claude-code/`) and `packages/kernel/bootstrap.json` pins and `check:bootstrap` |
| [references/org-install-and-update.md](references/org-install-and-update.md) | Org plugin switch, install/uninstall, skill conflicts, platform plugin updates, and staged update wizards |

## Tests

- Catalog: `packages/kernel/test/catalog/` (`plugin-import`, `plugin-install`, `platform-update`, `catalog`, `org`, `requests`, scope and sync, `marketplaces`, `cli`, `one-kind-migration`), the helpers `pluginTgz` / `legacyTgz` (`packages/kernel/test/helpers/plugin-packages.ts`) and `skillPlugin` / `templatePlugin` / `bundlePlugin` (`packages/kernel/test/catalog/packages.ts`), the dual-replica acceptance test `m6-segment3.dual.test.ts`, and `apps/capybara/test/plugins.test.ts`. A real plugin package in a kernel test is a fake extension packed with `packFixture` from `@capybara-hq/testing`, never an official plugin.
- Toolchain: `packages/plugin-tools/test` (packer, checks, sync-versions, marketplace, release; the fake npm registry), with red fixtures in `packages/plugin-tools/fixtures/`.
- Format: `packages/plugin-sdk/test` for the parsers; regenerate the JSON Schemas with `pnpm gen:package-schemas` after changing one.
- A change to the format or the toolchain is a change for every plugin author: add a changeset for `@capybara-hq/plugin-sdk` / `@capybara-hq/plugin-tools`, and run the plugins repository's `capybara-plugin check` against it before release.
- Run `pnpm exec vitest run <path>` from the repo root.
