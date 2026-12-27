# Writing extensions: Trust model and permissions

Part of [SKILL.md](../SKILL.md).

## Trust model (know this before writing or installing an extension)

- **Admission and placement.** Source and integrity checks admit exact bootstrap pins and official
  marketplace packages with verified publisher proof or a reviewed pin-only grant. A bootstrap
  install is admitted on the kernel's own pin or on a pin of the deployment's latest bootstrap run
  (named in the latest completed `bootstrap_runs` results, or recorded after it by a run still in
  progress; recorded as a platform catalog version with source `bootstrap`, bytes checked against
  that integrity:
  `extensions/bootstrap-recorded-pins.ts`), so the old and the new kernel of a rolling upgrade
  both serve it on either pin; any other version, an earlier pin included, waits as
  `bootstrap_pin_moved` (pending, with the CLI and web steps to the pin as its action), never
  `failed`. A run of `capybara bootstrap --manifest <path>` makes that manifest's pins trusted until
  the next run: run only a released manifest. Every installed
  revision uses its own covering grant to determine placement. Config-declared extensions use
  their operator-selected archive or in-process entry under the approved bootstrap batch.
  The Linux sandbox enforces process, database and network boundaries. Isolated server code uses
  a dedicated database identity and obtains outbound network access through `ctx.net`.
  The child never holds a database password: each replica's PostgreSQL multiplexer of the
  login (`isolated/pg-multiplexer.ts`) gives each lane a socket, admits single-use lease tokens
  issued for one invocation (the first sent with its request when the permission set has
  tables, the rest asked with `db.lease`; the connection serves only that invocation), pools
  transactions (`DISCARD ALL` and the org scope set by the kernel before each one, session state
  refused by `pg-sql-guard.ts`) and logs in upstream by SCRAM-SHA-256 with the password the host
  keeps (`isolated/pg-credential.ts`, which follows rotations like a `ctx.db` pool).
  [Extension isolation design](../../../../docs/superpowers/specs/2026-12-03-extension-isolation-design.md)
- **Isolation is the boundary; full access is a reviewed exception.** In the isolated tier the
  sandbox enforces what the manifest declares. A revision that runs in process (or in the page, or
  outside the device sandbox) has the realm's privileges: its full access is granted per realm with
  the forcing keys that need it and a reason, and the review shows that org scope cannot confine
  it. Before approving full access, review the extension as code that can do anything (source,
  publisher, migration SQL).
- **Leased codec methods and result sinks** (plan task 3.2e). Catalog 12 marks `web-fetch@1`
  isolatable. The old `webFetchFixture` flag is a no-op. A codec method is unary,
  at most `CODEC_RPC_CEILING_MS` (60 s; the registry refuses more), unless it declares
  `lease: true`. A leased call takes a stream slot and runs under an RPC lease the kernel renews:
  first the lane start budget (10 s), then the method limit from the ready lane (`web-fetch.fetch`:
  10 minutes), always capped by the caller's deadline (the WebFetch call's). It also ends as soon as its
  revision starts to drain (`ctx.draining`, aborted in `beginDispose`), where a unary call keeps
  the drain's time. A result larger than a
  frame goes through the invocation's sink: the child sends `codec.write` chunks (at most 64 KiB,
  within the sink's cap, never above `CODEC_SINK_MAX_BYTES`, 8 MiB) before it replies, and the
  kernel takes the bytes with the reply. A fetch asks for `min(web.fetch.maxPageChars, 2,097,152)`
  characters, so its sink is at most 8 MiB, one per stream slot, and all sinks of a replica share
  one budget (`CodecSinkBudget`, 256 MiB, held by the extension host): past it `codec.write`
  answers `overloaded`, logged once per sink, and the fetch fails as `unavailable`. Each `net.fetch` of a
  `web-fetch.fetch` invocation counts, every redirect hop included: the eleventh is refused, logged
  with `plugin`, `orgId` and `hops` only (never the URL), and the call fails with an actionable
  `ToolError`. The reply's `chars` is at most the `maxChars` asked for. `web-fetch.fetch` gets the
  org's public config and `credentialPresent` in its request, like `web-search.search`; its key
  reaches a request only through a `web-fetch.fetch` credential placement.
- Review only looks at the static manifest and migration SQL in the package and does not execute extension code; statements in a migration that write outside the extension's own schema, change permissions / roles, create functions / triggers or control transactions (`foreign_schema`), destructive statements (`destructive_migration`) and `DO` blocks (`dynamic_sql`) are listed as sensitive warnings (not rejected). **The digest of the warnings counts toward the revision review** (permission key `migration.warnings:<digest>`, Ruling P4): a new version whose permissions are unchanged but whose migration warnings changed (such as a newly added `GRANT`) also needs re-approval.
- **Do not run `pnpm pack-plugin` on untrusted source**: packing uses esbuild, resolving against the extension's `node_modules` and bundling dependencies, and then `import`s the bundled entry module to generate the static manifest, so the extension's module top-level code executes on your machine.
- Unpacking on the kernel side always goes through `extractExtensionPackage` (`packages/kernel/src/extensions/package.ts`, with the same path / type / entry count / unpacked size limits as `readExtensionPackage`; validate with the latter first); do not write your own `tar -x` or use a third-party unpacker.

## Isolated model providers

Catalog 18 allows isolated `model-provider@2` revisions. Provide only this point with no
required or optional dependencies. Only setup checks may accompany the provider. The child
refuses tools and hooks. Declare `permissions.credentialPlacements` for brokered credentials.
For a `vendor-region` destination, bind each operation to a reviewed method and path in the
selected profile. The kernel resolves the region and applies credentials outside the child.
Never retry inside the extension.

On both tiers the kernel estimates each embedding input with `estimateTextTokens`. An estimate
above the resolved listing's `embedding.maxInputTokens`, or a missing or invalid limit at
dispatch, returns `invalid_request` before the provider runs.

## Permission review, grants and revocation (enforced from 1.5a)

Spec: [extension permission model](../../../../docs/superpowers/specs/2026-12-04-extension-permission-model-design.md).

- **Purposes.** Every declared key needs a bilingual purpose: inline `{ value, purpose }` (or
  `purpose` on a flag) in the manifest, `.meta({ purpose })` on a config field, and
  `{ dir, tables: [{ value, purpose }] }` for migration tables. A full-access-risk declaration
  without one fails `capybara-plugin check` (`perm-full-access`). Other missing purposes fail with
  `perm-purpose-missing`. The revision waits as **Republish with purposes** without a grant.
- **Execution decision** (`extensions/execution-realm.ts`, the catalog's realm fit): a revision
  runs isolated, or needs full access per realm, each with its forcing keys: a declaration without
  an isolated contract, `execution.provider.unsupported:<point>` for a provided point,
  `execution.config.unsupported` for a deployment config schema outside the isolated subset,
  `host.no-isolation` on a host without the supervisor; client code needs browser full access and a
  host service device full access. An unknown key makes the decision unconfirmable. The decision
  places the revision: isolated, in process only under a grant covering every forcing key, pending
  review when a live grant does not cover them, and on a replica whose supervisor fails not served
  at all (`isolation_unavailable`, the deployment status `degraded`; never an in-process fallback).
  A config-declared extension without an isolated archive always runs in process (the operator
  chose that module).
- **The review** (`extensions/revision-review.ts`) binds a `review:v1:<sha256>` hash to the
  revision, every permission and purpose row with its risk, the previous approval and the diff,
  the org scope, the approver authority, the publisher evidence, the realms and the catalog and
  contract versions. It binds only the host profile (isolation configured or not); the live
  supervisor state is shown beside it. Re-consent is anything that is not a continuation of the
  install's approved grant (a new or broadened key, a changed purpose in either language, a wider
  scope, full access not covered, another or unverified publisher, a lower version); a continuation
  carries the approved grant's authority and records `extension.full_access_continued`.
  `pin_only` evidence gets the same review and never continues.
- **Acknowledgement.** A review grant that confers full access needs one explicit acknowledgement
  per realm bound to the review hash (`fullAccessAcknowledgement`). A missing or invalid
  acknowledgement refuses the confirmation (409 `plugin.full_access_ack_invalid`).
- **Where grants come from:** the catalog import and import-and-update confirms and `POST
  /api/v1/admin/extension-permissions/:name/approve` (a super admin), `capybara extensions approve <name> --review-hash <hash>
  [--acknowledge-full-access <realms>]` (`operator_cli`), `capybara bootstrap approve` or a
  `bootstrap.approvedReviews` preseed (operator), `extensionPermissions.autoApprove` (development
  only; refused in official images and with `NODE_ENV=production`). An install's approved and
  candidate revisions follow the deployment (`ExtensionAdminOps.install`; a downgrade is a rollback,
  served only under its own grant).
- **Revocation** (`POST …/:name/revoke`, `extensions.revoke-permissions`): keys (a realm's full
  access is its `execution.full-access:<realm>` key) or the whole grant; a revoked or retired
  revision comes back only through a new review. The revocation is written, audited and bumps the
  grant epoch, and every replica's lease enforces it within five seconds (see below).
  `host.no-isolation` is retired from live grants once the supervisor stays ready; a point's
  forcing keys (`execution.provider.unsupported:<point>`, a consumer's declaration key) once the
  catalog marks it (`ISOLATED_SINCE`) and every live replica reports that catalog version
  (`extension_replica_isolation.catalog_version`, fail closed while any does not).
  The same rule applies to `ISOLATED_SURFACE_SINCE` for each HTTP access level and `ui.embed`.
  Retiring a forcing reason preserves the reviewed route or embed permission.
- **Reading the state:** `GET /api/v1/admin/extension-permissions` (decisions: `granted`,
  `partially_revoked`, `missing_grant`, `awaiting_acknowledgement`, `scope_exceeds_grant`,
  `realm_uncovered`, `missing_purposes`, `unknown_digest`, `unreadable`; grants; per-replica
  placements), `GET …/:name/review`, `GET /api/v1/admin/extension-isolation` (per replica the first
  failed supervisor check, the paused plugins, the private endpoint gaps; nothing probed when
  isolation is not configured). Org admins see a read-only `fullAccessDisclosure` on the org
  catalog item.
- **Private endpoints:** an extension's `ctx.net.fetch` outside an org reaches a private
  destination only through a `net.privateEndpoints` alias that lists the plugin; gaps show in the
  admin health and the isolation status.
