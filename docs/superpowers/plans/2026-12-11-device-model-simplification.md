# Device model simplification: overview plan

> **For agentic workers:** this file is the index. Each phase has its own plan, and each phase plan
> is executed with superpowers:subagent-driven-development, wave-planned
> (`ai-native-delivery`). Steps use checkbox (`- [ ]`) syntax.

**Goal:** Implement core#1556. Every device works like Claude Code on your own machine: one device
concept, one rule table, approvals in the conversation, signed widening approvals on a person's own
computer, `@anthropic-ai/sandbox-runtime` on the machine, and a small `device-provider@2`.

**Spec:** `docs/superpowers/specs/2026-12-06-device-model-simplification-design.md`, including the
2026-12-11 amendment: §6.10 and the "Planning notes" at the end. It amends Part 1 of
`docs/superpowers/specs/2026-12-01-local-agents-design.md` (host-service consent and the host
gate). Those amendments belong to this work.

**Repositories:** capybara-hq/core (this repo), capybara-hq/plugins (`device-local`,
`device-docker`, `device-e2b`, `browser`, `local-agents`), and capybara-hq/clients (the mobile
app's key, phase 2, optional).

## Phase plans

| Phase | Plan | Ships | Deletes |
|---|---|---|---|
| 1 | [p1-owner-devices](2026-12-11-device-model-simplification-p1-owner-devices.md) | The owner machine on sandbox-runtime only, with shared loopback on Linux. The fixed rules plus the operation rules (protocol 7). Project and free-mode write roots, and the conversation-scoped directory. Localhost open. The private-host ask, remembered and audited. The consent file and the on-machine dialogs. `services list\|enable\|revoke` and `prompts`. The new host gate and owed stops (machine consent and grant revocation). The Approvals section. Keep awake on the device page. | Docker mode, reach tiers, `policy.json`, the `ceiling` / `policy` / `keep-awake` commands, the Landlock launcher and native helpers, owner reports and owner layers, `reach_capped` / `outside_sandbox_off`, `host_gate_closed`. |
| 2 | [p2-signed-approvals](2026-12-11-device-model-simplification-p2-signed-approvals.md) | Signed statements and `verifySignedApproval`. Passkey enrollment at connect, and `keys` commands. Signing on widening cards. Delegations (Full access, Approve for me, automations). Machine and kernel verification. Signed remembered hosts. IM links to sign. §6.10: verification for host services, plugin scopes, `host-call`. Machine consent answered remotely by a signed statement (§5.4 amendment 2026-12-12). Device protocol 8. local-agents enforcing signed modes and answers. The mobile app key (optional). | Server-trusted widening on owner devices. |
| 3 | [p3-device-provider-v2](2026-12-11-device-model-simplification-p3-device-provider-v2.md) | The `device-provider@2` contract, declarations and conformance suite. `device-local`, `device-docker` and `device-e2b` on `@2`. Slimmer kernel durability keyed by the exec tag. | `@1`, `permissionSupport`, the operation-scoped surface, the SDK runtime sources, the providers' staged runtimes. |
| 4 | [p4-cleanup](2026-12-11-device-model-simplification-p4-cleanup.md) | One public-network setting for devices without an owner. AGENTS.md and the device skills. Superseded spec notes. | Loopback port grants, the remaining ceiling layers, their config keys, org settings, columns and tables, the old settings sections. |

Order (decided in the spec): 1 → 2 → 3 → 4. Phases 2 and 3 touch different code and may overlap,
but phase 2 merges no later than phase 3. Phase 3's `owner` providers must verify signatures from
their first release.

## Dependencies outside this work

- **Permission model line** (coordinator 1847c618, agreed 2026-12-11):
  - 5.1b (`device-provider` codec) depends on phases 1–3 and targets `@2`.
  - 5.1e (device-access controls) depends on phases 1–3 and on phase 2's signature parameters. It
    drops `grantLoopbackPort`.
  - The phase 1 trust-boundary PR (the host gate and owed stops) gets an independent review by
    this line's own review session.
  - If the order changes, whichever PR merges second rebases.
- **Local agents plan 4 (peers)** starts after this work. Nothing here implements peers. Phase 2
  gives plan 4 delegations with `serviceScopes` and `requestSignature`, and that is all.

## Trains and releases

Each phase is one release train (coordinator working style: batched trains, prod upgraded at
milestones):

1. Core PRs (SDK, `capybara-device`, kernel, web) merge to `main` dark, behind nothing. Nothing has
   been released and rc deployments recreate their devices.
2. One core version PR publishes `@capybara-hq/plugin-sdk`, `@capybara-hq/device`,
   `@capybara-hq/testing` and the images.
3. Plugins PRs bump the SDK, using one pnpm override per the plugins-repo rule of a single SDK
   instance, and adapt. Then one plugins version PR.
4. Core bumps the official plugin pins (`bootstrap.json`). Local dev and prod are upgraded at the
   end of the phase only. A protocol major bump means every machine runs `capybara-device login`
   again.

A device protocol bump (phase 2: 7 → 8) is parsed strictly by the SDK and by `device-local`'s
relay, so `device-local` is released before the `@capybara-hq/device` release that speaks it; the
device's changeset waits until the core pin bump (phase 2 plan, Task 13).

## Review and execution policy

- Every task with **Review: independent** gets a fresh reviewer on the most capable model, with
  only the diff and the spec. These are the trust-boundary, migration, multi-replica and
  cross-tenant tasks. The rest get the batched wave review.
- Executors: this line keeps its own small set of sessions (one implementer and one reviewer on
  Claude, at most two Claude helpers at a time) and does not reuse the permission model line's
  sessions.
  - Claude implements the trust-boundary, kernel and machine tasks.
  - Antigravity takes the small tasks marked **(small)**: i18n sweeps, superseded notes, README
    and guide text.
- Local gate: `pnpm verify --fast` plus the changed tests. CI is the gate. Machine-OS tests
  (`packages/device/test/os-tests.json`) run on the macOS and Linux CI runners. The Linux loopback
  acceptance test runs in the device Linux job.
- Live acceptance at the end of each phase on a real Mac and a real Linux box. The checklist lives
  at the end of each phase plan.

## Global constraints (every phase)

- No compatibility of any kind: no shims, no readers for old formats, no aliases, no tolerant
  reads of stale data (maintainer, again on 2026-12-11).
  - What an old format left behind is deleted or cleaned up in a new contract migration (tables,
    columns, stored keys, approval rows, owed outbox rows), or on the machine at login (stale
    `policy.json`, `host-services.json`, docker-mode credentials).
  - Machines log in again and devices are recreated.
  - Applied migrations are immutable, so changes go into new migrations. Phase 1 and other lines
    took `0257`–`0263`; phase 2 uses `0264` (refreshed 2026-12-12). Each later phase takes the
    next free number on `main` when its migration task starts, not the number in its plan.
- Never classify devices as "local" or "cloud" in UI, docs or code concepts. A device shows its
  name and its provider's display name.
- Metadata (169.254.0.0/16, fe80::/10, 100.100.100.200, fd00:ec2::254, 168.63.129.16, metadata
  host names) is always closed, with no ask and no switch.
- Multi-replica:
  - Remembered approvals live in PG tables with `org_id` and an RLS policy in the creating
    migration.
  - A write that changes what a device may do runs in `@Transactional()`.
  - A change the device must apply is an outbox row in that transaction, owed until the device
    acknowledges it.
  - The full rule set travels with every operation.
  - No process memory, no timers in `ctx`.
- Audit rows for every approval, signature check, revocation, private-host access and host-service
  start (spec §6.9).
- i18n zh and en for every new UI text and on-machine dialog. The zh UI says 智能体 and 超级管理员,
  never the Latin `agent` and never 企业. Model-facing text is English and describes the mechanism
  only.
- New model-visible text gets a `DriftReason`. Run the zero-drift fixture tests before and after.
- SDK public API changes need `pnpm gen:sdk-api` plus a changeset for `@capybara-hq/plugin-sdk`.
  Machine changes need a changeset for `@capybara-hq/device`. Testing changes need one for
  `@capybara-hq/testing`. Image-only changes need one for `@capybara-hq/capybara`.
- Tests follow the test portfolio:
  - unit tests (no DB) join `packages/kernel/test/unit-tests.json`;
  - dual-replica tests join `container-tests.json`;
  - machine OS tests join `packages/device/test/os-tests.json`;
  - integration is the default;
  - no fixed sleeps, no per-test timeouts.
- Native Windows is refused at `login` and `start` with a WSL2 pointer. WSL2 uses the Linux path.
