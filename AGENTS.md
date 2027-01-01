# AGENTS.md

Capybara: an open-source enterprise agent platform (TypeScript, pnpm monorepo, Apache-2.0). The kernel
only does config, database, extension hosting and HTTP; every capability is provided by an extension.

This file holds what every change needs. The detail lives next to its subject: the skill of the area
you touch (`.agents/skills/<name>/SKILL.md`, read it before changing that area), the specs under
`docs/superpowers/specs/`, [docs/architecture.md](docs/architecture.md) (full repository map and
dependency rules), [tools/checks/README.md](tools/checks/README.md) (every custom check) and
[tools/ci/README.md](tools/ci/README.md) (what CI runs when).

**Terms:** a **plugin** is the install and distribution unit (an extension, connector templates,
skills; npm `@capybara-hq/plugin-*`); an **extension** is the executable code inside a plugin
(`defineExtension`, `ctx`, permissions); an **extension point** is a versioned contract
(`channel@1`); the **catalog** is what a deployment imported for orgs to install; a **marketplace**
lists importable plugins; "app" means only an external app calling the kernel over HTTP. The
deployment layer is the **platform**, run by the **super admin** (超级管理员; never "enterprise
admin"); an **org** sees the platform items on in it plus the items it owns. Data locations keep
their old names (`plugin_<name>` schemas, `/plugin-ui`, `/plugins/<name>/…` routes).

## Repository map

| Path | What it is |
|---|---|
| `packages/plugin-sdk` | SDK for plugins: types and pure functions; imports no other `@capybara-hq/*` |
| `packages/plugin-client` | Published client SDK for plugin UI components (`defineClientExtension`, hooks, design re-exports, `/testing` fake host); React as a peer, imports no `@capybara-hq/*` |
| `packages/kernel` | The kernel: one NestJS + Fastify app (config, db, `ctx`, extension host, HTTP) |
| `packages/testing` | Test containers, dual-replica helpers, fake servers, fake extensions (`fixtures/extensions/*`) |
| `packages/plugin-tools` | The published plugin toolchain `capybara-plugin` (`pack`, `check`, `marketplace`, `release`, …) |
| `packages/device` | The published program `capybara-device` that connects a laptop or server to a deployment as a local device (HTTP and WebSocket only; imports only `plugin-sdk`) |
| `packages/design` | Web design system (spec `docs/design/spec.md`) |
| `apps/capybara` | CLI |
| `apps/web` | Next web app; talks to the kernel only over HTTP; pages built only from `@capybara-hq/design` |
| `plugins/model-fake` | The only plugin in core (scripted model for tests and trials); all other official plugins live in [`capybara-hq/plugins`](https://github.com/capybara-hq/plugins) |
| `tools/*` | Internal tools: `checks` (custom checks), `ci` (CI plan), `release`, `worktree`, `dev` |
| `docker/` | Compose files, `helm/` (the reference chart), Dockerfiles, sandbox proxy config, smoke tests |
| `.agents/skills/` | Agent skills (`.claude/skills` links here); `onboarding`, `contributing`, `reviewing-prs` are synced from `capybara-hq/.github`: edit them there |

## Dependency direction

Kernel / extensions / external apps; dependencies only point downward.

- External apps (including `apps/web`) -> the kernel HTTP API only. `apps/web` depends only on
  `@capybara-hq/design`; it implements `@capybara-hq/plugin-client`'s interface without importing it
  (an import map points plugins' client entries at the web's implementation; generated copies keep
  them in step: `check:plugin-client-api`, `check:ui-slots`).
- Extensions -> `@capybara-hq/plugin-sdk` and third-party npm packages, **never** the kernel. Nest
  stops at the extension boundary: an extension sees only the SDK `ctx`.
- `kernel` -> `plugin-sdk`; `testing` -> `kernel`; `plugin-tools` -> `plugin-sdk`, `kernel`;
  the CLI -> `kernel` only; `device` -> `plugin-sdk` only (`pnpm check:deps`); `plugin-sdk`,
  `plugin-client` and `design` depend on no `@capybara-hq/*`. Plugins may import `plugin-client`
  (client entries; shared files from server code too); `testing` (its client fixtures) and
  `tools/checks` (`check:plugin-client-api`) have it as a devDependency.
- Tests use `@capybara-hq/testing` as a devDependency. Core tests load no official plugin except
  `model-fake`, listed in `tools/ci/test-plugins.json`, never as a devDependency
  (`pnpm check:test-plugins`).
- Package names are always `@capybara-hq/<name>`.

Every edge and the reason for it: [docs/architecture.md](docs/architecture.md). `pnpm check:deps` checks
the plugin/SDK/`device` boundary, `pnpm check:workspace-deps` every other package and relative paths
between packages; a new edge or package goes into its `WORKSPACE_EDGES` table.

## Multi-replica discipline (production runs multiple replicas)

- No process-memory state: `ctx` has no timers or shared objects, `ctx.kv` writes have a TTL, shared
  state lives in Redis / PG; cached extension authority fails closed past the 5 s grant epoch.
- Every query on a kernel table with `org_id` runs under an org scope, set only at entry points (org
  guard, `runJob`, run claims, gateway events), or inside `asPlatform(reason)` with a
  `// org-filter: deployment-wide …` marker (`check:org-filter`).
- Delayed and one-off work is a BullMQ job with a deterministic id (no `:` in queue names or ids);
  periodic jobs are `@LockedCron` / `@LockedInterval`; both are provided only under `WorkerModule`.
  A replica-local timer may flush only its own counters (idempotent, bounded, stopped on shutdown).
- Writes run in `@Transactional()`; work owed after the commit is an outbox row in the same
  transaction (`afterCommit` only for harmless hints); external calls write their intent first;
  locks are `LockService` / `@WithLock`, never inside a transaction; extension writes owe kernel
  effects through their own `ctx.db` transaction with an idempotency key.

Full rules and details (outbox, tick gates, lock loss, `XactLock`, sub-agent waits, sandbox leases): [writing-kernel-api](.agents/skills/writing-kernel-api/SKILL.md#rules-from-agentsmd).

## Rules by area

Each line is a rule you must not miss; a linked `Rules from AGENTS.md` skill section is its full text.

- **Language:** English for docs, code comments, identifiers and commit messages. When you touch a
  file, write new comments in English and translate the comments and test titles you edit (no bulk
  translation; `pnpm check:english-comments --base <ref>` checks the comment lines you add).
  Model-facing text is always English; UI text goes through i18n (zh and en); the zh UI says 平台 /
  超级管理员 / 智能体, never 企业 or the Latin word `agent` (`pnpm check:i18n`).
- **Tests:** unit tests need no database or app; integration tests use one app per file;
  dual-replica tests live in the `container` project; no fixed sleeps, no per-test timeouts; a new
  unit or container test joins its checked-in list in the same change (integration is the default). [test-portfolio](docs/superpowers/specs/2026-11-14-test-portfolio-design.md)
- **Migrations:** plain SQL `NNNN_<snake_desc>.sql`, `IF [NOT] EXISTS`, applied files are immutable;
  a kernel table with `org_id` ships, enables and forces its RLS policy in the same migration
  (`check:org-filter`); split extension logins own their schemas. [writing-migrations](.agents/skills/writing-migrations/SKILL.md#rules-from-agentsmd)
- **Config:** env prefix `CAPYBARA_`, nesting with `__`, env wins; database URLs are secret and
  non-hot; `db.migrationUrl` is passed only to the one-shot core migrator; fields are
  org-overridable unless `platformOnly`; every org-bound extension call carries the effective config
  for the org. [adding-config](.agents/skills/adding-config/SKILL.md#rules-from-agentsmd)
- **Kernel:** standard Nest: `@Injectable` providers, one module each, explicit `@Inject` on every
  constructor parameter, config through `KernelConfigService`, DTOs via `createZodDto`
  (`pnpm check:kernel-conventions`). [writing-kernel-api](.agents/skills/writing-kernel-api/SKILL.md)
- **Web UI:** page = template + design components, apps/web writes no styles; reads are
  `defineQuery`, writes `useAppMutation`; no size-class branches or box in a box in pages; a page
  or tab draws one section kind, never a `ContentSection` among `FormSection`s (`findMixedSections`);
  multi-page tables page in the URL (`pnpm check:web-ui`); `/plugins/**` is readable by members (no
  config, secrets, switches or uploads) and managed by org admins only, gated in the view and in
  the route-table prefetch, `/admin/plugins/**` super admin only the same way. [writing-web-ui](.agents/skills/writing-web-ui/SKILL.md#rules-from-agentsmd)
- **Mobile and shells:** size classes by window width, adapted only in design templates and the
  shell (`design-breakpoint`); shells detected only through `window.capybaraShell`
  (`web-shell-access`); dangerous shell capabilities are confirmed by the shell in UI the page
  cannot draw or click; overlays are design primitives. [writing-web-ui](.agents/skills/writing-web-ui/SKILL.md#rules-from-agentsmd)
- **Runtime and replay:** the conversation event log is the single source of truth; everything the
  model sees goes into the log, and history sent to the model is append-only; new model-visible
  input needs a `DriftReason`. Run the zero-drift fixture tests before and after changing request
  building. [replay-evals](.agents/skills/replay-evals/SKILL.md)
- **Extensions:** each revision runs under its own grant, isolated or full access per reviewed realm
  (never falling back to in-process execution). Both tiers can register policy hooks (fail-closed)
  and model providers; failed isolation refuses activation. Lifecycle changes need no restarts,
  migrations expand then contract, hooks observe or deny, and org calls carry effective config. [writing-extensions](.agents/skills/writing-extensions/SKILL.md#rules-from-agentsmd)
- **Device access (`ctx.deviceAccess`):** only the acting owner may access their own device. Human
  approvals are reply-bound, auto grants stay scoped until mode exit or revocation, and local login
  sets the capability ceiling. Only platform plugins may provide host services, and dependent stops
  are recorded transactionally. [writing-device-providers](.agents/skills/writing-device-providers/SKILL.md)
- **Plugins and the catalog:** downloads verified against recorded integrity and attestations; the
  review binds the revision grant (full access acknowledged per realm); URLs through `net` / `ctx.net`;
  org uploads declarative only; installs ask nothing (`needs_config`); platform components never copied. [writing-plugins](.agents/skills/writing-plugins/SKILL.md#rules-from-agentsmd)
- **Platform tool:** every route is an operation built from its exported schemas or an exclusion
  with a reason (`pnpm check:platform-ops`, `platform-parity.test.ts`); secrets are secure input,
  uploads file references, web decisions handoffs, extension approval a human security consent
  exclusion. Platform and token writes may only narrow org tool policy, profile availability,
  project reach and plugin scope; widening requires the interactive web route and a handoff. [writing-kernel-api](.agents/skills/writing-kernel-api/SKILL.md#rules-from-agentsmd)
- **Tools, sub-agents, web tools, skills:** English descriptions and actionable errors; tool keys
  contain no dots. [writing-tools](.agents/skills/writing-tools/SKILL.md)
- **Model providers:** no retries inside the extension; only `chat`, `embedding` and
  `image_generation` are callable; disabled models are refused; usage captures price and currency. [writing-model-providers](.agents/skills/writing-model-providers/SKILL.md#rules-from-agentsmd)
- **Sandboxes:** bind a sandbox's provider for its lifetime; only verified Docker/E2B brokers isolate
  engine/cloud runs. Enforce per-call `OperationRules` for write roots and network access (private
  hosts require grants, sandbox loopback is open, browser needs a loopback port grant). Review every
  command and outside write, fail closed, kill on abort and never publish the socket proxy on a host
  address. [writing-device-providers](.agents/skills/writing-device-providers/SKILL.md#rules-from-agentsmd)
- **Push:** channels are `push-provider@1` plugins; delivery is the kernel's (an outbox row in the
  event's transaction, one `cap-push-deliver` job per registration, retries only there); a push
  token is sealed at rest and never logged, audited or returned; payloads carry no conversation
  content unless `push.previews` is `titles`, never message text. [mobile app spec §9](docs/superpowers/specs/2026-11-20-mobile-app-design.md)
- **Object storage:** key prefixes are added by the kernel; presigned upload size enforced by the store. [writing-object-store-providers](.agents/skills/writing-object-store-providers/SKILL.md)
- **Connectors:** protocols are connector extensions (`connector@1`); no stdio MCP. [writing-connectors](.agents/skills/writing-connectors/SKILL.md)
- **Channels, login, directory:** ack only after `onEvent` resolves; long connections held only by
  the `gateway` role. A member (`channels.connect`) connects channels to agents they own, changes
  and removes only the connections they made and sees the others without config or secrets,
  unless the org turns `channelsMemberConnect` off (removal stays); the unbound policy, webhook
  inbound and other people's connections stay `channels.manage`; every write re-checks the rules
  under the org lock. [writing-channels](.agents/skills/writing-channels/SKILL.md)
- **Extension UI:** schema views or approved embeds; embed tickets (`cap_emb_`) surface-scoped,
  refused on `/api`. Plugin full pages are forwarded design templates plus component queries
  (`ctx.ui.query`), never embeds. [writing-extension-ui](.agents/skills/writing-extension-ui/SKILL.md)
- **File sharing:** a share is a snapshot; external links need the platform and org switches; shared
  and rendered HTML is served only with the sandbox CSP and the CDN allowlist, never from a
  presigned URL on the app origin. [file-sharing](docs/superpowers/specs/2026-11-18-file-sharing-design.md)
- **Files:** a file belongs to one account and reaches a conversation only by reference; bytes are
  per-org blobs keyed by sha256, shared by files and shares, deleted only by the blob sweep when
  nothing refers to them; a presigned upload only writes a staging key, and finalize copies the
  verified bytes to a kernel-owned blob key. [file library](docs/superpowers/specs/2026-11-27-file-library-design.md)
- **Public API reports:** changing the SDK's public API means `pnpm gen:sdk-api` plus a changeset
  bumping `@capybara-hq/plugin-sdk` (`check:sdk-api`); changing the client package's public API means
  `pnpm gen:plugin-client` plus a changeset bumping `@capybara-hq/plugin-client`
  (`check:plugin-client-api` regenerates its report and the web's copy). A report changed without
  that changeset fails `check:api-changeset`, a PR-only step: locally,
  `pnpm check:api-changeset --base origin/main`.
- **Before 0.1.0:** no real users yet, so change formats, names and APIs directly; don't add
  compatibility layers for pre-release state. Applied migrations still stay immutable.
- **When a rule can be checked automatically, the check is the authority.** Every check has a test
  where a violating fixture makes it fail; a new check is proven red first, and its PR names the
  rule or incident it guards. `AGENTS.md` and skill entrypoints stay within their budgets
  (`check:agent-docs-budget`: put detailed skill topics in `references/<topic>.md`). New production
  files stay ≤ 800 lines, functions ≤ cognitive complexity 25, with zero nested ternaries
  (`check:code-quality`, shrinking baseline for legacy files); `pnpm lint` fails on warnings. [tools/checks/README.md](tools/checks/README.md)

## Common commands

```bash
pnpm install
pnpm lint        # biome check
pnpm typecheck   # tsc -b
pnpm test        # vitest run
pnpm test:unit   # kernel unit tests only, no containers (a few seconds)
pnpm exec vitest run <path>   # a single test: from the repo root, not pnpm --filter <pkg> exec vitest
pnpm check       # custom checks
pnpm dev:kernel  # capybara start, pretty logs, copied to /tmp/capybara-dev-kernel.log
pnpm dev:web     # the web app, output copied to /tmp/capybara-dev-web.log
pnpm wt:new <branch>   # start a task worktree (`pnpm wt:prune` cleans merged ones; `--dry-run` lists,
                       # `--merged-prs` asks GitHub too, `--delete-branches` drops their branches)
pnpm doctor:env  # check your environment
pnpm verify --fast   # the local check before pushing: lint, typecheck, custom checks, CI's PR-only
                     # checks against the local origin/main (English comments, commitlint, applied
                     # migrations and numbers; never fetched, skipped with a warning if missing),
                     # the kernel-unit, tools, design, plugin-client and web tests the diff can
                     # affect (--all-tests: all of them); then the
                     # tests of the files you changed (pnpm exec vitest run <path>). No changeset
                     # warning (pnpm check:api-changeset --base origin/main), no kernel integration
                     # or container tests: CI on the PR runs those and is the gate
pnpm verify      # optional: what CI runs for this branch, locally; full-suite diffs run only the
                 # touched packages' tests (--full: all); heavy (testcontainers)
CAPYBARA_TEST_WORKERS=4 pnpm verify   # cap vitest's workers (unset: half the cores). Runs in
                     # several worktrees take turns; `--no-lock` skips the wait
docker compose -f docker/compose.dev.yaml up -d   # local postgres + valkey
```

## How work is done

- **AI-native delivery.** A maintainer hands over a goal; one coordinator session owns it to merge
  and release, asking only about product direction, security-model trade-offs, irreversible or
  outward actions and scope changes, and rules on the rest (recorded). Larger changes get a spec
  in `docs/superpowers/specs/` with `## AGENTS.md rules touched` (`check:agent-docs`), then a plan;
  task splitting, parallel waves, review by risk, integration, verification, merge and release:
  the [ai-native-delivery](.agents/skills/ai-native-delivery/SKILL.md) skill.
- Changes reach `main` only through pull requests, merged by a maintainer or by the line's
  coordinator on green. Contributors: the `contributing` skill and the
  [org guide](https://github.com/capybara-hq/.github/blob/main/CONTRIBUTING.md).

## Branches and worktrees

- The main checkout's HEAD stays on `main`. All task work happens in a worktree:
  `pnpm wt:new <branch> [--from origin/main] [--no-install]` creates `.worktrees/<dir>`; work
  there; after merge, `pnpm wt:rm <branch>` or `pnpm wt:prune`. The branch name is the first argument.
- `.githooks/` (`core.hooksPath`, plus `.claude/hooks/branch-safety.sh`) enforces it: no commits or
  pushes on `main`, no switching the main checkout to `feat/` `fix/` `docs/` `chore/` `test/` `refactor/`.
- Don't run the dev stack in two worktrees at once: the ports collide.

## CI and checks

- Required statuses: `ci-ok` (aggregates every job in `.github/workflows/ci.yml`) and `issue-linked`.
  A PR need not be up to date with `main` to merge; the full run on `main` is the backstop (a new
  `main` run always finishes; merge queue prepared but off: tools/ci/README.md).
- Open a PR as a draft while it is still changing: drafts run no CI; marking it ready starts the run.
- PRs run what the diff affects; pushes to `main` run everything. The plan is
  `tools/ci/src/affected.ts`, described in [tools/ci/README.md](tools/ci/README.md); keep that page
  and `affected.ts` in sync. Don't describe the plan or the checks in `ci.yml`: every edit to it
  reruns the whole suite.
- A new check states whether it runs in full or by diff on PRs, with the reason in the PR
  description, and goes into [tools/checks/README.md](tools/checks/README.md).
- **Flaky tests get fixed, not hidden behind retries.** Reproduce locally first (inject a delay, or
  `pnpm exec vitest run --maxWorkers=2`), then fix the test's wait condition or the product bug.
- Visual baselines and the design reference set are rendered only by their workflows
  (`visual-update`, `reference-update`); see [writing-web-ui](.agents/skills/writing-web-ui/SKILL.md).
- Releases (npm and images) run from `.github/workflows/release.yml`: [docs/deploy/release.md](docs/deploy/release.md).
  A change that only affects the images needs a changeset on `@capybara-hq/capybara`.

## Logs

When a dev kernel or the web app misbehaves, read `/tmp/capybara-dev-kernel.log` and
`/tmp/capybara-dev-web.log` first (`tail -n 200`, `grep reqId=<id>`, `grep context=<Class>`) before
guessing. Record format, the logger and tracing: [docs/development.md](docs/development.md#logs-and-tracing).

## Live API tests

- Tests that hit real services run only when their `CAPYBARA_TEST_*` env vars are set; each skill
  lists them. Run them after changing request mapping, protocol handling or a vendor SDK.
- Keep keys in a local env file outside the repo, load it only inside the test command, and never
  print, paste or commit it.
- A transient network error (e.g. `ECONNRESET`) is rerun once before it is treated as a bug.

## Commits

Conventional Commits (checked by commitlint), body lines ≤ 100 characters; changes that affect a
published package include a changeset (`pnpm changeset`).
