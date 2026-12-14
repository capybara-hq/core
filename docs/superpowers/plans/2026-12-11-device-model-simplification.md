# Device model simplification: overview plan

> **For agentic workers:** this file is the index. Each phase has its own plan, and each phase plan
> is executed with superpowers:subagent-driven-development, wave-planned
> (`ai-native-delivery`). Steps use checkbox (`- [ ]`) syntax.

Implement core#1556 across core and the device-local, device-docker, device-e2b, browser and
local-agents plugins. Use the [device model](../specs/2026-12-06-device-model-simplification-design.md)
with the [owner decision amendment](../specs/2026-12-13-remove-signing-design.md).
The amendment supersedes the signing work in phase 2 and the desktop handoff. Implement the
[removal plan](2026-12-13-remove-signing.md) as part of phase 3.

## Phase plans

| Phase | Plan | Ships | Deletes |
|---|---|---|---|
| 1 | [Owner devices](2026-12-11-device-model-simplification-p1-owner-devices.md) | Machine sandbox, operation rules, project and workspace roots, private host approvals | Reach tiers and Docker mode on owner machines |
| 2 | [Historical plan](2026-12-11-device-model-simplification-p2-signed-approvals.md) | Superseded by the owner decision amendment | See phase 3 |
| 3 | [Device provider v2](2026-12-11-device-model-simplification-p3-device-provider-v2.md) | `device-provider@2`, protocol 9, two local login limits, interactive owner decisions, scoped grants and targeted stops | Provider v1, signing and post-login system prompts |
| 4 | [Cleanup](2026-12-11-device-model-simplification-p4-cleanup.md) | One public network setting for devices without an owner | Remaining obsolete settings, subject to the browser amendment |

Keep the conversation-specific loopback port grants required by #1427. A private browser
context expires after 30 minutes without a private tool call or verified viewer input.

## Dependencies outside this work

- **Permission model line** (coordinator 1847c618, agreed 2026-12-11):
  - 5.1b (`device-provider` codec) depends on phases 1–3 and targets `@2`.
  - 5.1e (device-access controls) targets the phase 3 owner decision surface.
  - The phase 1 trust-boundary PR (the host gate and owed stops) gets an independent review by
    this line's own review session.
  - If the order changes, whichever PR merges second rebases.
- **Local agents plan 4 (peers)** starts after this work. The owner decision amendment
  defines the grant, service scope and initiator requirements.

## Trains and releases

Merge 4.2a, 5.1d and 5.1c before integrated phase 3, then prepare one cumulative version PR.
Follow the [release sequence](../../deploy/release.md#device-provider-and-protocol-cutover).
Publish the SDK release candidate, update the plugins and server pins, then release the
device last. Schedule the protocol outage and confirm both deployment review and per-device
owner consent for each new local-agents daemon digest.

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
  - Discard obsolete authority. Preserve audit evidence and outstanding stops. Reconcile
    old processes on the original enrollment before admitting new work. Keep unverified
    stops owed until verified or explicitly retired by the owner.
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
- Audit rows for every approval, grant change, revocation, private-host access and host-service
  start (spec §6.9).
- i18n zh and en for every new UI text and local login question. The zh UI says 智能体 and 超级管理员,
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
