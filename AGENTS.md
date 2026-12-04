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
| `docker/` | Compose files, Dockerfiles, sandbox proxy config, smoke tests |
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

Every edge and the reason for it: [docs/architecture.md](docs/architecture.md). Only the plugin/SDK
boundary and the `device` edge are checked automatically (`pnpm check:deps`); the rest relies on review.

## Multi-replica discipline (production runs multiple replicas)

- `ctx` provides no timers and no in-process shared objects; periodic and delayed work goes through
  queues. Every `ctx.kv` write has a TTL.
- Every query on a kernel table with `org_id` runs under an org scope, set only at entry points (org
  guard, `runJob`, run claims, gateway events), or inside `asPlatform(reason)` for deployment-wide work
  (a `// org-filter: deployment-wide …` marker sits in one: `check:org-filter`); the kernel pool puts
  the scope on each connection for the RLS policies (`db.rls`), and split extension pools use the
  same scoped dialect.
- State whose writer and reader may be in different requests or processes never lives in process
  memory (no in-process Maps, timers, local events); use Redis / PG.
- BullMQ queue names and job ids contain no `:`. One-off and delayed work is a BullMQ job with a
  deterministic id.
- Periodic kernel jobs are `@LockedCron` / `@LockedInterval` (once per tick across replicas), and
  they and every queue consumer are provided only under `WorkerModule`.
- Writes run in `@Transactional()` methods. Work that must follow the commit is an outbox row
  written in the same transaction (`OutboxService.add`); `afterCommit` is only for hints whose loss
  is harmless (bus publishes for SSE, cache evictions). An external call whose effect must match a
  record writes its intent first. Distributed locks are `LockService` / `@WithLock`, never taken
  inside a transaction.
- Extension writes owe kernel effects through the extension's own `ctx.db` transaction:
  `ctx.outbox.add`, `ctx.triggers.emit` and `ctx.inbox.post` take an idempotency key and
  accept that transaction. The kernel relay consumes the committed handoff using separate
  kernel transactions.

Details (the outbox, tick gates, lock loss, `XactLock`, sub-agent waits, sandbox leases): the
[writing-kernel-api](.agents/skills/writing-kernel-api/SKILL.md) skill and the area skills.

## Rules by area

Each line is the rule you must not miss; the skill has the rest.

- **Language:** English for docs, code comments, identifiers and commit messages. When you touch a
  file, write new comments in English and translate the comments and test titles you edit (no bulk
  translation; `pnpm check:english-comments --base <ref>` checks the comment lines you add).
  Model-facing text is always English; UI text goes through i18n (zh and en); the zh UI says 平台 /
  超级管理员 / 智能体, never 企业 or the Latin word `agent` (`pnpm check:i18n`).
- **Tests:** unit tests need no database or app; integration tests use one app per file;
  dual-replica tests live in the `container` project; no fixed sleeps, no per-test timeouts; a new
  unit or container test joins its checked-in list in the same change (integration is the default).
  [test-portfolio](docs/superpowers/specs/2026-11-14-test-portfolio-design.md)
- **Migrations:** plain SQL `NNNN_<snake_desc>.sql`, `IF [NOT] EXISTS`, applied files are immutable,
  kernel schema `capybara`, extension schema `plugin_<name>`; a kernel table with `org_id` ships its
  RLS policy (`org_scope` through `rls_admits(org_id)`) and enables and forces RLS in the same
  migration (`check:org-filter` and the schema drift test). Plugin RLS activation follows the
  two-org enforce tests. With `db.extensionsUrl` set, each plugin schema and its journal belong
  to its dedicated extension login. Only the one-shot operator provisions roles and transfers
  schema ownership. The one-shot migrator validates and transfers existing schema ownership
  under the schema migration lock. Split extension migrations provide a schema-local `rls_admits`.
  [writing-migrations](.agents/skills/writing-migrations/SKILL.md)
- **Config:** env prefix `CAPYBARA_`, nesting with `__`, env wins. Database URLs are secret and
  non-hot. `db.url` is the runtime connection, `db.migrationUrl` is passed only to the one-shot
  core migrator, and `db.extensionsUrl` is the shared extension login. Serving and administrative
  processes with split roles verify the migration journal read-only before using the runtime URL.
  Extension deployment config may
  also live in PG (env > file / Nacos > PG > default); invalid extension config never fails startup.
  Deployment fields are org-overridable by default; `platformOnly(schema)` (`x-platform-only`) marks
  a field or the whole schema platform-only (hidden from orgs); there is no `config.org`: orgs
  follow the platform until they save a copy of the overridable fields, and every org-bound
  extension call carries the effective config for the org.
  [adding-config](.agents/skills/adding-config/SKILL.md)
- **Kernel:** standard Nest: `@Injectable` providers, one module each, explicit `@Inject` on every
  constructor parameter, config through `KernelConfigService`, DTOs via `createZodDto`
  (`pnpm check:kernel-conventions`). [writing-kernel-api](.agents/skills/writing-kernel-api/SKILL.md)
- **Web UI:** page = template + design components; apps/web writes no styles; every read is a
  TanStack Query `defineQuery`, every write `useAppMutation`; thin server `page.tsx` + client
  `view.tsx`; pages never read the size class (`web-ui-size-branch`); a structure that differs per
  class lives in a design template or component through `ClassForms`; one box is enough: never a
  box inside a box (`web-ui-box-in-box` and the jsdom guard `findNestedBoxes`, both in
  [tools/checks/README.md](tools/checks/README.md)); form sections stand in two columns only
  when the page has three or more, which the template decides from its count (no page prop;
  sections are siblings, `assertSectionGroups` throws in dev and tests otherwise)
  (`pnpm check:web-ui`); a DataTable that reads more than one page passes `paging` (Pagination
  from 600 up, infinite scroll below), never load-more, and its page and filters live in the URL;
  object lists and feeds keep load-more (`web-ui-load-more`, `web-ui-table-load-more`); inbox,
  request and capability queries also refresh from the account invalidation stream
  (`useInvalidationStream`, one per browser per org); they stay `live` as the fallback; the new
  conversation is the workspace home at `/` (the setup layout while the org is not ready; `/chat`
  redirects there permanently with its query, maintainer decision 2026-11-07), a conversation is
  `/chat/<id>`; Plugins management (`/plugins/**`) is org admin only, gated in the view and in the
  route-table prefetch, and `/admin/plugins/**` (the Extension tab holds an extension's deployment
  state, permissions and config) super admin only the same way; the platform nav has four groups.
  [writing-web-ui](.agents/skills/writing-web-ui/SKILL.md)
- **Mobile and shells:** layout follows size classes by window width only (compact < 600, medium
  600–840, expanded ≥ 841), adapted in design templates and the shell, never in pages
  (`design-breakpoint`); control sizes take the mobile sizes at compact whatever the pointer, or
  on a touch device at any width (one `MOBILE_SIZE_QUERY` in the design tokens, no separate mobile
  components); a control with text pads wider than it is tall; native shells are detected only
  through `window.capybaraShell` capabilities, never the user agent (`web-shell-access`);
  dangerous shell capabilities are confirmed by the shell in UI the page cannot draw or click
  (desktop: a shell-owned window); pages never call `useNative()`; overlays are design
  primitives (`web-ui-overlay-primitive`).
  [mobile layout](docs/superpowers/specs/2026-11-19-mobile-layout-design.md)
- **Runtime and replay:** the conversation event log is the single source of truth; everything the
  model sees goes into the log, and history sent to the model is append-only; new model-visible
  input needs a `DriftReason`. Run the zero-drift fixture tests before and after changing request
  building. [replay-evals](.agents/skills/replay-evals/SKILL.md)
- **Extensions:** exact SHA-512 bootstrap pins and verified official marketplace revisions run
  in-process. Third-party code runs in the supervised Linux isolation tier with a dedicated database
  login and private RPC. Approval is governance. Only the trusted tier can register policy hooks or
  model providers. Failed isolation refuses activation. Lifecycle changes never restart. Migrations
  expand during replica overlap and contract in a later release after old readers and writers are
  fenced and queued work is drained or transferred. Split `ctx.db` pools authenticate directly as
  the resolved extension login and are bounded per active instance, with its schema followed by
  `public` in `search_path`. The host closes them with the instance. Never change roles on a shared
  connection.
  Bootstrap plugins are pinned in `packages/kernel/bootstrap.json`
  (required ones are `builtin`; `builtin: true` entries are builtin but imported after the
  extensions load and may fail without stopping the start; the required / builtin set is exactly
  object-store-s3, skills-core and file-preview (`check:bootstrap`); the rest optional preinstalls,
  off in every org until switched on unless the entry sets `scope: "all"`; a deployment may add
  pinned entries through `bootstrap.extraManifest`, merged, never overriding);
  `device-provider@1` is a `multi`, brokered, org-scoped point (several providers side by side; the
  resolver refuses unknown point names); the dial-in channel is a kernel service on `ctx`
  (`ctx.dialIn`, `ctx.devices`) for providers that declare `permissions.dialIn` and implement
  `DeviceProvider.dialIn` (the kernel has no device location of its own; local devices are the
  `device-local` plugin's), its long connections held only by the `gateway` role;
  `ctx.triggers` emits events about an extension's subjects: an emitted event's cause and chain
  depth are the kernel's, and an emit from a queue job carries a `causeOf` handle made in the tool
  call; `trigger-source@1` is a `multi`, brokered, org-scoped point; `ctx.inbox` items are personal
  and a plugin's links stay under `/p/<plugin>/`; a directed event runs only through the person's
  acceptance rule (`auto`, `confirm`, `off`), never a person-made automation;
  hooks observe or deny, never rewrite; every kernel model call fires `model.request`, an
  extension's `ctx.models.embed` too (`purpose: "embedding"`, no conversation fields) and
  `ctx.models.generateImage` (`purpose: "image"`), and policy hooks fail closed. An extension
  call made for an org carries `config`, the effective config (platform deployment config plus
  the org's copy of overridable fields: never an overridable platform secret, hidden secrets
  stay); an overridable URL is fetched through `configUrlFetch` / `ctx.net` (`plugin-org-url-net`),
  and an extension whose entries are not org-bound marks its config platform-only
  (`plugin-config-unbound`); an org whose effective config is invalid gets no call
  (`needsConfig`); the org tool policy applies to builtin, connector and extension tools and sub-agent dispatch. A setup check
  (`ctx.setup.check`, declared in `permissions.setupChecks`) never writes and never returns a secret; it never gets an OAuth
  client secret or a member's token.
  [writing-extensions](.agents/skills/writing-extensions/SKILL.md)
- **Device access (`ctx.deviceAccess`):** only the conversation's owner on their own personal
  device; a device service launch passes the command review as it runs and fails closed; a loopback
  grant is per conversation and per port, owner-only, and expires with the conversation or after 24
  hours. Viewer tickets are single use. Remote site actions use the owner's device and a declared
  `permissions.deviceAccess.siteAccess` capability. The kernel binds a one-time approval to the
  exact action, canonical origin and tool call. Explicit web approval may remember one action for
  that origin and root conversation for up to 24 hours. Unattended runs never use these approvals
  or grants. A viewer stream starts with the kernel's viewer context message (the
  ticket's conversation and its root), never one from the panel; stream frames never pass through
  Redis or PG; a deleted conversation is refused, and only the kernel's conversation-deleted
  notice (owed in the deleting transaction, kept owed until the device's services ack it or the
  restore window passes) reaches its device. Host services (`DeviceServiceSpec.host`, listed in
  `permissions.deviceAccess.hostServices`) run unsandboxed, only for platform plugins (an
  org-owned one is refused at import and at admission), only on the owner's own personal machine,
  under the host gate (outside-sandbox work allowed for the device and project reach `machine`
  under the platform and org caps: `host_gate_closed` otherwise) and
  after the owner's on-machine consent to the exact files digest
  (`capybara-device services allow <ext>.<service>`), never the command review; each new process
  is audited `device.host_service.started`; only the host methods reach them (the ordinary
  service path refuses host specs and names); a tool handler passes `{ call, deviceId }` and acts
  for the conversation's owner (`not_owner` for anyone else), unattended runs included (they rest
  on the consent); before a conversation exists a page action or query passes the kernel-issued
  person handle (`DevicePersonScope`), never one built by the extension; where one runs is state
  (`device_host_services`, intent first); switching the plugin off, the gate closing (a reach
  cap below `machine`, outside-sandbox work off), the device's deletion, its person's removal
  and their account's disabling owe its stop in the same transaction until the machine confirms
  it, also after a reconnect (a sweep owes it again while the machine stays connected); only a
  deleted device's stop is settled unconfirmed, because `capybara-device` stops every host
  service on each terminal end (4003, 401, replaced, a new login, stop, drain, SIGTERM / SIGINT)
  and keeps them only across a network loss; host services never get the conversation-deleted
  notice.
  [browser use spec](docs/superpowers/specs/2026-11-23-browser-use-design.md),
  [local agents spec](docs/superpowers/specs/2026-12-01-local-agents-design.md)
- **Plugins and the catalog:** plugin tgz with `.capybara-plugin/plugin.json`; downloads always
  verified against recorded integrity. Official bootstrap pins and marketplace imports and upgrades
  require verified npm publish and workflow attestations against the bundled trust root by default. Only
  a super admin can choose audited pin-only admission for the official marketplace. Bootstrap
  startup checks the reviewed SHA-512; every admin-supplied URL goes through
  `packages/kernel/src/net` (and a URL a person supplies to a plugin, an overridable config URL included, through `ctx.net`). A
  platform item's scope (`all` / `optional` / `named`; an org admin may switch `all` off too,
  only built-in items are fixed) decides where it
  is on. Org uploads accept declarative packages only. A super admin imports packages with
  extensions or browser client code as platform plugins. Install, upgrade and enable collect no input: every connector template that is on becomes a
  connector in the org, one that needs an org credential or OAuth client waits as `needs_config`
  (待配置) until an admin configures it on the connectors page; a `needs_config` connector is never
  called. An org's plugin switch installs and uninstalls (the only org switch that uninstalls); a
  component's switch, the extension's included, starts or stops that component only and keeps the
  plugin installed. A platform item's skills, agent templates and connector templates are platform components, one version per
  deployment, never copied into orgs; an org-owned item reaches another org only through the share
  gate (`owner_org_id IS NULL OR shareable`). An agent template describes a whole agent: any member
  creates a private copy from it (a missing connector becomes a pending entry, a setup request goes
  to the org admins), org admins save agents as org templates; spec §15 of
  `docs/superpowers/specs/2026-11-05-plugin-component-management-design.md`. [writing-plugins](.agents/skills/writing-plugins/SKILL.md)
- **Platform tool:** add a route = a Platform operation built from the route's exported schemas, or
  an exclusion with a reason (never `later`); change a route's input = change the shared schema (the
  parity test fails on drift); remove a route = its operation and exclusion go with it. Operations
  call the controllers' services, never new logic (`pnpm check:platform-ops`, `platform-parity.test.ts`).
  A secret an operation needs is a person field entered in a secure input request, never a param
  (`platform-op-secret-param`); "it is an upload" is no reason to exclude a route, a file reaches an
  operation as a file reference (`platform-op-upload`), and an operation that sends the person to
  confirm, review or decide on the web returns a handoff link card or states `noHandoff`
  (`platform-op-handoff`); an operation that changes a person's own consent declares `personOnly`
  (always the person's ask, refused unattended).
  Platform and token writes may only narrow org tool policy, profile availability and project
  reach. Widening requires the interactive web route and a handoff to its settings page.
  [writing-kernel-api](.agents/skills/writing-kernel-api/SKILL.md)
- **Tools, sub-agents, web tools, skills:** English descriptions and actionable errors; tool keys
  contain no dots. [writing-tools](.agents/skills/writing-tools/SKILL.md)
- **Model providers:** no retries inside the extension; media limits and placeholders are the
  kernel's. A model has a kind (`ModelInfo.kind`, absent = `chat`); only `chat` (`stream`),
  `embedding` (`embed`) and `image_generation` (`generateImage`) are callable, other kinds are
  list-only. Models are enabled by default and disabled on demand by the platform and per org (the
  kernel refuses a disabled model for agents, purposes and `ctx.models`); calls made for an org
  carry `{ orgId, config }`. Extensions embed through `ctx.models.embed` (needs
  `permissions.models`, an org where the extension is enabled; recorded in `model_usage`,
  delivered by `usage.report` with purpose `embedding`; `generateImage` likewise, purpose
  `image`). Capture the price and currency when writing `model_usage` or a conversation
  `usage` event. Historical reports use these snapshots. Missing snapshots mean unknown cost.
  [writing-model-providers](.agents/skills/writing-model-providers/SKILL.md)
- **Sandboxes:** work happens in devices (one instance + a file system kept until the device is
  deleted); a device is made on a chosen device provider (`device-provider@1`) and stays bound to
  it for life, with no demotion: a provider that is not loaded or not on in the org makes the device
  unavailable and changes nothing. The provider decides how operations are confined and reports it
  (`report`); writes stay in the project and workspace (an operation scope names the project root
  and write roots, reads are the provider's rule); the network (the open public internet, or an
  allowlist) is one kernel setting per device under the org and platform ceilings, and every
  provider enforces allowlists; private ranges, metadata and host services stay closed, except a loopback port granted to a device
  service for one conversation (`loopback-port`, decided like an outside-sandbox escalation and
  bounded by the device's outside-sandbox setting); minimal
  environment. The org can narrow the platform's allowed permission profiles and project reach.
  Restricted project reach also closes outside-sandbox and dependent loopback access. A profile
  chooses who approves ordinary approvals addressed to the person (person, review model, nobody).
  Fixed org asks require one-time human approval, and the profile never decides another role's
  approval or secure input;
  running outside the sandbox is a per-call escalation bounded by the device's outside-sandbox
  setting; every command and every write outside the workspace passes the command review, a kernel
  step that fails closed (a host service launch is admitted by the gate and the consent digest
  instead, audited; a local agent's own commands are its own permission mode's); abort must kill
  the command; locking, suspension, destruction and the per-provider sweeps are the kernel's;
  suspension covers sandboxed work, not host services; never publish the socket proxy on a host
  address.
  [writing-device-providers](.agents/skills/writing-device-providers/SKILL.md)
- **Push:** channels are `push-provider@1` plugins; delivery is the kernel's (an outbox row in the
  event's transaction, one `cap-push-deliver` job per registration, retries only there); a push
  token is sealed at rest and never logged, audited or returned; payloads carry no conversation
  content unless `push.previews` is `titles`, never message text. [mobile app spec §9]
- **Object storage:** key prefixes are added by the kernel; presigned upload size enforced by the
  store. [writing-object-store-providers](.agents/skills/writing-object-store-providers/SKILL.md)
- **Connectors:** protocols are connector extensions (`connector@1`); no stdio MCP.
  [writing-connectors](.agents/skills/writing-connectors/SKILL.md)
- **Channels, login, directory:** ack only after `onEvent` resolves; long connections held only by
  the `gateway` role. [writing-channels](.agents/skills/writing-channels/SKILL.md)
- **Extension UI:** schema views or approved embeds; embed tokens never valid for `/api`. Plugin full
  pages are forwarded design templates plus component queries (`ctx.ui.query`), never embeds.
  [writing-extension-ui](.agents/skills/writing-extension-ui/SKILL.md)
- **File sharing:** a share is a snapshot; external links need the platform and org switches;
  shared and rendered HTML is served only with the sandbox CSP and the CDN allowlist, never from a
  presigned URL on the app origin.
  [file-sharing](docs/superpowers/specs/2026-11-18-file-sharing-design.md)
- **Files:** a file belongs to one account and reaches a conversation only by reference; bytes are
  per-org blobs keyed by sha256, shared by files and shares, deleted only by the blob sweep when
  nothing refers to them; a presigned upload only writes a staging key, and finalize copies the
  verified bytes to a kernel-owned blob key.
  [file library](docs/superpowers/specs/2026-11-27-file-library-design.md)
- **Public API reports:** changing the SDK's public API means `pnpm gen:sdk-api` plus a changeset
  bumping `@capybara-hq/plugin-sdk` (`check:sdk-api`); changing the client package's public API means
  `pnpm gen:plugin-client` plus a changeset bumping `@capybara-hq/plugin-client`
  (`check:plugin-client-api` regenerates its report and the web's copy). A report changed without
  that changeset fails `check:api-changeset`, a PR-only step: locally,
  `pnpm check:api-changeset --base origin/main`.
- **Before 0.1.0:** no real users yet, so change formats, names and APIs directly; don't add
  compatibility layers for pre-release state. Applied migrations still stay immutable.
- **When a rule can be checked automatically, the check is the authority.** Every check has a test
  where a violating fixture makes it fail; a new check is proven red first.
  [tools/checks/README.md](tools/checks/README.md)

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
pnpm wt:new <branch>   # start a task worktree
pnpm doctor:env  # check your environment
pnpm verify --fast   # the local check before pushing: lint, typecheck, custom checks, CI's PR-only
                     # checks against the local origin/main (English comments, commitlint, applied
                     # migrations and numbers; never fetched, skipped with a warning if missing),
                     # kernel-unit, tools, design, plugin-client and web tests, ~70 s; then the
                     # tests of the files you changed (pnpm exec vitest run <path>). No changeset
                     # warning (pnpm check:api-changeset --base origin/main), no kernel integration
                     # or container tests: CI on the PR runs those and is the gate
pnpm verify      # optional: what CI runs for this branch, locally; full-suite diffs run only the
                 # touched packages' tests (--full: all); heavy (testcontainers, a worker per core)
CAPYBARA_TEST_WORKERS=4 pnpm verify   # cap vitest's workers to keep the machine usable (unset: one per core)
docker compose -f docker/compose.dev.yaml up -d   # local postgres + valkey
```

## How work is done

- **Design before code for larger changes.** A new feature, a cross-package change, a new contract
  or a behavior change starts with a design doc in `docs/superpowers/specs/`, reviewed by a
  maintainer, with a section `## AGENTS.md rules touched` (`check:agent-docs`); then a plan in
  `docs/superpowers/plans/`, also reviewed; then implementation. Small fixes skip this.
- **Executing a plan with subagents:** plan the execution before the first dispatch (waves of tasks
  with disjoint files in parallel, batched review and fixes per wave, trust-boundary / migration /
  multi-replica / cross-tenant tasks reviewed alone on the most capable model): the
  `wave-planned-subagent-development` skill, a layer on superpowers' subagent-driven-development.
- Changes reach `main` only through pull requests; a maintainer merges. The workflow is in the
  `contributing` skill and the [org guide](https://github.com/capybara-hq/.github/blob/main/CONTRIBUTING.md).

## Branches and worktrees

- The main checkout's HEAD stays on `main`. All task work happens in a worktree:
  `pnpm wt:new <branch> [--from origin/main] [--no-install]` creates `.claude/worktrees/<dir>`; work
  there; after merge, `pnpm wt:rm <branch>`. The branch name is the first argument.
- `.claude/hooks/branch-safety.sh` enforces it: no pushes to `main`, no switching the main checkout
  to `feat/` `fix/` `docs/` `chore/` `test/` `refactor/` branches.
- Don't run the dev stack in two worktrees at once: the ports collide.

## CI and checks

- Required statuses: `ci-ok` (aggregates every job in `.github/workflows/ci.yml`) and `issue-linked`.
  A PR need not be up to date with `main` to merge; the full run on `main` is the backstop (a new
  merge cancels the older `main` run; merge queue prepared but off: tools/ci/README.md).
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
