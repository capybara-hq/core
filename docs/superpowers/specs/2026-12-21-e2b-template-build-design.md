# E2B template build from the config page

Issue: #2481. Line: #2312 (E2B production transport). Status: proposed.

## 1. Goal

Today an operator who enables E2B devices runs `docs/deploy/e2b-template/build.py` by hand with
the E2B API key, picks an alias, and copies it into `device-e2b`'s `template` field. This spec
makes that a product feature:

- After the super admin saves the E2B API key, the `device-e2b` platform tab shows a
  **Sandbox template** section: its state (not built, building, ready, outdated, manual, failed),
  the alias, the Capybara release it was built for, and a **Build template** button.
- A build runs in the background (a few minutes). When it is ready, the kernel fills
  `template` itself.
- A kernel upgrade that changes the pinned sandbox recipe marks the template **outdated**; one
  click rebuilds it. Existing devices keep running on the template they were created from.

Non-goals:
- No automatic build on saving the key. The super admin clicks; a build spends the
  deployment's E2B account.
- No deleting templates (E2B templates stay, as with the manual flow).
- No org-level templates; `device-e2b` is platform-only.
- The manual `build.py` path stays for deployments whose `template` comes from startup config.

This reverses ruling **N8** of the transport spec (`2026-12-19-e2b-production-transport-design.md`
§4.3, "the kernel builds no templates"). N8 was a scope cut in revision 2, not a security ruling;
the maintainer asked for the feature on 2026-12-21.

## 2. Security model (unchanged principles from #2312)

1. **Only the kernel holds the key.** The build runs in the kernel. The `device-e2b` plugin
   process never sees the API key, the build request or its replies; the plugin is unchanged.
2. **The recipe is the kernel's, per release.** The sandbox image digest, the hardening step
   source, CPU and memory are constants shipped in the kernel (§3). Nothing in the UI, the API,
   config or the plugin can change them. The API takes no parameters beyond "build".
3. **Runtime stays the authority.** Every sandbox create still runs settle → harden → version:
   the in-VM supervisor refuses any setid file outside its allowlist
   (`device-docker/image/cap/supervisor`, `SETUID_ALLOWLIST`) and the agent tree must equal
   `AGENT_DIGEST`. A template that slipped through a bad build is refused at first use, never
   trusted because the kernel built it.
4. **Fail closed.** Any unexpected E2B answer (alias taken, extra builds, public template,
   unknown status) ends the build `failed` with a named code and never writes `template`.
5. **Super admin only**, attributed to the clicking account, audited.

## 3. The pinned recipe

New kernel module `packages/kernel/src/sandbox/e2b-template/`:

- `recipe.ts`: `E2B_SANDBOX_IMAGE` (`ghcr.io/capybara-hq/capybara-sandbox@sha256:…`), `CPU = 1`,
  `MEMORY_MB = 2048`, the step source, and `E2B_RECIPE_DIGEST = sha256(canonical JSON of image,
  step sha256, cpu, memory)`.
- `step.py` moves here from `docs/deploy/e2b-template/` (its tests move with it). The kernel
  embeds its bytes at build time; a unit test pins its sha256 inside the recipe digest.
- `docs/deploy/e2b-template/build.py` stays for the manual path but reads the image and step from
  the kernel module's files; a test fails if they drift.
- `docs/deploy/release.md`: pinning the sandbox image for a release updates `recipe.ts` next to
  `AGENT_DIGEST`, and the E2B live suite runs against a kernel-built template.

## 4. State

New deployment-wide table `device_e2b_template_builds` (no `org_id`, so no RLS policy, and no grant to any extension login, like
`device_engine_pairings`/0292):

| column | meaning |
|---|---|
| `id uuid` | the build; also the E2B `Idempotency-Key` |
| `alias text` | `capybara-<recipe12>-<n>`; `n` increments per attempt for that recipe |
| `recipe_digest text` | `E2B_RECIPE_DIGEST` when requested |
| `endpoint_digest text` | the reviewed `(apiOrigin, domain)` pin at request time |
| `phase text` | `requested`, `submitted`, `building`, `ready`, `applied`, `failed` |
| `template_id`, `build_id text` | from E2B, written as soon as known |
| `failure text` | a code from §6, never a provider body |
| `requested_by uuid` | the super admin |
| `created_at`, `updated_at`, `deadline_at` | `deadline_at = created_at + 20 min` |

- A partial unique index allows **one** build in `requested`/`submitted`/`building` per
  deployment. A second click while one runs returns the running build.
- `UNIQUE (alias)`.

Derived states shown in the UI (`GET`, §7):

- **not built:** `template` is empty and no `ready`/`applied` row exists.
- **building:** an active row.
- **ready:** `template` equals an `applied` row's alias whose `recipe_digest` is current.
- **outdated:** `template` equals an `applied` row's alias with an older `recipe_digest`.
- **manual:** `template` is set but matches no row. Built by hand; the kernel can't vouch for its
  recipe. The button offers to build a kernel template.
- **failed:** the newest row failed and nothing newer is ready; the failure code is shown.
- **unavailable:** the button is disabled with a reason: `apiKey`, `apiUrl`, `domain` or `template`
  set from startup config (the kernel can't write `template`, and can't be sure the key it holds
  is the one the operator means), `device-e2b` not installed or its grant not approved.

## 5. The build job

Request (`POST`, §7), in one `@Transactional()`:
1. Check the unavailable reasons, re-read the reviewed config (`reviewedE2bConfig`) and the
   endpoint pin.
2. Insert the row (`requested`) and an outbox row for job `e2b-template-build` on
   `cap-kernel-maintenance`, jobId `e2b-template-build-<id>`.
3. Audit `extension.e2b_template_build_requested` (alias, recipe digest; no key).

The job (`runJob(..., { platform: "e2b template build" })`) is a step machine over the row. Each
run does one step, records the result, and re-enqueues itself as a delayed job with a deterministic
id (`e2b-template-build-<id>-<step>-<attempt>`). No sleeping in-process, no timers.

| step | E2B call (via the kernel sender, §5.1) | check |
|---|---|---|
| alias free | `GET /templates/aliases/{alias}` | 404, else `alias_taken` |
| inventory | `GET /v2/templates` (paginated) | recorded in the step's job data |
| create | `POST /v3/templates` `{name, cpuCount, memoryMB}`, `Idempotency-Key: <id>` | a new private `templateID` not in the inventory, plus a `buildID`; row → `submitted` |
| exact build | `GET /templates/{templateID}/builds` | exactly `{buildID}`, else `concurrent_build` |
| alias re-check | `GET /templates/aliases/{alias}` | `public: false`, same id, else `alias_mismatch` |
| start | `POST /v2/templates/{templateID}/builds/{buildID}` `{fromImage, steps: [RUN step, root, force]}` | 202; row → `building` |
| poll | `GET …/builds/{buildID}/status?logsOffset=N`, every 3 s | `ready` → alias re-check → row `ready`; `waiting`/`building` → poll again; anything else → `build_failed` |
| apply | §5.2 | row `applied` |

- **Crash or lost reply:** intent first. The row exists before the create call. A rerun of
  `create` sends the same `Idempotency-Key`. If E2B no longer honours it, the alias lookup either
  finds our alias (adopt it only if it is private and has exactly one build, else
  `alias_mismatch`), or finds it free and creates again.
- **Deadline:** past `deadline_at` the row ends `failed` (`timeout`). As with `build.py`, a failure
  after `create` can leave an empty private template; the failure says so.
- **Endpoint drift:** each step re-reads the reviewed config. If the endpoint pin or the key's
  config version changed since the request, the build ends `failed` (`config_changed`).

### 5.1 The sender

`E2bEndpoint` gets a third view, **template build**, used only by this job:
- paths: exactly the six above, against the reviewed API origin only;
- headers: the existing allowlist plus `Idempotency-Key`, for this view only;
- the same 15 s request timeout, 8 MiB body cap and refusal of provider bodies in errors.
The plugin-facing and cleanup views are unchanged and still can't reach template paths.

### 5.2 Applying the template

When the row is `ready`:
1. Re-check that `requested_by` is still a super admin (`adminLock.lockAndAuthorize`). If not,
   the row stays `ready` and the UI shows **Use this template** for another super admin.
2. Write `template = alias` through `ExtensionDeploymentConfigService.put` as that actor, with
   `auditDetail: { e2bTemplateBuild: id }`. That is the existing path the Platform tool uses
   (`extensions.platform-set-config`), so locks, the load gate, audit and the reload are the
   ordinary ones. Row → `applied` in the same transaction.
3. A 409 (`template` became startup-config) leaves the row `ready`, shown as unavailable.

### 5.3 Existing devices

Today `e2b-work.ts` and `e2b-lifecycle.ts` recompute the profile digest from the **current**
`config.template`, so changing `template` makes every existing device refuse work. This spec
changes that:
- the allocation records the alias and `templateID` it was created from (new columns, set at
  create);
- work and lifecycle check the allocation's own alias still resolves to its own `templateID`;
- only new creates use the current `template`.

Old templates are never deleted, so their aliases keep resolving. A device moves to the new
template when it is recreated (stop and start, or delete).

## 6. Failure codes

`alias_taken`, `alias_mismatch`, `concurrent_build`, `build_failed`, `timeout`,
`config_changed`, `endpoint_refused` (sender refusal, e.g. private host without grant),
`provider_error` (non-2xx; status only). Each maps to an i18n message (zh and en). No provider body
reaches the row, logs, audit or the UI.

## 7. API, platform operation, UI

- `GET /api/v1/admin/extensions/device-e2b/template`: derived state, alias, recipe release, the
  newest row (phase, failure, timestamps), the unavailable reason. `@SuperAdmin`.
- `POST /api/v1/admin/extensions/device-e2b/template/builds`: request a build, or return the
  active one. `POST …/builds/:id/apply`: the **Use this template** action for a `ready` row.
  `@SuperAdmin`. DTOs via `createZodDto`; error codes registered.
- Platform operations `extensions.e2b-template-status` and `extensions.e2b-template-build`, built
  from the exported schemas (`check:platform-ops`). The build adds no org-level reach and widens no
  policy.
- Web: a kernel-owned **Sandbox template** section on the `device-e2b` platform tab, a sibling of
  `BrowserKillsSection` in `PlatformExtensionTab.tsx`, built only from design components. The page
  polls the status query while a build is active (a `defineQuery` freshness class), writes via
  `useAppMutation`. zh copy follows the glossary (平台, 超级管理员, 智能体). Visual layout is done
  by the visual line after this spec merges.
- `device-e2b` (plugins repo): README and the `template` field description say the field is
  filled by the build button, or by hand for startup-config deployments.

## 8. Tests

- Unit: recipe digest pin; step source sha matches `docs/deploy/e2b-template` copies; derived
  state for every row/config combination; failure-code mapping.
- Integration with the fake E2B server (`packages/testing/src/fake-e2b.ts`, which already serves
  template build routes; extend it for idempotency keys, aliases and failure injection): the happy path through `applied`; each failure code; a lost reply after
  create (same idempotency key, adopt); deadline; config change mid-build; two concurrent clicks
  give one build; a non-super-admin requester at apply time leaves `ready`; startup-config
  `template` makes it unavailable; the plugin view cannot reach template paths.
- Existing devices: a device created on alias A keeps working after `template` becomes B; a new
  device uses B.
- Dual-replica: two workers never run the same step twice (deterministic job ids, row phase
  compare-and-set).
- Live (`CAPYBARA_TEST_E2B_*`): build a template on the real account, then the existing live
  suite creates a sandbox from it and checks `AGENT_DIGEST`.

## 9. Delivery

1. core PR A: recipe module, table migration, sender view, the job, fake E2B extensions, tests.
2. core PR B: per-allocation template pin (§5.3) with its tests. Independent of A.
3. core PR C: API, platform operations, web section, i18n.
4. plugins PR: README and field description.
Each security-relevant PR gets an independent high-risk review before merge.


## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Multi-replica discipline:** build state lives in PG; the job is a BullMQ job with deterministic
  ids, scheduled through the outbox in the request's transaction; the external create writes its
  intent first; polling is a delayed re-enqueue, never a timer.
- **Migrations:** a new deployment-wide table without `org_id` (no RLS policy needed, like 0292);
  new nullable allocation columns; expand only.
- **Extensions / Config:** the kernel writes one platform-only field of `device-e2b`
  (`template`) through the ordinary deployment-config path as the clicking super admin. Startup
  config stays read-only and blocks the build.
- **Sandboxes:** "only verified Docker/E2B brokers isolate cloud" is unchanged. The kernel-built
  template is still verified at every create (settle, harden, version).
- **Platform tool:** two new operations from exported schemas; no widening.
- **Web UI:** a kernel-owned section on the platform plugin tab, super admin only, design components
  only, zh and en copy.
- **Live API tests:** a new live case under the existing `CAPYBARA_TEST_E2B_*` variables.
