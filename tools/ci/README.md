# CI plan

How `.github/workflows/ci.yml` decides what to run. The plan is computed by `tools/ci/src/affected.ts`
(rules unit-tested in `tools/ci/test`); keep this page and that file in sync, and keep the plan out
of `ci.yml` (every edit to it reruns the whole suite). The rules for each custom check are in [tools/checks/README.md](../checks/README.md).

- The required statuses are `ci-ok` and `issue-linked`. `ci-ok` aggregates every job in `.github/workflows/ci.yml`, which must all feed into it. `issue-linked` is set by `.github/workflows/community.yml` (the shared gate from `capybara-hq/.github`) and is not part of `ci-ok`. No workflow uses `pull_request_target` (GitHub restricts it by default from 2026-12-02): `.github/workflows/pr-event.yml` runs on `pull_request` with no permissions and only uploads the PR number; `community.yml` and `cla.yml` listen for its completed runs on `workflow_run`, validate the number (a PR of this repository whose head is the run's head SHA) and read the PR through the API, never checking out its code. `workflow_run` runs the listener files from `main`, so a change to them takes effect only once merged; a first-time contributor's `pull_request` run waits for "Approve and run", and so do `issue-linked` and `cla`. Details: the "Issue gate and CLA" section of the `capybara-hq/.github` README.
- **Draft PRs run nothing.** Every CI job is skipped while a PR is a draft; marking it ready for
  review (`ready_for_review`) starts the run, and later pushes run as usual. Open a PR as a draft
  while it is still changing, so each push doesn't take a full set of runners (the free plan's
  concurrent jobs are shared by every repository of the organization).
- **PRs run what the diff affects; pushes to `main` run everything.** Cheap checks or checks that inherently look at the whole repo run in full on PRs too; expensive checks that can be scoped run only when affected. The plan is computed by `tools/ci/src/affected.ts` (rules unit-tested in `tools/ci/test`); keep this list and that file in sync:

  | Job | On PRs | Runs when |
  |---|---|---|
  | `ci`: `pnpm lint`, `pnpm typecheck`, `pnpm check` (all custom checks), packing model-fake and the fake extensions, commitlint; on PRs only, against the merge commit's first parent (`--base "$(git rev-parse HEAD^1)"`): `check:api-changeset`, `check:english-comments` (added comment lines), `check:page-standards` (V2 reference and product separation) and `check:applied-migrations`; `pnpm check:bootstrap --network` when the plan's `bootstrap-network` output is true: one of its inputs changed (`BOOTSTRAP_NETWORK_INPUTS`: `packages/kernel/bootstrap.json`, the check's code, the npm fetcher, the bundled publisher verifier and trust material, the SDK's manifest parser, the permission lint each npm pin passes (plugin-tools' `check/permission-review.ts` and `bootstrap/check.ts`, the SDK permission catalog and parser, the kernel's execution decision, permission set, permission view and isolated config rule, the bootstrap review preseed's inputs (the kernel's bootstrap review, review hash and revision approvals), and the kernel readers it unpacks and reads a pin with); `docker/**` runs everything; details in [tools/checks/README.md](../checks/README.md)) | full | always |
  | `test` (vitest) | by diff | the changed workspace packages, everything that depends on them (any dependency kind, transitively), every package whose tests load an affected plugin per `tools/ci/test-plugins.json`, and `apps/capybara` when `packages/kernel/bootstrap.json` or `packages/plugin-tools` changes (its tests pack fakes with the plugin packer and run `capybara bootstrap` on them); `apps/web` when a file under `packages/kernel/src/` changes (`CROSS_TEST_INPUTS`: its audit-action test scans the kernel's sources and requires a label for every audit action they write; tests only, no web build); `tools/checks` tests join every run (they read across the repo and take seconds). The `tools/*` tests form the vitest project `tools` (no globalSetup: they need no database; `pnpm verify --fast` runs it); the directory filters select files in every project, so the project a test sits in never changes what CI runs. A `model-fake` change runs its tests and the core tests that load it; a `packages/testing` change runs everything. Passed to vitest as directory filters; 10 shards when `packages/kernel` is in the set, else 1, split by measured duration, not by file count (the root sequencer `tools/ci/src/duration-sequencer.ts` packs the files of all projects from `tools/ci/test-durations.json`; see [Test shards by duration](#test-shards-by-duration)) |
  | `web` (Next build) | by diff | `apps/web/**`, `packages/design/**` |
  | `visual`: screenshot regression, measuring and state-coverage tests (`apps/web/visual/fidelity.spec.ts`: `/dev/ui/reference/<component>` against the size tables and state lists in `docs/design/spec.md`, plus a completeness case: `apps/web/visual/accepted.ts` lists every component with a state list; `apps/web/visual/skeleton-alignment.spec.ts`: for every template in `LOADING_TEMPLATES` (`accepted.ts`) each `data-part` shared by the loading and the loaded reference block has the same box within ±1 px, height too except the parts in `VARIABLE_HEIGHT`; interaction specs such as `apps/web/visual/sidebar.interaction.spec.ts` (keyboard paths, collapse motion and reduced motion, rail and drawer) and `apps/web/visual/conversation.interaction.spec.ts` (expand motion and reduced motion, panel exclusivity, the resize handle, the narrow sheet)); two jobs (`visual (1/2)`, `visual (2/2)`), each building Next and running its share of the spec files split by measured duration (`apps/web/visual/shard.mjs`, `apps/web/visual/durations.json`, refreshed from the jobs' `visual-durations-*` artifacts), not by test count | by diff (builds Next and runs Playwright: minutes) | `apps/web/**`, `packages/design/**`, and `docs/design/{spec.md,tokens.json}` through `EXTRA_INPUTS`. Whole-page alignment also runs for `docs/design/reference/src/**`. The side-by-side page (`pnpm --filter @capybara-hq/web compare`) is a local review tool, not CI |
  | `e2e` | by diff | anything in the dependency closure of `apps/web`, `apps/capybara` (kernel, plugin-sdk, testing), the plugins `apps/web/e2e` loads (`"apps/web/e2e"` in `test-plugins.json`: model-fake), `packages/kernel/bootstrap.json` (the e2e setup's `capybara bootstrap` downloads and installs its npm pins); two jobs, each with its own stack and the production build of the web app (`next build` in the global setup, while the stack starts; so `csp.spec.ts` proves the production CSP in a real browser: no `'unsafe-eval'`, eval blocked) and its share of the spec files, split by measured duration (`apps/web/e2e/shard.mjs`, `apps/web/e2e/durations.json`, refreshed from the jobs' `e2e-durations-*` artifacts), not by test count; the specs run one at a time |
  | `docker`: builds the four images for linux/amd64 (loaded, never pushed), then runs `docker/test/compose-smoke.sh` with every kernel role on the isolated extension tier: on `ubuntu-latest` (cgroup v2; it stays there because the script's checks of the shipped Compose model read `docker compose config` output, and the older Compose of `ubuntu-24.04`, 2.38, leaves `create_host_path: false` out of it) the action `.github/actions/isolated-engine` (shared with the isolation-load job, below) builds the `extension-runtime` image, starts a dedicated user-namespaced Engine, loads the image there and prepares the guard state directory in the production layout (`stage` 10002:10001 2770, `binds` 10002:10002 0755); the step publishes the bundled postgres socket under `/srv/cil-pg` and passes the host values in `SMOKE_ISOLATION_ENV`, so the stack loads `compose.extension-isolation.yaml` (the guard and HAProxy, profile `extension-isolation`), `docker/isolation-host/compose.isolation-host.yaml` (init, api, worker and gateway get `extensionHost.isolation`; init reviews and preseeds the isolation profile, `reviews.available`), `compose.isolation-postgres.yaml` and `docker/test/compose-isolation.yaml` (the guard from the local runtime tag; postgres with SCRAM on its socket, which the isolated gate requires). The isolation-host case without an Engine (step 8 of the script: init reviews and preseeds with no Engine or supervisor, and api, without a working Engine, refuses to start without its isolated object store) still runs, in its own project with its own host values. The stack without isolation (`docker/compose.yaml` alone) is checked only as Compose config, never started: a replica without `extensionHost.isolation` refuses to start. Only split database logins are tested. The Engine setup adds about a minute (runtime build on the warm builder under a minute, Engine start seconds, image load 10 to 20 s; isolation-load's own runs take 1 to 2 min for the build from the cache) | by diff (~12 min) | anything in the dependency closure of `apps/capybara` (kernel, plugin-sdk, testing); files of `apps/web` and `packages/design` other than what only `next build` reads (`src/`, `test/`, `e2e/`, `visual/`, `reference/`, `compare/`, `messages/`, `playwright*.config.ts`: the `web` job builds those; `package.json`, `next.config.mjs`, `server.mjs`, `public/` and the rest run it), `packages/kernel/bootstrap.json` (the compose init downloads its npm pins) and `plugins/model-fake` / `packages/plugin-tools` (the smoke test packs model-fake with it and installs it); `docker/**`, the Dockerfiles and `.dockerignore` belong to no package, so they run everything. Layer cache: GitHub Actions cache, written only on `main` |
  | `docker-tests`: the Docker tests that need none of the four images, beside `docker` so that they take no time from it and neither job's failure hides the other's result: the offline launcher check and the [personal storage tests](#personal-storage-tests) on the runner's Engine, then the Docker device container tests on the runner and dedicated Engines (its own `.github/actions/isolated-engine` setup; the sandbox is built from the bootstrap plugins commit and pinned by digest in the runner's local containerd image store) | by diff (~8 min) | the same inputs as `docker` (one plan output) |
  | `device-linux`: the vitest project `device-os` (`packages/device/test/os-tests.json`) on `ubuntu-24.04`, after installing the sandbox's programs from apt (`bubblewrap` 0.9, `socat`, `ripgrep`, `passt`, `iproute2`, `util-linux`, `python3`) and lifting AppArmor's `kernel.apparmor_restrict_unprivileged_userns` with `sudo sysctl`, so the real bubblewrap suites (`runtime-backend-linux.test.ts`) execute; the project includes the packed-tarball smoke test (`runtime-manifest-pack.test.ts`: `pnpm pack`, `npm install` of the tarball into a temporary prefix, then one real sandboxed command launched by the installed modules from the runtime they staged, which catches build-mode regressions such as a lost execute bit) | by diff (apt install plus real sandboxed commands: minutes, on a runner of its own) | `packages/device/**` except its Markdown, and the plugin SDK's device files (`packages/plugin-sdk/src/{device-*,dial-in,network-classes,canonical-host,service-network,service-network-access,sandbox-*}.ts`) (`DEVICE_OS_INPUTS`); the sandbox runtime's patch `patches/@anthropic-ai__sandbox-runtime*` belongs to no package, so it runs everything, these jobs included |
  | `device-macos`: the same `device-os` project on `macos-latest`, where the darwin suites run real Seatbelt (`runtime-backend-mac.test.ts`, `mac-*.test.ts`, the darwin cases of `background-output`, `operation-supervisor`, `runtime-manifest`) and the packed-tarball smoke test runs its command under Seatbelt | by diff (a macOS runner, the scarcest kind) | the same inputs as `device-linux` |

  Both device jobs set `CAPYBARA_TEST_REQUIRE_OS_SANDBOX=1`: a real-sandbox test that would skip because the sandbox or something it needs is unavailable (bubblewrap's dependencies or the AppArmor restriction on Linux; a private non-loopback address or the internet on macOS) fails instead (`packages/device/test/helpers/require-os-sandbox.ts`), so a broken runner cannot pass by skipping. The `test` job still runs `device-os` on `ubuntu-latest` without the sandbox's programs, where those tests skip.

  Both jobs keep Vitest's default output and write a JSON report. After a successful run,
  `tools/ci/src/check-device-os.ts` compares the skipped tests with the fixed runner lists
  in [device-os-skips.ts](src/device-os-skips.ts). The lists name each file and full test
  title, including suite names and expanded parameter values. The two prerequisite failure
  checks stay dormant on a healthy runner. The overlayfs probe runs only on an overlay root,
  which neither hosted runner uses. The cgroup shutdown test always skips on macOS.
  `device-linux` runs Vitest as the runner user in a transient systemd service with
  `Delegate=yes` so the device can create a child of its current cgroup. The checker runs
  with `CAPYBARA_TEST_REQUIRE_CGROUP=1` and requires a passed SIGTERM test with
  `meta.containment=cgroup` in the JSON report. Without that flag the Linux checker also
  accepts a skip backed by `meta.containment=process-group` when attachment was unavailable.
  The ordinary `test` job does not provision delegation or enforce this report check.
  All other skips belong to the opposite OS. Unexpected,
  duplicate or missing skips and unfinished tests fail the job. When changing an OS gate
  or renaming a test, review the declaration and update the corresponding entries in the
  same change. Never infer the expected list from a CI run.

- **Run everything** when the diff touches root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `vitest.config.*`, `tsconfig*.json`, `biome.json`, `.github/**` (except the files listed in `GITHUB_NO_TESTS` and `EXTRA_INPUTS` below), `tools/ci/**`, `packages/testing/**`, any file that is neither a doc nor inside a workspace package (e.g. `docker/**`, `tools/fixtures/**`, `commitlint.config.ts`), or when the diff can't be computed.
- **Docs-only** diffs (`.github/CODEOWNERS` and the workflows `cla.yml`, `community.yml`, `pr-event.yml`, `merge-queue.yml`, `visual-update.yml`, `reference-update.yml`, `node-bump.yml` (`GITHUB_NO_TESTS`), `docs/**` except `docs/config.md`, `docs/design/spec.md`, `docs/design/tokens.json` and `docs/design/reference/src/**`, `*.md` outside packages, `.gitignore`, `.agents/**`, `.claude/**` except hooks and `settings.json`) skip test / web / e2e / visual / docker / device-linux / device-macos.
- Files outside packages that tests read are mapped in `EXTRA_INPUTS` in `affected.ts` (`.github/workflows/release.yml` -> `tools/release`; `.github/workflows/isolation-load.yml` -> `tools/ci`; `.githooks/**`, `.claude/hooks/**`, `.claude/settings.json` -> `tools/worktree`; `docs/config.md` -> `tools/checks`; `docs/design/tokens.json` -> `tools/checks`, `packages/design` and `apps/web`; `docs/design/spec.md` -> `packages/design` and `apps/web`; an entry may name several packages); add an entry when a new test reads such a file.

- **`pnpm verify --fast`** (`tools/dev/src/verify.ts`, `fastSteps`) is the local, advisory mirror of the cheap static part: lint, typecheck, `pnpm check`, the `ci` job's PR-only `check:english-comments`, `check:page-standards` and `check:applied-migrations` plus commitlint against the local upstream `main` (resolved with `git rev-parse`, never fetched; a missing ref is a warning and those steps are skipped), and, from the vitest projects `kernel-unit`, `tools`, `design`, `plugin-client` and `web`, the tests the diff can affect (`tools/dev/src/related-tests.ts`): those that load a changed file, found by following imports backwards, plus every test that reads files or starts processes and all `tools` tests, since imports say nothing about those. A change to shared configuration, a `package.json`, the lockfile or `packages/testing`, a file it cannot place, or a missing base runs them all, and so does `--all-tests`. The choice is local only: CI still selects by package. It never starts a container, does not compute CI's plan and fetches nothing; about 70 s on a dev Mac (70 s on 2026-11-25 with `web`, against 57 s before it joined and 47 s for the step set before core#842). The jsdom projects `design` and `web` run in the `vmForks` pool (a vm context per file in a reused worker instead of a new process: alone on 2026-11-25, web 31 s → 17 s, design 13.7 s → 6 s); `check:api-changeset` stays a manual local step (`pnpm check:api-changeset --base origin/main`).

- **Every new check must state whether it runs in full or by diff on PRs**, with the reasoning in the PR description, and update this section and [tools/checks/README.md](../checks/README.md) (not `ci.yml`); on `main` everything always runs.
- **Flaky tests get fixed, not hidden behind retries.** Reproduce locally first by injecting a delay or adding load (`pnpm exec vitest run --maxWorkers=2`), then decide whether it's a test timing issue (wait for the full convergence condition instead of betting on one moment's state) or a product bug (fix the code and add a test). One "flaky" test once turned out to be a real lost-message bug.
- The visual shards discover `page-alignment.spec.ts` automatically. It reads the live HTML, scripts
  and styles, so reference source changes alone schedule only `visual` alongside the usual checks.
  Generated PNGs and the review index stay docs-only. With a running catalog, the 27 pages in both
  themes, hover states, hit tests, React control and negative cases took 40.7 s locally with one
  Chromium worker (previously about 20 s). Three runs with two workers took 76.5 s total, about
  25.5 s per run. These are local timings under shared load. The reference server starts alongside
  the existing build. Refresh shard weights from Linux reports. Each accepted page adds two catalog
  comparisons. No generated screenshots are needed for this gate.
- Visual baselines are generated only in the Playwright Docker image, via the `visual-update` workflow (see [.agents/skills/writing-web-ui](../../.agents/skills/writing-web-ui/SKILL.md)). The bot's baseline commit does not trigger PR checks; push an empty commit afterwards to rerun CI.
- The design reference set (`docs/design/reference/*.png` and its review page `index.html`, rendered from `docs/design/reference/src` by `apps/web/reference`) is likewise rendered only by a manual workflow, `reference-update` (`workflow_dispatch` with the branch; never on PRs, not part of `ci-ok`), in the same Playwright image; see `docs/design/reference/README.md`.

## Version Packages PRs

A Version Packages PR changes version numbers in files that would otherwise run everything
(`docker/compose.yaml`, `packages/testing/**`). It takes a short plan (`planVersionPr`) when all of
these hold; otherwise it gets the ordinary plan, which runs everything:

- its branch is `changeset-release/main` of this repository;
- it sits directly on the `main` commit it merges into, and the `ci.yml` run of that commit's push
  succeeded (looked up through the API; a failed lookup counts as not green);
- the two commits differ only in release notes (`.changeset/*.md`, `CHANGELOG.md`) and in version
  numbers, each of them a release-candidate bump of one of our packages (`versionOnlyProblem` in
  `src/version-pr.ts`; a promotion to a stable version never qualifies).

The short plan is the whole `ci` job with `check:bootstrap --network`, `docker` and `docker-tests`,
the tests of `packages/plugin-sdk`, `tools/checks` and `tools/release`, and the device jobs when
`packages/device` is released. It skips the other tests, `web`, `visual` and `e2e`: they just passed
on the same code on `main`, and the push of the merge runs them again. That push also publishes
without waiting for them. So mark the PR ready only once `main` is green; earlier, it runs everything.

## Test shards by duration

The `test` jobs keep `vitest run --shard=i/n`, but `vitest.config.ts` sets the root sequencer to
`tools/ci/src/duration-sequencer.ts`. Vitest hands the root sequencer's `shard()` the files of every
project at once; it packs them longest first onto the shard with the least time so far
(`duration-shards.ts`; ties by path, project, then shard index, so every job computes the same
split) using `tools/ci/test-durations.json` (`<project>:<repo-relative path>` -> seconds: the unit
vitest shards is a file in one project, so a file two projects run has two entries and is never
counted twice). A file missing from it, or moved to another project, weighs the median, so a new test runs at once; stale entries are ignored. `sort()` is vitest's
default. On a PR the directory filters shrink the set and the same packing runs over what is left.

The seconds are each file's run time as vitest's default reporter prints it in the shard logs
(hooks and tests, not module import), averaged over the runs given. Import and setup add a share of
about the same size to every file: over 60 shards a shard's vitest wall time was 0.45-0.51 of its
summed file time (r = 0.985), whatever its mix of projects.

Measured on 2026-12-18: the slowest test job of a full `main` run took 785-941 s (mean 870 s) over
the five runs before the switch and 811-895 s (mean 847 s) over the first three after it. The
split's prediction holds per shard once the runner's speed is factored in: a shard's measured file
time is its predicted time times the median of measured/recorded over its files (0.74-1.25 per
shard). That factor changes between runs for the same shard and does not follow the shard's
content (its share of container tests: r = 0.00), so it is the runner, and it now sets the slowest
shard; better weights cannot remove it.

**Refresh** when shards drift apart by minutes or many test files were added, moved or became much
slower (a stale file only makes the shards less even, never drops a test):

```bash
gh run list --workflow ci.yml --branch main --event push --status success --limit 5
pnpm ci:durations <run-id> [<run-id>…]   # rewrites tools/ci/test-durations.json, prints the balance
```

It reads the `test (i/n)` job logs through `gh` and accepts only full push runs of ci.yml on
`main` with all `FULL_SHARDS` test shards green; a PR run (only the affected directories), a
dispatch, another branch or a partial run is refused. Commit the file alone: a `tools/ci/**`
change runs everything, which measures the new split.

## Merging without being up to date, and the merge queue (prepared, off)

The `main-quality` ruleset requires `ci-ok` and `issue-linked` but not that a PR be up to date with
`main` (strict off): a merge doesn't send every open PR back to merge `main` and rerun. Two PRs
that pass apart can still break together; the full run on `main` catches that, and a follow-up PR
fixes it.

A run on `main` is never cancelled; only a PR's older run is (`cancel-in-progress: ${{
github.event_name == 'pull_request' }}` in `ci.yml` and `isolation-load.yml`, since 2026-12-18:
before, 12 of 18 `main` runs in a day were cancelled and the backstop rarely finished). Draft PR
runs get a concurrency group of their own (`-draft-<run_id>`), so a late-delivered draft event that
skips can never cancel a ready run on the same PR. GitHub keeps the running `main` run and at most
one pending run per group, and a newer push replaces the pending one, so a burst of merges costs two
full runs, the second covering every later commit. The price: the newest commit's result can arrive
one run later (about 15 min), and a red run may span several merged PRs, so finding the culprit can
take a look at each.

### Node version

Every workflow's `setup-node` reads `.node-version` (`node-version-file`), one exact Node 24
release, so a new Node patch cannot change CI under unrelated PRs (24.24.0 arriving on the
runners failed six runs across PRs and `main` in one day). `.node-version` belongs to no package,
so changing it runs everything. `pnpm doctor:env` warns when the local Node differs. Every Monday
`.github/workflows/node-bump.yml` (also `workflow_dispatch`) opens `chore: bump Node to <version>`
when a newer 24.x exists, with `RELEASE_PR_TOKEN` so CI runs on it (it fails without the secret). To upgrade: wait for `ci-ok` on
that PR, fix what the new version breaks on its branch (never merge it red), merge, then install the
version locally (`fnm install <version>`, or nvm, mise). The images' Node base image is pinned
separately by digest (`NODE_IMAGE` in `docker/*.Dockerfile`).

`ci.yml` also runs on `merge_group`, and `merge-queue.yml` reports `issue-linked` on a merge
group's commit (`community.yml` sets it on PR heads only), so a GitHub merge queue can be turned on
in the ruleset. It is off: the queue admits a PR only once its code-owner review passed, and with
a single maintainer, who merges their own PRs by bypassing the `main-review` rule, nothing could
enter the queue, while the queue rule blocked every direct merge (tried and rolled back
2026-11-06). Turn it on once a second maintainer reviews.

The `changes` job decides "run everything" itself, before the plan script, when the diff touches
`tools/ci/**` or `.github/workflows/ci.yml`: those can change the plan, so the script is not
trusted to judge them. Every other `.github/` file goes to the script (`GITHUB_NO_TESTS`,
`EXTRA_INPUTS`).

## Personal storage tests

On affected pull requests and pushes to main, the required `docker-tests` job runs
`sh docker/test/personal-smoke.sh` against the Compose model with offline release fixtures.
Before setting up the dedicated Engine, it builds the test dependencies and exercises
personal storage on the native Linux runner with its default Docker Engine.

```sh
pnpm exec tsc -b packages/plugin-tools packages/testing
CAPYBARA_TEST_PERSONAL_STORAGE=1 pnpm exec vitest run --project testing-container --maxWorkers=1 packages/testing/test/personal-storage.container.test.ts
```

The test uses a locally built image and a synthetic brokered provider. It requires
BuildKit, host networking, bind mounts, default seccomp and cgroup v2 swap limits.
Missing prerequisites fail the enabled test. Both replicas must stop serving a revoked
grant. Losing only one supervisor must leave the other replica able to read and write.
The offline fixture imports `tools/release/src/personal-manifest.ts`, which binds
`.github/workflows/release.yml`. Either file selects the Docker jobs on its own.
Changes under `packages/testing/` and `docker/` already run the full plan.
Changes to either `packages/testing/test/storage-gateway.ts` or its shared helper
`packages/testing/test/personal-storage/gates.ts` also select the isolation-load smoke
tier so the existing two-replica storage test runs alongside the personal suite.

## The isolation-load job (advisory)

The workflow is not part of `ci-ok`. Wait for it before merging only when the PR touches isolation
(it then runs by itself, below) or for a release; any other PR merges on `ci-ok` and `issue-linked`.

### Tiers: smoke on PRs, the full load after merge

A shared CI runner cannot judge the latency budgets (a saturated runner invalidates them), so a PR
checks correctness and the full load runs after merge. `isolationLoadPlan` in
`tools/ci/src/affected.ts` decides whether the workflow runs and which profile, from the event, the
PR's labels and its diff (the workflow's `plan` job pipes `git diff --name-only` into
`node tools/ci/src/cli.ts --isolation-load-tier`; the workflow has no paths filter, which GitHub
would also apply to the label); keep this table and that function in sync:

| Event | Profile | Why | Expected wall time |
|---|---|---|---|
| PR (not draft) that touches an input of the workflow (`ISOLATION_LOAD_INPUTS`, below) but no performance path | `smoke` | correctness only: both arms, zero failed calls (no refusal, every model stream and channel delivery complete), the revocation refused on the sibling replica, two replicas, plus the self-tests (fail-closed, crash, replicas, points, storage, guard) | about 12 min |
| PR that touches a performance path (`FULL_LOAD_INPUTS`): in `packages/kernel/src/extensions/isolated/` the lane files (`lanes`, `lane-groups`, `lane-limits`, `lane-config`), admission and start-up (`preflight-slots`, `engine-admission`, `node-budget`, `demand`, `capacity-overrides*`, `cold-start`), scheduling (`callback-scheduler`, `fair-queue`, `principal-cap`, `unary-pacing`, `loop-saturation`), the PostgreSQL path (`pg-multiplexer`, `pg-multiplexer/**`, `pg-upstream`), `model-lane` and the RPC wire (`rpc`, `rpc/**`, `rpc-frame`, `rpc-stream`, `request-bus`, `child-request-bus`, `child-streams`, `codecs/framing`); `packages/kernel/src/config/capacity-presets.ts`, `packages/kernel/src/net/**`, `packages/kernel/src/ctx/net.ts`, `packages/kernel/src/ctx/net/**`, `packages/testing/src/isolation-load/**`, the load fixtures `packages/testing/fixtures/extensions/isolation-load-*/**`, `docker/extension-engine-proxy/**` | `ci` (full) | these files move latency, fairness or capacity, so the PR records the full report, held to the same correctness checks as smoke | about 15 min |
| any PR labelled `full-load` (`FULL_LOAD_LABEL`), whatever it touches; adding the label starts a run, other labels start nothing and cancel nothing | `ci` (full) | the author or a reviewer wants the full report before merge | about 15 min |
| push to `main`, the nightly schedule, `workflow_dispatch` | `ci` (full), or the dispatch's inputs | the regression net and the record of the budgets | about 15 min |
| `workflow_dispatch` with `tier: smoke` | `smoke` | rehearses the PR tier on any branch | about 12 min |

A PR whose diff cannot be computed runs the full profile. The `smoke` profile
(`packages/testing/src/isolation-load/profiles/smoke.ts`) is the `ci` topology and load for one
minute of steady load per arm instead of five; its report starts with "smoke: correctness only",
records every budget as SKIPPED, and the harness exits 1 on any failed call or a sibling that
never refused. A full run checks the same in the workflow's "Require both arms" step: zero failed
calls in each arm and the revocation refused on the sibling (both full runs measured on the PR
that introduced the tiers had none failed); only the manual stall runs, which offer an open-loop
heavy stream as a diagnostic, are exempt. The job runs as three matrix entries on three runners, each with its own Engine
and runtime image: `harness-self-test` runs `isolation-load.container.test.ts` (about 8 minutes),
`self-tests` runs the other isolated host self-tests (about 6 minutes; the `testing-container`
files run serially because the isolation stack holds a fixed host guard port), and `load` runs
only the profile, on a runner no self-test has used. A `channel_evidence` dispatch runs `load`
only.

**A full-load regression on `main` is fixed the same day, or the PR that caused it is reverted.**
A red full run on `main` or in the nightly (the harness broke, an arm or the revocation is
missing, a self-test failed) is not left for the next PR: whoever merged the change that caused it
fixes it that day or reverts it. Budget misses stay advisory until task 4.3a; read them in the
report against the previous `main` runs.

### What the job runs

Manual diagnose runs also accept a profile choice (ci by default) and an optional
spans switch (off by default). See [paired diagnostics](../../packages/testing/src/isolation-load/README.md#manual-paired-diagnostics)
for the two short workloads and callback attribution. Automatic events keep the same profile.

The separate `.github/workflows/isolation-load.yml` runs the isolated extension host for real,
which no other job and none of our hosts (cgroup v1, kernel 4.18) can do: plan task 1.4g of the
[isolation capacity design](../../docs/superpowers/specs/2026-12-04-isolation-capacity-design.md).
On `ubuntu-24.04` (cgroup v2) it starts a second, dedicated dockerd with `userns-remap` (its own
socket `/run/cil-docker/socket/engine.sock` in the runner's `docker` group, data root, exec root and
containerd namespaces, no bridge), builds the `extension-runtime` target of
`docker/kernel.Dockerfile` and loads it there, prepares the guard state directory (owned by the
runner user, who runs the guard here; these four steps are the action
`.github/actions/isolated-engine`, which ci.yml's Docker jobs use too), then runs the
harness self-test (`packages/testing/test/isolation-load.container.test.ts` with
`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1`, so a missing profile fails instead of skipping), the
sandbox entry's diagnostics test (`isolation-sandbox-entry.container.test.ts`), the guard's
container test and the checkout-free isolated plugin harness of `@capybara-hq/testing/isolation`
(`isolation.container.test.ts`: the guard from the runtime image, an isolated test kernel), with
the runtime evidence of each point the catalog marks isolatable (`isolation-points.container.test.ts`)
and its `storage` option, a real object store beside an isolated plugin
(`isolation-storage.container.test.ts`), and the required isolated store on two replicas, revoked
mid-operation (`isolation-storage-replicas.container.test.ts`). On the disposable runner, the sandbox entry test verifies that the systemd
scope keeps its explicit swap limit and that the kernel still reports zero swap after
`systemctl daemon-reload`. The `testing-container` files run serially because the isolation stack holds a
fixed host guard port until teardown. The job then runs the isolation-load profile the tier chose (`smoke`: 1 minute, `ci`: 5 minutes
steady per arm) with both arms (the harness starts the guard and HAProxy itself, as production runs them;
see [its README](../../packages/testing/src/isolation-load/README.md)). `report.md` goes to the
job summary; the report, samples and kernel and Engine logs are the `isolation-load` artifact.
Manual ci profiles and stall runs accept `lane_class` (`standard` by default, `auto` or `stream`).
With `auto`, each run archives `lane-manifest.json` with the serving classes observed per plugin
in the isolated host's lane gauges. The channel evidence and stream comparison have separate commands.

An optional manual `stream_base` ancestor SHA selects the
[stream comparison](../../packages/testing/src/isolation-load/README.md#comparing-child-event-streams-1519-41a).
It runs synthetic streams and paired base/head ci and single-step capacity samples on the same
runner. Keep the results for relative comparisons only.

A manual dispatch with `channel_evidence` replaces the load profile and host self-tests with
the channel lane fixture in the CPU-limited runtime with a stub database gate, plus gateway rotation, socket and dual-replica
tests. The `channel/` artifact records the revision, measurements and assertions. The replica
test uses fake-im and seeds the pending dedupe key to represent a crash during enqueue.
The sandbox uses the container suite time budget so a connection can outlive a unary call.

A manual dispatch with `stall_mode` runs the stall attribution of plan task 2.7a-3 instead,
at a fixed heavy rate (`heavy_rate`, default 180 calls/s): `diagnose` runs an unprobed and a
probed run of this checkout on the same runner; `ab` runs `stall_base` (a commit that already has
the stall options) and this checkout, both probed, in `stall_order`. Each probed run's
`stall/stall-report.md` is added to the job summary.

- **Triggers:** nightly at 19:25 UTC on the default branch (`main`), pushes to `main`,
  `workflow_dispatch`, the `full-load` label on any PR, and PRs (not drafts) that touch an input:
  `ISOLATION_LOAD_INPUTS` (the isolated host, the kernel files the isolation test seam's push
  delivery and sign-in go through, the isolation test kit, its fixtures and self-tests, the
  permission catalog, which marks points isolatable, the runtime image's Dockerfile and entry, the
  workflow itself and its Engine setup action `.github/actions/isolated-engine`) or `FULL_LOAD_INPUTS` in `tools/ci/src/affected.ts`. Every PR event starts
  the small `plan` job; on a PR that touches neither, the matrix job is skipped. Editing the
  workflow also selects the `tools/ci` workflow tests through `EXTRA_INPUTS`. Scheduled runs have
  their own concurrency group. The tests in `tools/ci/test/affected.test.ts` start a plan from a
  path of each entry of both lists, and check the performance entries choose the full profile.
- **Advisory until task 4.3a** (the D4 hard gate): not part of `ci-ok` and not a required status.
  Budget misses never fail it (the harness exits 0 on a completed run). It fails visibly when the
  harness breaks (exit 1), when the report is skipped or lacks an arm or the revocation check,
  when an arm has a failed call or the sibling never refused (regular runs, smoke and full), or
  when a self-test fails.

The separate `sigstore-root.yml` workflow checks the bundled publisher trust material every
Monday and on manual dispatch. It reports TUF changes and coverage gaps within 30 days.

### Provider transport comparison

`provider-benchmark.yml` is a manual, input-free diagnostic on the reviewed main branch,
limited to the first attempt on a GitHub-hosted Ubuntu x64 runner. It has no PR trigger,
release step or required status. Acquisition uses fixed public inputs. Collection and
independent replay use isolated loopback-only containers. Follow the
[benchmark procedure](../dev/provider-benchmark/README.md) for authorization, scope,
artifact checks and the distinction between stop, flagged and inconclusive results.
