# CSS-only clients and client realms

Wave 2.3d of the [extension permission model plan](2026-12-04-extension-permission-model.md)
implements the declarative client path and the browser realm declaration in the
[permission model spec](../specs/2026-12-04-extension-permission-model-design.md#ui-themes-and-embeds).
Refs #1519.

## Manifest and tooling

- A standalone stylesheet package has a top-level packed `client` section with at least one
  stylesheet and optionally its own assets. It carries no client entry, realm, or extension
  section. The packer discovers the existing `client/styles` and `client/assets` source directories
  when there is no `src/index.ts`. The packed section uses the existing client file paths,
  integrity map and API version. It can accompany a theme or other declarative content.
- For an executable client, authors declare `client.realm` in the source plugin manifest.
  The packer copies it into the packed `extension.client` beside the browser entry it builds.
  The SDK accepts exactly `isolated` and `inPage`. During the release train, an executable entry
  without a realm retains the existing in-page placement and browser full-access approval.
  The packer and checker warn until PR-B requires the declaration after republishing. A realm
  without a browser entry, a browser entry in a standalone section,
  or a standalone section alongside an extension is invalid. Source and packed manifests
  get the appropriate shape checks so authors cannot supply their own packed artifact metadata.
- Keep the existing `extension.client` path for plugins with server code. In-page JavaScript
  still needs `permissions.client`, its component declarations, and the revision's browser
  full-access approval. The `isolated` declaration is valid syntax, but kernel admission must
  refuse an executable isolated client while the remote-rendering bridge is unavailable.
  A declaration of isolation never grants access to the in-page runtime. This task leaves the
  existing serving and grant paths for server-backed builds in place.
- Reuse the packer's client file construction and the SDK's shared CSS tokenizer. The packer
  and kernel both check the `extensions` layer, reject `@import` and external or unlisted
  URLs, and enforce the existing asset allowlist and byte limits. A package must account for
  every file under `dist/client/`. Existing selector advice remains advisory. Regenerate the
  plugin package schema and SDK API report and add changesets for the published packages touched.

## Storage, activation, and delivery

- Catalog prepare checks standalone client files before staging, as it already does for
  extension clients. Persist the checked styles and assets alongside the catalog version's
  existing objects and file digests under that version's object prefix. The checked file
  inventory is part of the prepare/confirm review. This reuses catalog version storage,
  reference tracking and cleanup without creating an extension package, install, lease,
  registration, or lane. It needs no database migration.
- Derive standalone stylesheet availability from the catalog's applied, effective version
  and existing org usability predicate, with the current platform switch, named scope and
  dependency rules. An org upload follows the catalog upload, apply and sharing flow. The CSS
  runs only in the owning org even if the associated catalog content is shared. Platform and
  official styles follow the existing workspace scope. Keep the bootstrap restriction because
  client assets need object storage.
- The admin shell already excludes org styles; the workspace-to-admin boundary loads a new
  document. Safe mode omits styles, but neither it nor the CSS layer protects a normal
  workspace dialog from arbitrary author selectors. An org-owned stylesheet may style only
  the empty, fixed-size `[data-part="org-style-accent"]` below its workspace sidebar brand.
  The import gate accepts one rule, with a literal background color or the URL of a listed
  local image. It refuses other selectors, declarations, generated text and positioning.
  The design layer supplies layout and makes the accent non-interactive. Step-up, full-access
  confirmation, permission review and destructive confirmation remain outside this surface.
- List a standalone build in the existing org client response with its checked stylesheet refs,
  `entry: null` and no components. Use the catalog content digest as the immutable build key
  and the catalog object's `dist/client/` prefix as the source. Fetch rechecks authenticated
  membership in a live org where that exact build is usable, the client kill switch, and the
  exact manifest key. Reuse private cache and CSS/SVG delivery headers. The main shell and
  browser code paths already understand a client item with no entry. A theme that previously
  shipped a server stub should appear only once after switching versions. The script-backed
  build remains subject to its existing install, serving heartbeat and approval gates.

## Verification and release

1. Cover declared realm values and the transitional warning for a missing realm in SDK and
   pack/check tests. Check
   that the kernel refuses executable `isolated` declarations before any assets are published
   and still admits authorized `inPage` builds through the existing path.
2. Pack a CSS theme without importing or emitting a server entry. Refuse a standalone client
   bundle, an unlisted script, a remote or imported stylesheet, and a mismatched integrity.
   Check the same CSS vectors through the packer and the import path.
3. Import and activate the theme on the normal catalog path, then list and fetch its CSS as
   an authorized org member. Show that no server package, extension install, or serving lane
   is created. Cover another org, the admin shell, safe mode and a rejected step-up hiding rule.
   Keep the existing server-backed client and theme tests green.
4. Rebase the generated SDK report and any catalog changes if another wave task lands first.
   The release order is the batched SDK and toolchain RC, themes republished by the plugins
   owner, then pin updates in core. This PR prepares the core and SDK changes. It does not
   republish plugins or change pins ahead of republished artifacts. PR-B removes the in-page
   default and requires an explicit realm once the republished artifacts are pinned. If a platform theme replaces
   an already-installed extension with a standalone package, first uninstall the old extension
   through the existing platform flow. An executable theme retaining its client features must
   republish with its explicit in-page realm.

## AGENTS.md rules touched

- Plugin import and extension UI. Preserve prepare/confirm review, declared browser realm,
  approval per revision and scope, and integrity-checked delivery.
- Multi-replica access. Catalog visibility and asset access come from PostgreSQL on each
  request. Reuse the existing org predicates and object storage lifecycle.
- Public SDK and plugin format. Regenerate reports and schemas and include changesets.
