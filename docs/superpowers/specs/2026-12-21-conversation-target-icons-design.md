# Conversation target icons as plugin display files

Status: design, 2026-12-21. Refs #2410 (local agents UI integration).

## Intent

Local agents (Claude Code, Codex, Antigravity, Copilot CLI, Qwen Code, Kimi Code, DeepSeek
Harness) appear in the conversation list, the new conversation picker and the conversation
header with their vendor's official logo. Today a `conversation-target@1` provider returns each
target's icon as an inline `data:image/svg+xml` string (≤ 8192 characters, #2418) or a URL,
and the kernel forwards it unchanged on every `targets()` call. That bypasses the rule every
other plugin image follows: the plugin declares the file, the kernel checks its bytes once at
import, stores it as a display file in PG and serves it from its own route with the plugin icon
headers.

This design moves target icons onto that rule. A provider names an icon; it never sends image
bytes or URLs.

## Rulings (maintainer, 2026-12-21)

1. All local agents use the vendor's official mark, not only Claude: OpenAI Blossom (Codex),
   the Antigravity icon, the GitHub Invertocat (Copilot has no standalone icon since 2025), the
   Claude icon, the QwenLM organization mark (Qwen), the DeepSeek whale (DeepSeek Harness), the
   Kimi logo. Kimi is included although its logo terms restrict use; the project accepts the
   risk and withdraws a mark when its owner objects.
2. Icons are provided by the plugin under Capybara's plugin icon rules (this document).

## Design

### 1. Declaring icons (`plugin.json`)

A new optional field `icons` maps an icon key to a file:

```json
{
  "icons": {
    "claude": "./assets/logos/claude.svg",
    "codex": { "light": "./assets/logos/openai.svg", "dark": "./assets/logos/openai-dark.svg" }
  }
}
```

- Key: `^[a-z0-9][a-z0-9-]{0,63}$`, at most 32 keys.
- Value: a path, or `{ light, dark? }`. A plain path is used in both schemes.
- Each file follows the plugin `icon` rules: a safe `./…` path, `.svg` or `.png`, the bytes
  really svg / png (`iconProblem`), ≤ 64 KB. `capybara-plugin check` and `pack` refuse a missing
  or bad file; `pack` ships the files; the kernel import checks them again.
- The SDK parser owns the shape (one parser for check, pack and the kernel).

### 2. Import and storage

- The files join the display files (`displayFilePaths`): content-addressed rows in
  `catalog_files`, written in the staging transaction, never object storage.
- The catalog version row records `icons` as `{ key: { light: sha256, dark?: sha256 } }`
  (new column, migration; no backfill: a version imported before has no named icons).
- A version's named icons change only with a new version, like the plugin icon.

### 3. Serving

- `GET /api/v1/orgs/:orgId/catalog/:itemId/icons/:key?v=<version>&scheme=light|dark`, served
  with the plugin icon headers (`sendCatalogIcon`: nosniff, CSP sandbox, cache by version).
- Visibility is the plugin icon's (`PluginIcons`): the org's catalog shows the item to the
  caller. Members read it; guests only where they read the plugin icon today.
- An unknown key, or `dark` asked where none is declared, serves the light file or 404
  `component.not_found` (no fallback to another plugin).
- Admin route `GET /api/v1/admin/catalog/items/:itemId/icons/:key` for the super admin views.
- Both routes are Platform exclusions like the existing icon routes (`check:platform-ops`).

### 4. Targets

- `ConversationTargetInfo.icon` becomes an icon key (same regex), never a URL or data.
  The `data:` and URL forms of `TargetIconSchema` are removed (pre-0.1.0, no compatibility).
- The kernel resolves the key against the serving revision's catalog version and returns
  `icon: { light: url, dark?: url } | null` in `GET …/conversation-targets` and wherever a
  target's identity is projected (conversation rows, the conversation's target info).
- A key the version does not declare → no icon and one warning per extension revision, never a
  refused target list.
- A new external conversation stores the validated `iconKey` with its `targetKey`; lists and
  details resolve stored keys in one batch against the current serving revision. Conversations
  created before this change have no key and show the neutral avatar (no fallback matching).
- An extension with no catalog item (tests, config-loaded fixtures) gets no icon.
- Resolution is a batched read (`PluginIcons`); no per-target query and no extra `targets()` call.

### 5. Web

- Every place that shows a target's identity uses the resolved icon: the sidebar group header,
  conversation rows (desktop and mobile), the new conversation picker, the conversation header
  segment. Inbox and push rows do not name the target today and stay unchanged.
- The design `Avatar` image value gains an optional dark source; the shell picks by the active
  scheme. No styles in `apps/web`.
- No icon → the existing neutral avatar (initial or device mark).

### 6. Plugin UI

- The plugin's own pages (the local agents management page) show the same files: page data
  carries the key, and `@capybara-hq/plugin-client` `Avatar` accepts `{ pluginIcon: key }`,
  resolved by the host from the calling plugin's own icons of its selected build (a plugin
  cannot name another plugin's icons; a negative test covers it). This replaces copies of logo bytes in the plugin's client bundle.
- `pnpm gen:plugin-client` plus a changeset (`check:plugin-client-api`).

### 7. The local agents plugin

- `assets/logos/<vendor>.svg` (official files, unmodified, clear space kept; dark variant where
  the vendor publishes one), declared under `icons`, one key per kind.
- `targets()` sends the kind's key. The inline data strings and the logo test that compared them
  are removed.
- README "Logos" and `THIRD-PARTY-NOTICES.txt` list each mark's source URL and owner, state that
  the marks belong to their owners and imply no endorsement, and say a mark is withdrawn on its
  owner's request.

## Tests

- SDK: `icons` parser (keys, limits, variants, bad paths); target info refuses a non-key icon.
- plugin-tools: check / pack refuse a missing, oversized or non-svg/png file; pack ships them.
- Kernel: import stores the files and the version map; the route serves with the icon headers,
  honours the visibility gate (member yes, other org no), 404 on unknown key; targets resolve keys
  in one batched read; an undeclared key drops the icon with one warning.
- Web: each surface renders the resolved icon; dark scheme picks the dark file; no icon falls back.
- Plugin: every kind has a declared key whose file passes `iconProblem`.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Before 0.1.0:** the inline `data:` / URL target icons are removed outright.
- **Plugins and the catalog:** display files are verified and stored at import; no new path
  serves plugin bytes outside kernel routes.
- **Platform tool:** two new routes, both exclusions with a reason (icon bytes).
- **Public API reports:** SDK (`icons`, target icon key) and plugin-client (`Avatar` plugin icon)
  change their reports with changesets.
- **Migrations:** one column on the catalog version table, `IF NOT EXISTS`.
- **Web UI:** pages stay design components only; the dark source lives in the design `Avatar`.

## Order

1. Core PR (SDK + plugin-tools + kernel + web + plugin-client), one change set.
2. Core RC.
3. Plugins PR: official logo files, `icons`, target keys, management page via `pluginIcon`,
   notices.
4. Real-machine check of every surface in light and dark, desktop and compact.
