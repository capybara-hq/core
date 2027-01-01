# Release runbook (maintainers)

Releases come from `.github/workflows/release.yml`, which runs on push to `main` and on manual dispatch,
never on pull requests. One run publishes:

- **npm:** `@capybara-hq/plugin-sdk`, `@capybara-hq/kernel`, `@capybara-hq/testing`,
  `@capybara-hq/plugin-client`, `@capybara-hq/device`,
  `@capybara-hq/plugin-tools` (the `capybara-plugin` toolchain), and `@capybara-hq/plugin-model-fake`
  (the scripted model provider, which stays in core), each with npm provenance. The root `release`
  script passes `--plugins plugins/model-fake`, so no other plugin under `plugins/` is ever published
  from core: every other official plugin is published by `capybara-hq/plugins` with the same code
  (`capybara-plugin release`), and its provenance names that repository.
- **Container images:** `ghcr.io/capybara-hq/capybara-api`, `capybara-worker`, `capybara-gateway`,
  `capybara-web`, `capybara-personal-store` and `capybara-extension-runtime`, for linux/amd64 and linux/arm64. Each has SLSA provenance (mode=max) and an SBOM.
  - The tag is the version of `apps/capybara` (`@capybara-hq/capybara`, private and versioned by
    changesets), plus `latest` (see below).
  - **Image gate:** while `packages/kernel/bootstrap.json` has a `"source": "workspace"` entry, the
    image plan builds nothing (push and manual runs; a dry run still builds) and says so in a run
    notice: "bootstrap.json has workspace entries: images are released only with npm-pinned
    bootstrap plugins". An image bakes the bootstrap plugins, and a released image must carry the
    packages published by `capybara-hq/plugins`, never a pack of core's plugin sources. The other
    image gates (stable images need stable pins, promotion is manual) are under "Gates that keep the
    order" below.
- **A git tag `v<version>` and a GitHub release** (the `apps/capybara` version) on the commit the
  images were built from, once every image of the run is pushed. Prereleases are marked prerelease,
  and a version below `latest` (a backport) doesn't become the latest release.
- **Workflow artifact `npm-plugin-packages`:** the plugin tgz files published in that run (from core,
  only model-fake), with `SHA512SUMS` and `integrity.json`. It is kept for 90 days.

## Official publishing policy

The 2026-12-03 decision keeps npm releases automatic on protected `main`, with GitHub Actions OIDC
and provenance on every official package. When a second maintainer exists, require two reviewers
on official code and Version Packages PRs in both repositories.

## Bootstrap a new npm package

A brand-new package needs an interactive first publish before npm can authorize the Release
workflow as its trusted publisher. From a maintainer's authenticated npm session, publish a
minimal public `0.0.1-stage` placeholder under the `stage` dist-tag. The placeholder must use
the new package's exact name and the publishing repository in its package metadata. Keep
`latest` and `next` for real releases. Maintainers with the operations checkout can run
`~/capybara-ops/npm-bootstrap-package.sh <package-suffix> core` for a core package or pass
`plugins` for an official plugin.

Enable npm publish on the trusted publisher binding for the repository's `release.yml`.
Run Release on `main` with `dry_run: false` to publish the reviewed package. Verify the
new version's provenance and publish attestations. The [npm trusted publishing
docs](https://docs.npmjs.com/trusted-publishers/) describe the enrollment settings.

If an individual npm publish fails, Release continues through the other planned package
publishes and fails with a summary at the end. Re-running Release skips versions already
published. The marketplace integrity check still runs before any plugin publishes.

## Prerequisites (once, before the first release)

npm:

1. The npm scope `@capybara-hq` exists and you control it. `npm org ls capybara-hq` and
   `npm access list packages @capybara-hq` work for the publishing account.
2. **Enroll every package in npm trusted publishing.** In each package's npm settings, select
   GitHub Actions and bind `release.yml` to its publishing repository under `capybara-hq`. Use
   `core` for the core packages and model-fake, and `plugins` for the other official plugins.
   Complete and verify enrollment before including a package in automatic releases. On the next
   authorized release, confirm that npm records both the GitHub build provenance and the registry
   publish attestation for that exact version. Then use npm's publishing setting to disallow
   tokens, revoke the old publish token, and remove the old repository secret in both repos.
   [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
3. **Repository secret `RELEASE_PR_TOKEN` (recommended):** a fine-grained PAT or GitHub App token with
   Contents and Pull requests read/write on the repository, set in **both** `capybara-hq/core` and
   `capybara-hq/plugins` (each repository's own secret; one token may cover both).
   - A Version Packages PR opened or updated with `GITHUB_TOKEN` doesn't trigger `ci.yml`, so
     `ci-ok` never reports on it.
   - Without this secret, trigger CI by hand: close and reopen the PR, or push an empty commit.

GitHub and ghcr.io:

4. **`capybara-hq/core` is public.**
   - npm provenance rejects private source repositories, and each package's `repository.url` must
     match (`check:release-metadata` enforces it).
   - The image builds use the native arm runners `ubuntu-24.04-arm`, which are free only for public
     repositories. A private repository needs paid larger arm runners, or a switch back to QEMU.
5. **Actions settings** (repository, and the org if it sets policy):
   - Settings → Actions → General → Workflow permissions must let jobs request `packages: write`. The
     read-only default is fine, because every job declares its own permissions. An org policy that
     caps tokens at read blocks the image push.
   - Turn on "Allow GitHub Actions to create and approve pull requests", so `changesets/action` can
     open the Version Packages PR when `RELEASE_PR_TOKEN` isn't set.
6. **Org package policies:** Org → Settings → Packages → Package creation must allow **public**
   container packages. Otherwise the packages can't be made public later.
7. **No conflicting packages:** no existing package in the org may be named `capybara-api`,
   `capybara-worker`, `capybara-gateway`, `capybara-web` or `capybara-extension-runtime` while linked to another repository.
   `GITHUB_TOKEN` pushes would fail with 403.
8. **After the first real run** creates the container packages (they start private):
   - set each one's visibility to **Public**;
   - check under "Manage Actions access" that `capybara-hq/core` has **Write**. The OCI source label
     normally links it, and "Inherit access from source repository" works too.

   Until the packages are public and linked, automatic runs fail loudly (`denied`) instead of skipping.
9. No pending changeset before the first release: they were removed, and the published core packages,
   `apps/capybara` and `apps/web` were set to `0.1.0-rc.0` by hand, so the first changelog entry is
   the initial release. Changesets are in pre mode with the tag `rc` (`.changeset/pre.json`, see
   below). `ls .changeset` shows only `config.json` and `pre.json`.
10. **Nothing older can publish (before R1, once):** delete every earlier run of the Release workflow
    (Actions → Release → each run → "Delete workflow run"; or `gh run list --workflow release.yml`
    and `gh run delete <id>`). "Re-run" on an old run uses that run's own commit and code, which
    published every plugin from core and had no image gate. Also delete the stale
    `changeset-release/main` branch and close its "Version Packages" PR (it bumped the old changesets
    to 0.1.1); `version-pr` recreates the branch from the current changesets when it next has some.

## The first release: 0.1.0-rc.0, acceptance, then 0.1.0

The first release is a release candidate. Every package is published at `0.1.0-rc.0` (npm dist-tag
`next`, images without `latest`, a GitHub prerelease), the maintainer accepts the system in its final
shape (plugins from `capybara-hq/plugins`, `bootstrap.json` holding npm pins only), fixes found in
acceptance ship as further rcs (`0.1.0-rc.1`, ...), and then everything is promoted to `0.1.0`
(`latest`). Every round goes out in the same order (plan
`docs/superpowers/plans/2026-10-26-ecosystem-phase-a3b-split-release.md`):

- **R1, core libraries** (this repository): `plugin-sdk`, `kernel`, `testing`, `plugin-tools` and
  `plugin-model-fake`.
- **R2, plugins** (`capybara-hq/plugins`): every public plugin, each pack's sha512 equal to its
  `marketplace.json` entry.
- **R3, core images:** a core PR pins `bootstrap.json` to the R2 packages (`"source": "npm"`, at the
  plugins repository commit that lists them) **and bumps `apps/capybara` / `apps/web`** (a changeset
  on `@capybara-hq/capybara`; not needed in the first round, whose `0.1.0-rc.0` images were never
  built), so the images of the round bake the round's plugins. Then the tag `v<version>` and its
  GitHub release.

### Protocol 10 rollout

Skip the SDK carrier images (CLI rc.219). They still pin the protocol 9 provider.
The matching marketplace revision supplies `device-local` 0.1.0-rc.32 and optional
`local-agents` 0.1.0-rc.11. Bootstrap preinstalls only the former. Upgrade installed
daemons together with the kernel and device program for the
[mode digest contract](https://github.com/capybara-hq/core/pull/2065). Require super
admin re-review and owner consent for the new daemon files on each device.

Use rc.220 as the provider pin baseline. Verify the official target includes the pin
and subsequent merged fixes. Rehearse its exact platform digest in isolation and obtain
independent review before scheduling the [cutover](#device-provider-and-protocol-cutover).
Release `capybara-device` last.

### One commit pins what core takes from `capybara-hq/plugins`

Before shipping catalog 21, verify published Docker and thin E2B archives (rc.46 or a
reviewed successor) with their integrity and provenance. Check E2B separately as a marketplace
install. Pin the matching sandbox and egress images, Compose contexts, proxy ACL and agent
bytes together. Verify the same agent in the E2B template and require live network readback.
Enable Docker service methods only for the reviewed plugin version and agent digest in
`docker-service-release.ts`. Older plugins and unknown agent digests keep them disabled.
Regenerate the SDK API and Compose approval preseed for the final pins. Roll out only after
paired runsc and E2B checks pass. Only the reserved Docker and E2B cloud grant reasons retire when every live
replica reports catalog 19 or later. Unqualified legacy provider grants need fresh review.

When pinning a sandbox release, review `AGENT_DIGEST` in
`packages/kernel/src/sandbox/provider-transports/agent-digest.ts` and update the Linux amd64
image digest in [the kernel recipe](../../packages/kernel/src/sandbox/e2b-template/recipe.json)
together. The manual builder reads this recipe from the same checkout. If the hardening
step changes, regenerate its packaged bytes from the repository root.

```sh
(
  cd packages/kernel/src/sandbox/e2b-template || exit 1
  node -p 'JSON.stringify(require("node:fs").readFileSync("step.py", "utf8"))' > step.generated.json
)
```

Review the resulting recipe digest and update its pin in
`packages/kernel/test/sandbox/e2b-template-recipe.test.ts`. Run the offline checks.

```sh
python3 -m unittest discover -s packages/kernel/src/sandbox/e2b-template
python3 -m unittest discover -s docs/deploy/e2b-template
pnpm exec vitest run packages/kernel/test/sandbox/e2b-template-recipe.test.ts
```

In the approved test team, build a fresh template through the kernel and use its alias for
[the live E2B suite](README.md#e2b-template). Verify the sandbox reports the pinned agent digest.
Keep older templates available to their existing devices.

`marketplace.commit` in `packages/kernel/bootstrap.json` pins the npm versions and SHA-512 values
in the marketplace, both Compose sandbox build contexts, the device-docker socket-proxy test
config, and the digests of the runtime files staged into the sandbox image.

Use the plugins repository commit whose marketplace entries have been published. Update the commit
and remote build contexts in both Compose files, then run `pnpm check:bootstrap --write` and
`pnpm check:bootstrap --network`. The network check verifies each pinned tarball's SHA-512 and
publisher proof and prints its evidence digest. Attach that output to the pin PR. On startup,
the kernel accepts matching bytes from a mirror or its cache and validates the reviewed SHA-512.
A required pin with mismatched bytes fails startup. Collab follows its official marketplace
revision.

A socket-proxy config change lands in `plugins/device-docker/test/sandbox-proxy/haproxy.cfg` in
the plugins repository first. Core then updates `docker/sandbox-proxy/haproxy.cfg` (which
`docker/compose.yaml` mounts from `sandbox-proxy/` beside it) and the marketplace and Compose pins
together.

### Gates that keep the order (all in code)

- **First release:** on push, `pnpm release --auto` refuses while none of our packages is on npm, and
  the image planner builds nothing until then. The first rc is a manual run.
- **Workspace pins:** while `bootstrap.json` has a `"source": "workspace"` entry, images are never
  built (push or manual). In the first round the images therefore wait for R3.
- **Stable images need stable pins:** a stable `apps/capybara` version (e.g. `0.1.0`) with any
  prerelease npm pin plans no image, push or manual. An rc image with stable pins is fine.
- **Promotion is manual:** a push never publishes a stable version whose highest npm version is a
  prerelease of it (`0.1.0` after `0.1.0-rc.N`; the whole run publishes nothing), and never builds a
  stable image whose highest image tag is a prerelease of it. A manual run (`dry_run: false`) does
  both, like the first release.

An image built in a later rc round at R1 (a kernel changeset also bumps `apps/capybara`, a dependent)
bakes the previous round's pins; that is a valid intermediate rc, and R3's bump builds the round's
images.

### Changesets in pre mode

While the release is a candidate, changesets are in **pre mode** with the tag `rc`
(`.changeset/pre.json`, committed; `tools/release/test/workflow.test.ts` fails if the kernel is a
prerelease and pre mode is off). A changeset then versions `0.1.0-rc.N` to `0.1.0-rc.N+1`, never to
`0.1.0` (outside pre mode semver would bump a prerelease straight to its release). Further rcs
therefore go through changesets and the Version Packages PR as usual, and pushes publish them (npm
has the first one). `pnpm version-packages` also syncs `SDK_VERSION` and the SDK API report
(`pnpm sync:sdk-version`), the plugin manifests, the compose image tag and the workspace pins.

### Steps

1. Actions → **Release** → Run workflow on `main` with **`dry_run: true`**.
   - It builds and packs the five packages and runs `npm publish --dry-run`: the plan lists them at
     `0.1.0-rc.0` with `tag next`.
   - It builds the release image matrix for both architectures and pushes nothing.
   - Fix anything that fails. A dry run may also run from another ref.
2. Run it again on `main` with **`dry_run: false`** (R1). A real manual publish is refused from any ref
   other than `main`.
3. Check: `npm view @capybara-hq/kernel dist-tags` shows `next: 0.1.0-rc.0` (the npm registry also
   points `latest` at the first version a package ever publishes, whatever its tag, so `latest` may
   name the rc until 0.1.0 takes it over); each package has provenance (`npm view --json
   @capybara-hq/kernel@0.1.0-rc.0 dist.attestations`); the image jobs planned nothing (gate notice in
   the run summary); no tag `v0.1.0-rc.0` yet.
4. R2 in `capybara-hq/plugins` (its own runbook), then R3 here: merge the pins PR (it moved the
   plugins out of core and pinned `bootstrap.json` to npm). In the first round its push cannot build
   the images: no image package exists on ghcr.io yet, so every tag lookup answers `denied` and the
   push run's `images-plan` fails on purpose (after the first npm release a push never reads
   `denied` as "missing"; see "First release with no image at all" below). The push publishes
   nothing to npm either (no version changed). Run the Release workflow manually on `main`
   (`dry_run: false`): it builds and pushes the `0.1.0-rc.0` images, without `latest` (a
   prerelease), and the GitHub prerelease. In later rounds the packages exist and the push of the
   pins PR builds the images itself (if that run is cancelled or fails, a manual run builds the
   missing tags). Then do
   prerequisite 8 (make the container packages public) and check `docker buildx imagetools
   inspect ghcr.io/capybara-hq/capybara-api:0.1.0-rc.0`, the tag `v0.1.0-rc.0` and its GitHub
   prerelease, and `docker compose pull` with `docker/compose.yaml` at that tag (its default image
   tag is the rc).
5. **Acceptance** on the published rc. Fixes are ordinary PRs with changesets; their Version Packages
   PR produces the next rc, released in the same R1 → R2 → R3 order.
6. **Promote to 0.1.0** (core first, then the plugins repository, then core's pins):
   - A reviewed core PR runs `pnpm changeset pre exit` and then `pnpm version-packages`, and commits
     the result. Leaving pre mode promotes **every** package that is at a prerelease to its release
     version, with or without a changeset during pre mode (`0.1.0-rc.N` → `0.1.0`; `apps/capybara`
     and `apps/web` too); the changesets kept under `.changeset/pre/` become the changelog, and
     `pre.json` is deleted. Running the version step in the PR itself, rather than waiting for a
     Version Packages PR, keeps the promotion reviewable in one diff.
   - Its push publishes nothing (promotion is refused on push) and builds no image (stable image,
     rc pins). Run the Release workflow manually: R1 publishes the libraries at `0.1.0` under
     `latest`.
   - R2: the plugins repository does the same (`pre exit`, version, manual release, new
     `marketplace.json` entries).
   - R3: a core PR pins `bootstrap.json` and `marketplace.commit` to the `0.1.0` plugins. Its push
     still builds no image (promotion of an rc image is manual): run the Release workflow manually.
     The images take `latest` (rc tags don't count), and `v0.1.0` becomes the latest GitHub release.

Locally, after `pnpm build`, `pnpm release --dry-run` shows the npm plan, and
`pnpm release:images --mode manual` shows the image plan (the gate notice while `bootstrap.json` has
workspace entries); `--mode dry-run` builds everything regardless.

## Later releases: changesets

1. Every PR that changes a published package adds a changeset (`pnpm changeset`).
2. On push to `main`, the `version-pr` job opens or updates the **"chore: version packages"** PR from
   the pending changesets, then turns it back into a **draft**. It never publishes. `ci.yml` and
   `isolation-load.yml` skip drafts, so the PR costs no runners while nobody is releasing.
3. To release, wait until the CI run of the latest `main` commit is green (the PR then takes a
   [short CI plan](../../tools/ci/README.md#version-packages-prs); earlier, it runs everything), and
   mark the PR ready: `gh pr ready <number>` (or "Ready for review" on its page; `gh pr
   list --head changeset-release/main` finds the number). That starts its CI run. Wait for `ci-ok`,
   review and merge it, ideally while nothing else is merging: a merge to `main` before yours
   updates the PR and turns it back into a draft, and you mark it ready again. The push of the
   merge runs `publish` (`pnpm release --auto --provenance`), which publishes every version in the committed `main` tree that isn't on npm yet.
   Then the image jobs build and push every image whose version tag isn't on ghcr.io yet.

The two jobs are deliberately separate. `changeset version` rewrites versions in the `version-pr`
checkout. The `publish` job checks out exactly `github.sha` on a fresh runner and refuses to run with
uncommitted `package.json` changes, so only reviewed versions ship.

### Order across repositories, and downtime

- **Core first.** Release core (kernel, plugin-sdk, plugin-tools, plugin-model-fake) and upgrade the
  deployed kernels before `capybara-hq/plugins` publishes plugins whose `plugin.json` `description` is
  an object (`{ en, zh? }`): older kernels reject it. The same goes for the official marketplace
  dropping older versions of a plugin: kernels that still need them must be upgraded first.
- **No rolling upgrade across the super-admin rename.** Migration 0080 renames a column of
  `accounts` (the old admin flag becomes `is_super_admin`), so a replica of the old version cannot
  run against the migrated schema. Replace all replicas at once (stop, migrate,
  start) for this version; expect a short downtime.
- **No rolling upgrade across the device grant contract.** Migration 0295 drops the grant,
  directory and work timing columns, which rc.227 and earlier releases still read (live grants,
  directories, tree authority and the grant repair sweep), so a replica of the old version fails
  against the migrated schema. Stop the api, worker and gateway replicas, run `capybara migrate`
  (Compose: `init`), then start the new image; expect a short downtime. If migrate refuses with
  "Withdraw live timed device grants" or "... directories", nothing has changed: start the
  previous image again, let its grant repair sweep (every 30 s on the worker) withdraw the live
  timed rows, then stop every replica and retry.

### Extension isolation promotion

Promote the image release that contains both the supervised extension host and the reviewed
marketplace pins. Record the core tag and commit, the four serving image digests, the marketplace
commit, the extension-runtime image ID, and the canary results. The Marketplace commit pins the
published plugin revisions and the Compose sandbox contexts. It does not upgrade existing catalog
items. Import or upgrade those through the official marketplace with publisher proof required.
Rehearse existing imports and approvals against the new host before fencing serving replicas.

#### Use the released runtime and Engine proxy

The promotion release includes `capybara-extension-runtime` for amd64 and arm64, at the same
version as the serving images. The regular Release workflow publishes missing image tags. If GHCR denies the first lookup
for the new package, dispatch Release on the merged release version with
`gh workflow run release.yml --repo capybara-hq/core --ref main -f dry_run=false`. Verify the
release and attestations. Ensure the package is public and grants Actions write access to
`capybara-hq/core`.

Ship `compose.extension-isolation.yaml` and the release's `extension-engine-proxy/haproxy.cfg`
with the serving Compose files. Keep the proxy configuration in the `extension-engine-proxy/`
subdirectory next to the Compose files. Use the `extension-isolation` profile on a host with a
dedicated rootful Linux Engine, cgroup v2, built-in seccomp, and user namespace remapping
(`userns-remap`; rootless sockets owned by a non-root UID are unsupported because the guard and
peer probe require UID 0). Pull the reviewed runtime digest on the dedicated Engine through its
operator endpoint and set the guard and serving roles to the image ID reported there. The
guard mounts the dedicated Engine socket. Serve the kernel through the shipped private
HTTP proxy, and keep image management on the operator endpoint. Pin the guard by the
reviewed runtime index digest. Mount only the guard's staging subtree into the kernel,
and keep each replica's package cache private to the kernel. The guard owns the Docker
bind sources and launches each sandbox before returning its ID.

#### Promotion and rollback gates

Run the [host preflight](README.md#host-preflight) before scheduling the isolation window. On a
RHEL 8 or Anolis OS 8 host, [`docker/isolation-host/setup.sh`](../../docker/isolation-host/README.md)
prepares the host and runs it (`precheck` before any change, `preflight` after).

- On releases with the first admission model, pins shipped in the kernel's bootstrap manifest
  (`packages/kernel/bootstrap.json`) run trusted when their reviewed bytes match. Other official
  packages run trusted when their installed official marketplace revision carries matching
  kernel-verified publisher evidence and integrity. Missing or mismatched evidence for an official
  marketplace revision refuses activation. `bootstrap.extraManifest` entries, local archives
  (including config-declared extensions), direct npm installs, and third-party marketplace entries
  use isolated admission, even if their package names are official; on hosts without the Linux
  supervisor and cgroup v2 they do not load. The isolated tier admits only extensions that provide,
  require or optionally use at most `trigger-source@1`, with no client code or
  `permissions.client`, no `permissions.secrets`, `http`, `dialIn`, `deviceAccess` or
  `policyHooks`, view-only UI (`kind: "view"`), and a deployment config schema within the
  declarative subset; in practice almost all official plugins need the trusted path. Until the
  purpose-backed permission-model rework ([#1367](https://github.com/capybara-hq/core/issues/1367) /
  [#1373](https://github.com/capybara-hq/core/pull/1373)) replaces this source-based split,
  operators hitting this on an official plugin should remove any `bootstrap.extraManifest` pin
  first and install the same revision from the official marketplace; there is no interim
  workaround for non-official code without the supervisor (see
  [Extension admission](upgrade.md#extension-admission)).
- Rehearse with separate extension logins and kernel RLS enforced. Verify that both orgs see
  their own data and cannot access the sibling's rows. Exercise durable queue work, activation,
  revocation and pool shutdown across replicas. Restore a backup in a disposable deployment
  and repeat the checks. Keep policy activation sequenced per the
  [tenancy plan](../superpowers/plans/2026-12-01-db-roles-tenancy.md#5-enforce-in-ci-then-production).
  Keep Device Local trusted and its plugin policies dark until a release ships the
  [authenticated first-hello org binding fix](https://github.com/capybara-hq/plugins/pull/394).
- Measure the [RLS budgets](../superpowers/specs/2026-11-23-postgres-rls-design.md#8-cost-and-how-to-measure-it)
  and the [isolated unary latency budget](../superpowers/specs/2026-12-03-extension-isolation-design.md)
  with the released kernel, runtime and proxy under one and 32 concurrent calls. Record p50,
  p95 and p99 and cold startup against the same effective-config work. The December 4 ruling
  sets added p95 targets of 5 ms for warm cached grants and 20 ms for cold grants at
  32 calls. Report either miss as an advisory benchmark alert.
- Stop ingress and fence old serving replicas before running init on the released image. Store
  `CAPYBARA_DB__MIGRATION_URL` and `CAPYBARA_DB__PROVISIONER_URL` in the protected, root-owned Compose `.env` with mode `0600`. Keep them out of `compose.override.yaml` and the
  shared `x-kernel-env` block. The base file passes them only to init (the provisioner URL also
  belongs to the worker); init ends by reconciling every active extension login. Extension
  logins have no password files or shared login: their passwords are sealed in
  `extension_db_logins`. Keep real Collab
  reminder, escalation and expiry jobs. Ensure any deployment moving to the Collab contract
  has already verified its legacy drain and fenced old writers. Start the new replicas, then
  check readiness, trusted providers and an isolated tool in two orgs.
- In a disposable two-replica rehearsal, use the `reclassified-policy` fixture from the
  [isolated policy test](../../packages/kernel/test/extensions/isolated-policy.dual.test.ts).
  Record the trusted `1.0.0` baseline, the refused `2.0.0` revision and the `echo` call with
  input `{"deny":true}`. Keep the policy required while its revision is refused or unavailable.
  Both replicas must deny with `notLoaded: true` before the tool handler runs.
- If the supervisor fails, fence the replicas and restore the reviewed configuration with
  isolation unset on the same supported release. Leave split credentials and kernel RLS enforced.
  Isolated revisions become unavailable and required policies still fail closed. A binary rollback
  needs a rehearsed schema-compatible image and proof that the older host cannot run isolated
  revisions in-process. Keep ingress fenced until required policy and trusted-path canaries pass.

#### Permission-model rollout

The [2026-12-04 permission model](../superpowers/specs/2026-12-04-extension-permission-model-design.md)
shipped in shadow mode first (grants recorded, decisions computed, the legacy approval snapshot
deciding admission) and is enforced from plan row 1.5a (deployment details:
[README.md](README.md#extension-permissions)). The shadow releases' steps, kept for reference:

- From the new image against shared PostgreSQL, run one-shot `capybara bootstrap review` and
  `capybara bootstrap approve --review-hash <hash>` in the init stage with migrate, before serving
  rollout. Review declared purposes, org scope, provenance and isolated fit. Inventory lists legacy
  revisions pending **Republish with purposes**. When the batch is not approved, startup logs the
  exact batch hash and approve command and keeps serving.
- Publish the preseedable bootstrap hashes (with and without isolation configured; see
  [The bootstrap review preseed](#the-bootstrap-review-preseed)) in the release notes. Use
  `capybara bootstrap review --print-review` for the deployment's exact `bootstrap.approvedReviews`
  entry. An operator who deliberately configures that hash records consent as **operator
  (config)** in audit. Shipped pins provide content and review inputs.
- Publish provenance as evidence. Same verified publisher can continue a live full-access
  decision only for the same realm with a subset of forcing keys and otherwise eligible
  permissions and bilingual purposes. `pin-only` verifies bytes and requires fresh approval
  on upgrades without publisher continuity.
- Say in the release notes that revocation is recorded and audited but not enforced
  (`enforced: false`), and that `capybara extensions approve`
  without `--review-hash` records no grant.

When the enforcing release ships (plan row 1.5a), add:

- Every pinned plugin declares each capability it uses (`ctx.kv`, `ctx.lock`, `ctx.bus`,
  `ctx.queue`, `ctx.outbox`): from this release an undeclared one is refused. The plugins release
  with those declarations (checked by `capybara-plugin check`) and its pin bump land first.

- Placement follows the execution decision (plan row 1.5a, part 2b). Before deploying, read each
  replica's placement on the old image (the query in
  `docs/superpowers/plans/2026-12-07-1.5a-2b-tier-impact.md`): a revision `pending_review` stops
  serving until it is reviewed again, one `unavailable` stops serving on that replica while its
  supervisor fails, and revisions with nothing forcing full access move into isolated lanes. Say
  in the release notes that losing isolation later strands isolated revisions as pending review
  until a new review on that host.
- Verify the supervisor before moving traffic to isolated revisions. A deliberately
  non-isolated host needs a grant covering `host.no-isolation` for each in-process revision.
  A configured but failing supervisor fails closed. Drain to isolation and retire the host
  exception once the supervisor can serve the revision.
- **Stop-the-world upgrade, this release only.** Migration 0246 drops the legacy approval table.
  Migration 0247 renames the replica placement column and updates its recorded entries. Stop
  every replica, run `capybara migrate` (Compose: `init`), then start the new image. Every other release keeps multi-replica, no-restart upgrades.
  Rollback means restoring the pre-upgrade database backup; there is no grant-aware rollback image.
- A name reserved solely by a legacy permission snapshot is available after migration 0246.
  Package ownership, revision grant history and retained extension data still reserve names.
- Check required providers and fail-closed policy on every serving role. Keep performance
  benchmarks advisory.
- **Prod runbook (maintainer, in a scheduled downtime window):**
  1. Take a database backup. Stop the api, worker and gateway replicas.
  2. Deploy the new image and run `init` (`capybara migrate`, `capybara bootstrap`).
  3. `capybara bootstrap review`, then `capybara bootstrap approve --review-hash <hash>` with the
     hash it prints. The published preseed hash does not apply to prod: it binds prod's earlier
     grants, so the start gate refuses the required pins until this runs.
  4. Start the serving roles. In the admin console, approve again each plugin that is not a
     bootstrap plugin and is pending (the alias-declaring upgrades add a key; full access needs
     its acknowledgement on the permission page).
  5. Confirm the permission inventory shows nothing pending and the admin health overview shows
     no undeclared private endpoint alias.
- Refer operators on the first admission model to the separate
  [rc.166 changelog workstream](https://github.com/capybara-hq/core/issues/1372).

### The compose image tag

`docker/compose.yaml` pulls `${CAPYBARA_VERSION:-<version>}`, and `docker/.env.example` shows the
same version, as does `ISOLATION_RUNTIME_IMAGE` of `@capybara-hq/testing/isolation` (the runtime
image a plugins-repo CI job runs its plugins in). The workflow runs `pnpm version-packages`
(`changeset version`, then `pnpm sync:image-tag`) for the Version Packages PR, so the PR rewrites
all three to the new `apps/capybara` version. `check:release-metadata` fails when they differ, for example after running `changeset
version` by hand: run `pnpm sync:image-tag`.

### The bootstrap review preseed

`docker/compose.yaml` preseeds `bootstrap.approvedReviews` with the bootstrap batch hashes a fresh
deployment of this release's pins has: one without the isolation host settings (`not_configured`), one
with it (`available`). `docker/bootstrap-preseed.json` records them with the sha256 of
`packages/kernel/bootstrap.json` and the kernel's review contracts and permission catalog version.
Compose init runs `capybara bootstrap approve`, which applies the preseed when the deployment's own
review has one of these hashes (audited as operator (config)), so the quickstart needs no approval
step.

`pnpm version-packages` ends with `pnpm release:bootstrap-preseed --write`, which downloads the pins
(or reads `--dir`), recomputes both hashes and rewrites the two files, so the Version Packages PR
carries the hashes of the release's own pins. **Review them like the pin diff**: run
`capybara bootstrap review` against a scratch database to see what each hash approves.
`pnpm check` (rule `bootstrap-preseed`) fails when the pins, the review contracts or the catalog
version changed since the preseed was computed: run `pnpm release:bootstrap-preseed --write`. The
compose smoke test proves the hash matches a fresh `up` and that a stale preseed grants nothing.
Publish both hashes in the release notes for operators who preseed them themselves.

### Device provider and protocol cutover

Rehearse the drain on an isolated stack and obtain independent review before scheduling
the maintenance window. Announce protocol 9 downtime before the outage. Stop new work,
drain old jobs and commands, withdraw dated decisions and verify stops. Fence old replicas
and back up the deployment. Preserve audit history and outstanding stop obligations.
Ask owners to reconfirm projects and Auto mode scopes before use.
The contract migration `0295` drops the old timing columns: stop every replica before
migrate and recover a refused guard as described under
[Order across repositories, and downtime](#order-across-repositories-and-downtime).

Replacing the binary does not stop protocol 9 processes. Protocol 10 refuses a protocol 9
credential and asks for a new login. It neither resumes old launches nor takes over their
deadline timers. Drain and stop the old program before replacement. Preserve the journal
for orphan recovery. Treat any missing exit proof as an outstanding stop, even after a
successful reinstall. Owner retirement records uncertainty and cannot certify a stop.

For the [pre-release single-host exception](device-grants-cutover.md#pre-release-single-host-exception)
only, keep /9 online through exact command, tree and independent host settlement,
private-host withdrawal and all acknowledgements and ceiling reductions. Stop the
original clients and prevent restart before revoking only registrations with remaining
directories. Verify the revocations and zero residual authority and debt before
isolating the stores. Preserve clean registrations. Keep the historical procedures
separate. C, D and E comparisons replace continuous observation only for this exception.

1. Skip the SDK release images. Follow the [device cutover runbook](device-grants-cutover.md)
   for the official target. Verify the paired restore against C, run standalone migration
   and pass D and a fresh E before bootstrap. This bootstrap update pins `device-local`
   only. It does not change Browser or preinstall `local-agents`. If `local-agents` is installed, upgrade
   it together with the kernel, `device-local` and the device program for the same
   [mode admission contract](https://github.com/capybara-hq/core/pull/2065).
   Verify the loaded `device-local` reports only major 10
   in `GET /api/v1/meta` under `protocols.device`.
2. Where `local-agents` is installed, have the super admin review its pending revision
   ([#1940](https://github.com/capybara-hq/core/issues/1940)). Verify the matching
   mode digest. In the isolated trial use approved test artifacts to check actual
   /9 handshake refusal independently of old credential rejection.
3. After the approved core switch, release `@capybara-hq/device` **last** under separate
   approval. Keep general admission closed. Reinstall the matching device program
   using the [connected device instructions](README.md#connected-devices).
4. Use the same OS account, state directory, org and logical device at login. Verify
   journal continuity and no inherited authority. Reconcile stops, revocations and
   reductions before first dispatch. Each new daemon digest needs fresh owner consent
   on **each device** in the owner's signed-in session, within the local host services
   limit. Include both review and consent in release notes. Require explicit Auto mode
   selection. Verify one controlled command runs once, then check project confirmation,
   first host access and selective revocation.
   Auto mode has no renewal or expiry. Disconnect a device and confirm running work
   continues while new and queued launches stay blocked. Revoke while offline. Check
   that the UI shows a pending stop until proof arrives. On reconnect, apply revocations,
   stops and reductions before new work. Confirm the dependent tree stops and the daemon
   remains running. Verify the browser retires an idle private session after
   30 minutes even when the host is remembered. Record the versions and results.

### The device package's bundled dependencies

`@capybara-hq/device` declares no dependencies. Its `prepack` (`packages/device/tools/runtime-manifest.ts`)
copies its whole runtime closure into `dist/node_modules`: the SDK, the patched
`@anthropic-ai/sandbox-runtime` (with its Apache-2.0 modification notice) and `ws`, plus everything
they depend on. It then writes the runtime manifest the device verifies at startup.
The published tarball therefore installs exactly those bytes, and they are frozen per release.

`npm audit` on a user's machine does not see them. Advisories reach maintainers through the
workspace lockfile instead, because the same packages are the device's devDependencies. A Dependabot
alert on one of them means a device re-release: update it in the workspace and add a changeset on
`@capybara-hq/device`. The bundler refuses optional dependencies and packages declaring `os`, `cpu`
or `libc`, because the release runner would otherwise choose them for every platform.

### Git tags and GitHub releases

After both architectures build, each `images-publish` job records the index digest returned by
Buildx in its own `published-index-*` artifact. The `personal-manifest` job requires the five
personal image records from that run and commit. It checks each version tag against its recorded
index and resolves the Linux platform manifests by digest. It checks the storage package identity,
then signs `personal.json` with GitHub OIDC and verifies `personal.sigstore.json` using the same
trust root and workflow identity as the launcher. The `release-tag` job creates the GitHub release
at `github.sha`, verifies `v<version>`, uploads only missing assets and compares both downloads.

**Recover a missing signature or asset.** Open the original Release run on main. Use **Re-run
failed jobs** first. If the version tags already exist and you need to regenerate the signed
manifest or repair an attachment, use **Re-run all jobs** on that same run within the artifact
retention period (30 days, subject to repository limits). A matching existing bundle is verified
and reused. A different tag target, file or signature blocks the release. Never overwrite an
existing attachment or move the tag.

A fresh dispatch or later push cannot recover personal release evidence from another run.
If an index artifact expired, or publication stopped between writing a version tag and saving
its digest, prepare a new reviewed image version with a changeset on `@capybara-hq/capybara`.
This applies even if only one of the five personal images lacks evidence. Keep the earlier
version unavailable for personal trials. Dry runs never sign or publish.

### Image versions and the fixed group

- `.changeset/config.json` puts `@capybara-hq/capybara` and `@capybara-hq/web` in a **fixed group**,
  so they always carry the same version. `check:release-metadata` (part of `pnpm check`) fails when
  they differ or the group is missing.
- A change to `apps/web` therefore bumps the image tag.
- **A change that only touches the images** (Dockerfiles, `.dockerignore`, runtime files baked into an
  image) **needs a changeset on `@capybara-hq/capybara`.** Without one, the version doesn't change and
  the images are never rebuilt.

### `latest`

An image gets `latest` when its version has no prerelease part and is at least as high as every
stable semver tag already in ghcr.io:

- Prerelease tags (e.g. `0.2.0-rc.1`) never get `latest` and don't count in the comparison.
- Re-running an old release builds that version without `latest`, so `latest` never moves back.
- In a manual run, an image whose tag lookup was `denied` doesn't get `latest`. The first image
  release is the exception: every lookup is `denied` and ghcr.io shows no tag at all, because none of
  the image packages exists yet, and npm shows no version other than this run's own (the `publish` job
  of the same run has already put it there when the images are planned). A denied lookup also hides
  existing tags, so a re-run of an older release while access is denied never gets `latest`.
- `latest` is pushed before the version tag. The version tag is the "done" marker the planner looks
  for.

### npm dist-tags

npm tags each version by `distTagFor` (`packages/plugin-tools/src/release/publish-plan.ts`):

- A prerelease (e.g. `0.2.0-rc.0`) is published with `--tag next` once a stable version of the
  package exists. Before any stable version (the 0.1.0 candidates), a prerelease is published with
  `--tag latest`, so an install without a version gets the newest candidate.
- A stable version below the highest stable version already on npm (a backport such as 0.1.5 after
  0.2.0) is published with `--tag release-<major>.<minor>` (`release-0.1`).
- Anything else gets `latest`.

So once a stable version exists, `capybara extensions install npm:@capybara-hq/plugin-slack` without a
version never installs an rc or a backport, and npm >= 11 (which refuses an untagged publish below `latest`) accepts backports.

## Failures and re-runs

- **Self-healing (every push):** a push doesn't check whether it bumped a version. It publishes
  whatever committed versions are missing from npm, and builds whatever image tags are missing from
  ghcr.io. GitHub keeps only one pending run per concurrency group, so a queued run can be cancelled
  by a newer one; the newer run still publishes what the cancelled one would have. The exception is
  a version with **some** image tags already pushed: its images must all come from one commit, so a
  run on another commit fails in `images-plan`. Re-run the original run, or release a new version.
  For personal release
  signatures and attachments, follow [the same-run recovery procedure](#git-tags-and-github-releases).
- **Re-running a failed run** (Actions → the run → "Re-run failed jobs") is safe.
  - npm versions already published are skipped.
  - The image jobs rebuild only the `apps/capybara` version of that run's own commit, so an old run
    never builds a newer, unreleased tree.
  - `images-publish` tags an image only when both architectures built, so each image tag covers
    both architectures.
- **A manual run (`dry_run: false`)** publishes whatever is missing for `main`'s HEAD. Repair personal
  attachments from the original workflow run as described above.
- **First release with no image at all:** if the first manual run published npm but every image build
  failed, the packages don't exist yet. ghcr.io then answers `denied`, and push runs fail until a
  manual run publishes the images. Once every package has at least one image, push runs catch up by
  themselves, unless the version is partly published (above).
- Repeated image failures are expensive: while no image of the version is tagged, each push to `main`
  retries every image build, about 8 jobs, until the cause is fixed.

## Cache budget

Image layers are cached in the GitHub Actions cache, per Dockerfile and architecture
(`kernel-amd64`, `kernel-arm64`, `web-amd64`, `web-arm64`, mode=max). The release image builds write
them. The `docker` job in `ci.yml` reads the amd64 scopes and writes them only on pushes to `main`,
never on PRs. Together with the pnpm caches, this can approach the 10 GB per-repository limit. When
it's reached, GitHub evicts the least recently used entries: builds get slower (cold), but stay
correct.

## Appendix: the release workflow in brief

- **npm release** (`.github/workflows/release.yml`, `pnpm release`): never on PRs; runs on push to `main` and on `workflow_dispatch`, in two jobs that share nothing: `version-pr` (push only, changesets/action, no npm token or id-token) opens / updates the "Version Packages" PR and turns it back into a draft (a person marks it ready to release, which starts its CI), using the optional `RELEASE_PR_TOKEN` so the PR's CI runs; its version command `pnpm version-packages` runs `changeset version`, then `sync:plugin-versions` (`capybara-plugin sync-versions`: copies each plugin's `package.json` version into its `plugin.json` and extension manifest, which the packer requires equal), `sync:sdk-version` (`SDK_VERSION` from the SDK's `package.json`, then `gen:sdk-api`), `sync:image-tag` and `check:bootstrap --write` (the bootstrap pins in `packages/kernel/bootstrap.json` are a release artifact; `tools/release/test/workflow.test.ts` pins this order); `publish` (fresh checkout of `github.sha`, `contents: read` + `id-token`) publishes, on every push (`pnpm release --auto`), the versions of the committed main tree that are not on npm yet (they only change when the reviewed Version Packages PR merges; no per-push bump check, so a cancelled queued run is caught up by the next), refusing while nothing is on npm yet, and refusing (publishing nothing) when a package would be promoted from a release candidate (a stable version whose highest npm version is a prerelease of it): the first release and each promotion are manual. While the release is a candidate, changesets run in pre mode with the tag `rc` (`.changeset/pre.json`), so a changeset versions `0.1.0-rc.N` to `-rc.N+1`; promotion is a reviewed PR running `changeset pre exit` and `pnpm version-packages` (see `docs/deploy/release.md`). `tools/release/test/workflow.test.ts` pins this layout. The first release (the release candidate `0.1.0-rc.0`; acceptance, then further rcs and the final 0.1.0 follow as ordinary releases) is published only by a manual `workflow_dispatch`. Publishes the SDK, kernel, testing and plugin-tools, in that order (`pnpm pack` then `npm publish`; `pnpm build` runs first), then `model-fake` as its plugin tgz (the root `release` script passes `--plugins plugins/model-fake`: every other official plugin is published by `capybara-hq/plugins`), with `--provenance`, skipping versions already on npm; a prerelease goes to the dist-tag `next` once a stable exists (`latest` before any), a backport to `release-<major>.<minor>`, anything else to `latest` (`distTagFor`). `pnpm release` is `capybara-plugin release` of `packages/plugin-tools` (the npm half; the plugins repository reuses it), run from source.
- **Image release** (same workflow, jobs `images-plan` -> `images-build` -> `images-publish`, after `publish` succeeds): never on PRs. Pushes `ghcr.io/capybara-hq/capybara-{api,worker,gateway,web,extension-runtime,personal-store}` for linux/amd64 + arm64 (native `ubuntu-24.04` / `ubuntu-24.04-arm` runners, pushed by digest, then joined with `docker buildx imagetools create`), tagged with the `apps/capybara` version plus `latest` (only for a version without a prerelease part and not lower than any stable semver tag already in ghcr.io, so re-running an old release never moves it back; not for an image whose tag lookup was denied after the first release), with provenance (mode=max), SBOM and the `org.opencontainers.image.source` label. `pnpm release:images` (`tools/release/src/images.ts`) plans it: nothing at all (a run notice says why; a dry run still builds) while `packages/kernel/bootstrap.json` has a `"source": "workspace"` entry, because a released kernel downloads its bootstrap plugins from npm and could not obtain a workspace entry, or when a stable `apps/capybara` version would pin a prerelease npm package; on push also nothing for a stable version whose highest image tag is a prerelease of it (promotion is manual); on push nothing until the first npm release exists (the first release, npm and images, is the manual run), then every image whose version tag is missing in ghcr.io (self-healing like npm, but once some images of a version are tagged only a run on the same commit adds the rest; a run builds only the `apps/capybara` version of its own commit, so re-running an old failed run rebuilds that version from that commit); a manual run builds the missing tags; a dry run builds the full image matrix and pushes nothing. If the first manual run published npm but no digest of some image (its builds all failed, or, as in the first rc round, the workspace gate held them back), that package doesn't exist yet, ghcr.io answers "denied" and push runs fail until a manual run publishes it; once every package exists, push runs catch up. Uses only `GITHUB_TOKEN` (`packages`). **A change that only affects the images** (Dockerfiles, `.dockerignore`, runtime files baked into an image) **needs a changeset on `@capybara-hq/capybara`**, otherwise no new tag is ever built; `@capybara-hq/web` is in the same `fixed` group, so web changes bump the tag by themselves.
