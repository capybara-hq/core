---
name: writing-extensions
description: 'Use when changing the kernel extension host or extension contract (packages/kernel/src/extensions): defineExtension manifests, permission review and grants, in-process vs isolated trust tiers, deployment and org config with secret(), ctx APIs, extension routes, hooks, no-restart lifecycle, and dual-replica testing.'
---

# Writing extensions

Terms: an **extension** is the executable code (`defineExtension`, `ctx`, the permission manifest, approval); it **provides** or **consumes** **extension points** (versioned contracts such as `channel@1`). A **plugin** is the install and distribution unit (a bundle that may hold one extension, connector templates and skills; see `.agents/skills/writing-plugins`). Each official plugin (in [capybara-hq/plugins](https://github.com/capybara-hq/plugins)) and core's `plugins/model-fake` hold one extension of the same name, so the extension's name is its plugin's name.

This skill covers what core owns: the extension host and its lifecycle (install / enable / upgrade / drain, reconcile, `extension_replica_status`), the permission review and approval, config storage, the `ctx` items and the rules the host and the checks enforce, extension routes, name ownership, bootstrap plugins, the hook dispatcher, and the dual-replica harness and kernel helpers in `@capybara-hq/testing`. The rules below are the contract every extension follows; **writing an extension** (structure, patterns, its tests, publishing, the new-extension checklist) is in [writing-extensions in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-extensions), whose reference implementation is the official [`example-counter`](https://github.com/capybara-hq/plugins/tree/main/plugins/example-counter) plugin (db transaction + queue idempotent job + provide). Author tooling is `capybara-plugin pack | check | sync-versions | release` (`@capybara-hq/plugin-tools`, see `.agents/skills/writing-plugins` "Toolchain"); in core the same code runs as `pnpm pack-plugin`, `pnpm check`, `pnpm sync:plugin-versions` and `pnpm release`.

In core, extensions are exercised by `plugins/model-fake` and by the fake extensions of `@capybara-hq/testing` (`packages/testing/fixtures/extensions/*`, listed in `packages/testing/src/fixtures.ts`) plus the small fixtures under `packages/kernel/test/fixtures/plugins/`. For the kernel side of each extension point see `.agents/skills/writing-model-providers` (`model-provider@2`), `.agents/skills/writing-tools` (`ctx.tools`), `.agents/skills/writing-connectors` (`connector@1`), `.agents/skills/writing-channels` (`channel@1` / `identity-source@1` / `directory@1`), `.agents/skills/writing-device-providers` (`device-provider@2`), `.agents/skills/writing-object-store-providers` and `.agents/skills/writing-extension-ui` (`ctx.ui`).

**The host inside the kernel's Nest application**: `ExtensionHost` (`packages/kernel/src/extensions/host.ts`) is an `@Injectable` provider of `ExtensionsModule`, one per application, like the other extension services (`ExtensionInstalls`, `ExtensionApprovals`, `ExtensionLifecycle`, `OrgExtensionConfigs`, `BootstrapService`, …; conventions in `.agents/skills/writing-kernel-api`). It builds each extension's `ctx` from injected kernel services: `KernelConfigService` for `ctx.config` and the time limits, the resolved extension identity for `ctx.db` on the extension's own schema, Redis for `kv` / `bus` / `queue`, `LockService` for `ctx.lock` (same keys), storage, secrets, `EmbedTokens`. What extensions provide is recorded in `ExtensionRegistry`, the shared provider other services (models, storage, sandbox, channels) read extension points from, so they never depend on the host. `KernelLifecycle` loads the extensions after the bootstrap step and before the role parts start, and stops them in the last stop phase (drain within `extensionHost.drainSeconds`). **Nothing Nest crosses into `ctx`**: no decorator, provider, `@Transactional` or `KernelDb` reaches an extension (it writes `ctx.db.transaction()` itself). Extension queues behind `ctx.queue` stay plain BullMQ queues on the extension's own names (the one exception to the kernel's `kc-queue` rule); like the kernel's own consumers, their workers run only on processes with the `worker` role (`define` only registers the queue elsewhere).

## Rules from AGENTS.md

AGENTS.md keeps one line per rule below and points here; this is the full text a change in this area must keep and a reviewer applies.

- **Extensions:** bootstrap pins and official marketplace revisions pass their source and integrity
  checks before admission. Each extension revision (plugin, version and archive SHA-512) needs its
  own grant. Installed revisions run isolated or with full access in a realm (server, browser,
  device) whose forcing keys the grant covers. Grants come from a person's review, operator
  approval or development auto-approval. Isolated and in-process revisions can register
  policy hooks. Both fail closed. From this release (catalog 14), only a successful
  `undefined` allows the action. A strict `{ deny: string }` denies it with a reason.
  Any other result or a verdict over 16 KiB fails closed. Both tiers can register model providers. Failed isolation refuses activation.
  Lifecycle changes never restart. Migrations
  expand during replica overlap and contract in a later release after old readers and writers are
  fenced and queued work is drained or transferred. Split `ctx.db` pools authenticate directly as
  the resolved extension login, whose kernel-generated password is sealed in PostgreSQL and
  rotated intent first, and are bounded per active instance, with its schema followed by
  `public` in `search_path`. The host closes them with the instance. Never change roles on a shared
  connection. An extension without a ready login stays off. The isolated child never
  holds a database password: the gate authenticates for it with per-connection lane tokens.
  Bootstrap plugins are pinned in `packages/kernel/bootstrap.json`
  (required ones are `builtin`; `builtin: true` entries are builtin but imported after the
  extensions load and may fail without stopping the start; the required / builtin set is exactly
  object-store-s3, skills-core and file-preview (`check:bootstrap`); the rest optional preinstalls,
  off in every org until switched on unless the entry sets `scope: "all"`; a deployment may add
  pinned entries through `bootstrap.extraManifest`, merged, never overriding);
  `device-provider@2` is a `multi`, brokered, org-scoped point (several providers side by side; the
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

## Hard constraints (read this first)

| Rule | Check | Rule id |
|---|---|---|
| May only import `@capybara-hq/plugin-sdk`, `zod` and other third-party npm packages; **may not** import `@capybara-hq/kernel` or files outside the extension directory. Tests may use the devDependency `@capybara-hq/testing` | `pnpm check:deps` | `plugin-imports-kernel`, `plugin-imports-outside` |
| Must not use `setTimeout` / `setInterval` / `setImmediate` / `node:timers` (exempt: browser-only client modules, the files `src/client.ts[x]` reaches through relative or `#` imports that the esbuild server bundle of `src/index.ts` does not hold, and the files under the plugin-root `ui/` and `ui-src/` that the bundle does not reach; when that build fails nothing is exempt) | `pnpm check:extension-state` | `plugin-timer` |
| No top-level `let` / `var` / `new Map/Set/WeakMap/WeakSet` / array literals at module level (the same exemptions as for timers) | `pnpm check:extension-state` | `plugin-module-state` |
| `ctx.secrets` / `ctx.storage` / `ctx.models` / `ctx.http.registerRouter` / `ctx.tools.register` / `ctx.ui.view` / `ctx.ui.action` / `ctx.setup.check` used in `setup(ctx)` must be declared in the manifest | `pnpm check:extension-permissions` | `perm-secrets`, `perm-storage`, `perm-models`, `perm-http`, `perm-tools`, `perm-extension-point`, `perm-ui`, `perm-setup-check`, `perm-reserved` (access that cannot be confirmed) |
| `ctx.kv` writes must carry `ttlSeconds` (enforced at the type level) | `pnpm typecheck` | — |
| Queue names and job ids contain no `:` (a BullMQ limit) | Runtime: `ctx.queue.define` / `add` throw `TypeError` directly | — |

In core `pnpm check` runs them all at once on `plugins/model-fake` and the fake extensions; outside core `capybara-plugin check` runs the same code.

### Why timers and module-level state are banned

Production runs multiple replicas, and the writer and the reader may not be in the same process. An in-process Map / timer exists only in the process that created it: other replicas cannot read it or stop it. A single-process dev setup cannot expose this, so avoid it while writing the code.

| What you want | Not this | This |
|---|---|---|
| Share state across requests | A module-level `Map` | Durable data in `ctx.db`; temporary / expiring state in `ctx.kv` (with TTL) |
| Delayed / periodic work | `setTimeout` / `setInterval` | `ctx.queue.add(name, data, { delayMs })` |
| An abortable wait within a single request (backoff, streaming interval, timeout) | A Promise wrapping `setTimeout` | `AbortSignal.timeout(ms)`, listened to together with the caller's `signal` (see `defaultSleep` in `plugins/model-fake`) |
| Notify other replicas | In-process events / callback tables | `ctx.bus.publish` / `subscribe` |
| "Whoever opens closes" pairing | The opener holds a handle in memory | The opener expires itself (TTL) + the closer broadcasts |

`AbortSignal.timeout(ms)` is only for waits **within this request** that end when the request ends: it schedules no work outside the request. Any need of the form "do something after a while / at intervals", however short, goes through `ctx.queue` (`delayMs`), because when the time comes another replica may be the one handling it, and the originating process may be gone.

Only truly read-only constants (such as regex tables or fixed lookup tables) are exempt: write `// capybara:allow-module-state <reason>` at the **end of the same line** as the declaration or on the **line immediately above**; the reason cannot be empty (an empty reason still reports `plugin-module-state`).

## References

Read the reference file matching the area you are changing:

| Reference | When to open |
|---|---|
| [references/trust-and-permissions.md](references/trust-and-permissions.md) | Trust tiers (in-process vs isolated Linux child), isolated model providers, permission review, grants, revocation, and approval CLI/API |
| [references/manifest.md](references/manifest.md) | `defineExtension` manifest fields, permission declarations, extension point provides/consumes, and validation rules |
| [references/config-and-secrets.md](references/config-and-secrets.md) | Deployment vs org config layering, effective config, `needsConfig`, and `secret()` field storage |
| [references/ctx-and-extension-points.md](references/ctx-and-extension-points.md) | Choosing each `ctx` item (`db`, `kv`, `bus`, `queue`, `lock`, `net`, `storage`, scoped secrets, triggers, inbox), extension point summaries, UI, `ctx.setup.check`, and idempotent counters |
| [references/routes.md](references/routes.md) | Extension route matching, auth, rate limits, and isolation rules for `ctx.http.registerRouter` |
| [references/hooks.md](references/hooks.md) | Hook dispatcher (`ctx.hooks`), observe vs policy hooks, fail-closed semantics, `policyHooks`, and `usage.report` |
| [references/packages-and-lifecycle.md](references/packages-and-lifecycle.md) | Extension packages (npm-pack tgz), no-restart install/enable/upgrade/drain/uninstall lifecycle, migrations, bootstrap, and name ownership |
| [references/testing.md](references/testing.md) | Dual-replica test template and kernel test helpers in `@capybara-hq/testing` |

## Changing the host or the contract

1. A change to the SDK's public API regenerates `packages/plugin-sdk/api/plugin-sdk.api.md` (`pnpm gen:sdk-api`) and adds a changeset bumping `@capybara-hq/plugin-sdk` (`check:sdk-api`, `check:api-changeset`).
2. Cover the kernel side on a fake extension (add one under `packages/testing/fixtures/extensions/` when no fake has the shape, and list it in `packages/testing/src/fixtures.ts`), including a dual-replica case when state crosses requests.
3. When the change alters what extensions receive or must do, check the official plugins in capybara-hq/plugins against it (their tests use `@capybara-hq/testing` and model-fake from npm) and update the plugins repository's author skill.
4. `pnpm lint && pnpm typecheck && pnpm check && pnpm test`; changes that affect a release get a changeset (`pnpm changeset`).
