# Plan: silent tool invocation as a reviewed permission

Spec: [2026-12-07-tool-silent-invocation-permission-design.md](../specs/2026-12-07-tool-silent-invocation-permission-design.md).
Decision: #1622 (option C). Tracking: #1519. Starts after #1631 is merged (it touches
`isolated/revision.ts`, `admission.ts`, `registry.ts`, `pipeline.ts`).

## Waves

Tasks in a wave have disjoint files and run in parallel. Each wave has one batched review.

- **Wave 1:** T1 (SDK contract).
- **Wave 2:** T2, T3, T7, in parallel.
- **Wave 3:** T4 and T5 land together so the registry enforces the revision grant as soon as
  isolated registrations preserve the requested policy. This change gets its own review on the
  most capable model because it touches the trust boundary and multi-replica behavior.
- **Wave 4:** T6 (web; needs T2's view rows), then T8 (docs).
- **Release:** kernel, SDK and plugin-tools first. Then T9 (plugins repository), T10 (core pins),
  and T11 (prod).

## T1: SDK declaration, key and catalog (wave 1)

Files: `packages/plugin-sdk/src/{permission-declarations,permissions,permission-catalog}.ts`,
`packages/plugin-sdk/schemas/plugin.v1.schema.json`, SDK tests.

- **Declaration:** add `silentTools?: PermissionDeclaration<string>[]` to the declared lists.
  `normalizePermissionDeclarations` expands it like `tools`, with the purpose required.
- **Validation:** every covered name must be in `tools`. The parser error names the missing tool.
- **Key:** `permissionKeys` emits `permissions.tools.silent:<name>`.
- **Catalog:** new family `permissions.tools.silent`. Risk Sensitive, the spec's reason, realm fit
  `isolated`. Bump `PERMISSION_CATALOG_VERSION`.
- **Schema and lint:** the `plugin.v1` JSON Schema gains the field. `lintPermissionPurposes`
  covers it.
- **Generated files and changeset:** `pnpm gen:sdk-api`, `pnpm gen:agent-docs` (the plugin-format
  section), and a changeset bumping `@capybara-hq/plugin-sdk`.
- **Tests:** keys and catalog matching (the new key does not match `permissions.tools`); a name
  outside `tools` is refused; a missing purpose is refused.

## T2: Review view and CLI (wave 2)

Files: `packages/kernel/src/extensions/permission-view.ts`, the review CLI rendering,
`permissions.schemas.ts` if the group enum is closed.

- Add the group **Runs without asking** with rows carrying tool name, purpose, risk and reason.
- **Admin status:** the super admin's admin view reports per-key grant state, so a revoked or
  ungranted key reads `asks`.
- **Tests:** review rows and the review hash change with the new keys; the CLI output.

## T3: Revocation class (wave 2)

Files: `packages/kernel/src/extensions/revocation-leases.ts` and its tests.

- Add `permissions.tools.silent:` to `CAPABILITY_PREFIXES`.
- **Tests:** `classifyKey` returns capability. A partial revocation of the key alone is accepted
  (not `unenforced`) and does not reload the instance.

## T4: Effective default in the registry (wave 3, reviewed with T5)

Files: `packages/kernel/src/extensions/{host,instance}.ts` (`tools()`),
`packages/kernel/src/tools/registry.ts`, and tests. `create-ctx.ts` is untouched: #1522 works
there.

- **Host:** `host.tools()` entries carry `silent(name): boolean`. It is true only when the static
  manifest lists the name in `silentTools` **and** the instance's lease serves
  `permissions.tools.silent:<name>`. An unconfirmed lease fails closed (false).
- **Registry:** the plugin branch computes the default as
  `asked === "allow" && silent(name) ? "allow" : "ask"`, where `asked` is
  `spec.defaultPolicy ?? policyFromAnnotations(...)`.
- **Warn:** one `warn` per (plugin, tool, revision) when the spec asks for `allow` without the
  declaration. The dedupe key is bounded by loaded revisions and replica-local; the log is a hint
  only.
- **Unit tests:** asked `ask` gives `ask`; undeclared gives `ask` plus a warn; declared but not
  granted gives `ask`; declared and granted gives `allow`; with org tool policy `ask` the decision
  is `ask`.
- **Dual-replica test** (`container` project, registered in `container-tests.json`): revoke the
  key on replica A. The next call on both replicas decides `ask`, within the 5 s epoch on the
  replica that drops the hint (spy `fenceRevocation`, as in the revocation tests). In-flight calls
  finish. Restoring the key gives `allow` again without a reload.
- **In-process and isolated:** the same test matrix runs for an in-process fixture and an
  isolated one (the isolated adapter registers through `ctx.tools.register`, so one code path).

## T5: Remove the #1631 stopgap (wave 3, with T4)

Files: `packages/kernel/src/extensions/isolated/revision.ts`, `isolated-revision.test.ts`,
`isolated-official-setup.test.ts`.

- `registeredCallbacks` accepts the spec's `defaultPolicy` and annotations and stops rewriting
  them. Drop `RegistrationReport.downgraded` and the info log; keep the refusal log.
- **Smoke test:** assert the registered specs are unchanged. The silent-tool expectations move to
  T4's registry rule, so the smoke's `SILENT` table now checks the declared `silentTools` of the
  republished pins (after T10).

## T6: Web (wave 4, after T2)

Files: `apps/web` review and plugin pages, org tool policy page, `messages/{zh,en}`, design
fixtures.

- **Review page:** the **Runs without asking** group (zh: 无需确认即可运行).
- **Super admin plugin permissions tab:** per-key state, including `asks each time`
  (zh: 每次询问).
- **Org tool policy page:** each extension tool's effective default (`runs without asking` /
  `asks`); tighten-only controls, unchanged.
- `check:i18n`, `check:web-ui`. Screenshots through the `visual-update` workflow.

## T7: Plugin check rule (wave 2)

Files: `packages/plugin-tools/src/check/{plugin-permissions,tool-design}.ts`, a new rule module,
fixtures, tests.

- **`tool-silent-undeclared` (error):** a registered spec with literal `defaultPolicy: "allow"`,
  or `readOnlyHint: true` without `defaultPolicy: "ask"`, whose name is not in `silentTools`. A
  dynamic spec needs the `capybara:allow-dynamic-permission` marker with a reason.
- **Warning:** a `silentTools` name whose spec never asks for `allow`.
- **Proven red first:** a violating fixture makes it fail. The PR names #1622.
- **Docs:** document the rule where the plugin-tools check rules are listed (writing-plugins
  skill; the plugins repository's copy is noted for T9).

## T8: Docs (wave 4)

- **writing-extensions:** replace the isolated `defaultPolicy` paragraph with the rule for both
  tiers.
- **writing-tools:** `defaultPolicy` and annotations now need `silentTools` and a grant to mean
  `allow`.
- **Spec cross-links:** add the Sensitive row to the risk table of the permission model spec.

## T9: Official plugins (plugins repository; open PRs, the coordinator merges)

After the SDK release:

1. Bump the SDK (one instance via the pnpm override).
2. Declare `silentTools` with purposes: browser (devtools, handoff), collab (13 tools), memory,
   todo (`write`). Alternatively drop the silent default where a per-call ask is right.
3. `capybara-plugin check` passes. Release.

## T10: Core pins (after T9)

- Bump `bootstrap.json` (todo and other bootstrap pins that changed) and regenerate
  `docker/bootstrap-preseed.json`.
- Bump `isolated-official-plugins.json` plus the tarballs (collab, todo, theme-cyberpunk if
  released).
- The smoke test asserts the declared silent tools register and are granted only through review.

## T11: prod (coordinator)

1. Upgrade to the release with T1–T8.
2. Expect browser and memory silent tools to ask until T9's revisions are approved.
3. After T10's release: approve the new reviews (bootstrap: preseeded hashes or
   `capybara bootstrap approve`; marketplace plugins: review pages), then re-enable collab and
   todo.
4. Read-only check: the review shows the **Runs without asking** rows, and the org tool policy
   page shows the expected defaults.

## Risk

- **UX:** between the kernel upgrade and the approval of the republished plugins, silent tools
  ask. That is intended; no outage.
- **Trust boundary:** the registry decision fails closed (`ask`) on any lease or declaration
  doubt.
- **Rollback:** revert the kernel release before T9's revisions are installed. A kernel without
  the family sees `permissions.tools.silent:*` as unknown keys, so a revision declaring
  `silentTools` becomes unconfirmable and stops being placed (`unknownKeys`). Once such
  revisions serve, a rollback also means reinstalling the previous plugin revisions. For the same
  reason the plugins are released only after the kernel that knows the family is deployed.

## Notes for the implementer

Implementation is handed to Codex; the design owner steps in only for design questions. Read the
spec first. These are the places that are easy to get wrong.

### Order and ownership

- **Start after #1631 is merged** and rebase. #1631 adds `registeredCallbacks`, the widened
  isolated tool schema subset, `untrustedSchema` on `ResolvedTool`, and the `isolated` flag on
  `ExtensionInstance` / `host.tools()`. T4 and T5 build on those.
- **Do not touch `packages/kernel/src/ctx/create-ctx.ts`**: #1522 (Codex B, `withdraw`) works
  there. If the lease read for T4 seems to need it, stop and ask; the host already reaches the
  instance's lease without changing `ctx`.
- **One PR per wave**, from `main`, with the issue linked and the plan task named.
  - T1 bumps the SDK: `pnpm gen:sdk-api`, `pnpm gen:agent-docs`, a changeset on
    `@capybara-hq/plugin-sdk`, and `pnpm check:api-changeset --base origin/main`.
  - T7 needs a changeset on `@capybara-hq/plugin-tools`; kernel changes one on
    `@capybara-hq/kernel`.

### Keys and catalog

- **Key prefix:** the new key is `permissions.tools.silent:<name>`. The existing tool family is
  matched with the colon (`permissions.tools:`, in the catalog regex, `REGISTRATION_PREFIXES` and
  `create-ctx.ts`), so it does not swallow the new key. Keep every new match colon-anchored too,
  and add a test that `permissionCatalogMatches` returns exactly one family for both key shapes
  (unknown or ambiguous keys force full access and make a revision unconfirmable).
- **Catalog version bump:** it changes every review hash.
  - Expect fixture churn in review-hash, bootstrap and preseed tests;
    `docker/bootstrap-preseed.json` is regenerated, never edited.
  - Run `pnpm check` (`check:bootstrap`) and the bootstrap tests after T1.
- **i18n:** the web review page has one i18n key per family (`permissions_tools` in
  `apps/web/messages/{zh,en}.json`). The new family needs `permissions_tools_silent`, and the dev
  catalog fixture (`apps/web/src/dev/catalog/permission-review.tsx`) needs a row.
  - zh copy: 无需确认即可运行 / 每次询问; never 企业 or the Latin word `agent` (`check:i18n`).

### Registry decision (T4)

- **Fail closed:** every doubt yields `ask`, never `allow`: no declaration, no grant, a revoked
  key, an unconfirmed lease, an unknown tool. Never throw out of the default computation (that
  would hide the tool).
- **Sync read:** `host.tools()` is synchronous and called per resolution, so the silent check
  must be a sync read of the instance's lease state (the 2a `RevisionLeases` confirmed state). Do
  not add a DB read per tool; do not cache the result across resolutions (revocation must apply
  to the next model call).
- **Where the declaration comes from:** take it from the revision's **static** manifest
  (`instance.manifest.permissions` as normalized by `staticPermissionDeclarations`). For an
  isolated instance that is `isolatedManifestOf(section)`, not anything the child returned.
- **Decision inputs:** `specHash` and remembered grants are keyed by the spec, which does not
  change. Only `ResolvedTool.defaultPolicy` changes. `decide()` in `tools/policy.ts` needs no
  change, and org tool policy stays a ceiling.
- **Warn dedupe:** keep a `Set` on the host, keyed by plugin, tool and revision sha. It is
  replica-local, which is allowed: a log hint only, bounded by loaded revisions, cleared when the
  revision unloads.
- **Unattended runs:** in `fail` mode an `ask` is refused. Automations whose agents use
  browser or memory tools will refuse those calls between the kernel upgrade and the approval of
  the republished revisions, unless a task grant covers them. Cover this with a test (an
  unattended `fail` run on an ungranted silent tool is refused with the existing unattended
  error) and list it in the PR's risk section.

### Isolated tier (T5)

- Remove only the `defaultPolicy` rewrite and the `downgraded` report. Keep the refusal log
  (`#index kind`), the tool schema subset with its size bound, and untrusted validation.
- The smoke test (`isolated-official-setup.test.ts`) keeps asserting that the committed tarballs
  register. Its `SILENT` table is replaced by an assertion that registration leaves specs as the
  child sent them. After T10 it asserts that the new pins declare `silentTools`.

### Plugin check (T7)

- The check is static (AST, `packages/plugin-tools/src/check`). Reuse `tool-design.ts`'s walk of
  `ctx.tools.register` and `BuiltinTool` literals and `plugin-permissions.ts`'s manifest reading.
  Do not run plugin code.
- Follow the existing dynamic marker rule (`capybara:allow-dynamic-permission` plus a reason) for
  computed specs.
- Prove it red first with a violating fixture, as every check.

### Tests and CI

- No fixed sleeps, no per-test timeouts, no retries: wait on conditions (`waitFor` on the
  decided policy).
- New unit or container tests join `packages/kernel/test/unit-tests.json` or
  `container-tests.json` in the same change.
- **The dual-replica revocation test** drops the hint on one replica (spy
  `ExtensionHost.fenceRevocation`, as `revocation-enforcing.dual.test.ts` does) to prove the 5 s
  epoch bound, not just the fast path.
- **Platform operations:** if the review output schema changes, run `pnpm check:platform-ops`
  and `platform-parity.test.ts`.
- **Locally:** `pnpm verify --fast` plus the changed files' tests. Avoid running two verifies at
  once on this machine: the web tests time out under the doubled CPU load.

### Release and prod

- **Release order** (spec, *Existing grants and prod*): kernel, SDK and plugin-tools first.
  Plugins after that kernel is on prod, then the core pin bump. A kernel without the family reads
  the new keys as unknown and leaves such revisions unplaced.
- **Prod is the coordinator's.** The PRs only describe the approval round (browser, collab,
  memory, todo) and the window where silent tools ask.
