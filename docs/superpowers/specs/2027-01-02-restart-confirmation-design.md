# One owner confirmation after restarting a Mac

For #2410, adapt [same-enrollment recovery](2026-12-29-same-enrollment-restart.md)
in [V1](../plans/2026-12-30-restart-protocol.md). Restart the original Mac if needed,
then confirm once on its device page. Keep device, projects and chat history.

## What retirement does today

- `devices/retirement.ts` groups owed services, commands, detached and legacy work.
  A stopping tree alone may yield no offer. Ambiguous groups and stale reviews fail.
- `OwnerDecisions.retire` archives the reviewed group as `owner_acknowledged_uncertain`.
  The ordinary current enrollment survives (`requiresSignIn=false`). Directory and
  private-host permissions can be lost. Retirement leaves local files alone and
  creates no stop receipts or per-message results.
- Web sign-out can revoke a stuck login and detach work (`dial-in/revoke-enrollment.ts`).
  Local logout and replacing the same connection can still fail. `logout-evidence.ts`
  counts missing receipts even after launcher exit. `commands/logout.ts` and `relogin.ts`
  check those stores. `commands/login/destination.ts` also guards reuse after sign-out.
- If creation is allowed, a **different device ID** can use a clean directory without
  retiring the first. Six typical stages cover CLI login, web code approval with New
  device, local permission choices, starting the connection, adding projects and
  approving/starting services, then choosing a mode in a new chat. Each can take several
  clicks. Web sign-out is separate. Reserve retirement for unavailable computers.
- Files remain on disk. Projects and grants do not follow a new ID. Old chats stay
  bound to the old ID (`device-projects.service.ts`, `external/service/writes.ts`).
  After web sign-out, active chats become read-only and unresolved turns show unknown
  unless an exact outcome exists (`external/local-turns.ts`).

**B exceeds budget.** Even without a boot ID, a reliably grouped retirement can
archive uncertainty. It cannot prove exit or unlock the old directory. One web click
could start a replacement, but local consent and fresh grants remain necessary.
Estimate 2,500–3,500 lines with tests for crash-safe credential handoff, separate
storage and links to prior chats and project suggestions. A login link alone saves no steps.

## A. Change V1 in place

1. **Drop the seal, full bucket, successor and live server grant requirements.**
   Accept one personal macOS `device-local` enrollment and one ready or sealed
   `local-agents.agents` placement. Require its dispatched installation, host row,
   digest, entry, generation and 1–4096 stopping trees. Bind the actual placement and
   stop mark in the existing snapshot digest. Seal and grants govern replacement only.
2. **Keep exact work matching.** Match original owner, org, machine, epoch, instance,
   conversation, binding ID/revision, accepted dispatched launch and provider stop per
   tree. Require the three original dependencies at the revisions saved by the launch.
   Owner revocation can increment a consent row in place (`OwnerDecisions`).
   Accept its one-step increment only for that same owner-revoked ID and scope.
   Allow withdrawn modes and prior tree-end reports. Neither settles a tree.
3. **Drop manual preparation and the pre-restart launcher requirement.** The owner
   accepts the private installation boot recorded before launch by `Placements.install`.
   `Placements.check` prevents reuse across boots. After ordinary sweep require
   `launch=exited`, no launcher, occupant, start or unsent item, and exact equality of
   local pending, stopping and server trees. Real receipts win. Pin the checked file
   identity, mutation and bytes under service, sweep and state locks. Recheck throughout.
   Replace the journal's launcher fingerprint with this exit evidence. Never invent a token.
4. **Keep one protocol and journal.** Replace the bare pre-release offer with
   `localRestartV1Placement` in raw hello features. Strip reporter offers. Keep the
   V1 ready echo and protocol 10. After sweep and negotiation send one private hint
   (placement ID and installation boot) on the existing channel. Carry it with the
   current lease in `restart-transport.ts`. A bounded hint only selects a candidate.
   Keep the live boot separately. Mixed peers skip recovery. No dual reader or migration.
5. **Run prepare and observe back to back after reboot.** On deliberate owner page
   entry, start the existing POSTs only for a changed boot. GET and prefetch stay passive.
   Reserve with the hinted old boot, never the mutable hello. Route prepare on the
   current connection. Require its old boot to match the private placement at every step.
   Pin the exited file directly in the captured journal. Keep real signed prepare
   and observe challenges, since 0317 checks both transitions. Observe binds both
   boots. Compare a fresh `kern.bootsessionuuid` with hello and require distinct v4
   UUIDs. Clocks, sleep, upgrades and process restarts cannot establish the change.
6. **Remove the review opener, checkbox and extra dialog.** Show the device name,
   ID, service, affected chats and warning inline. Bind review to the browser session.
   Only the interactive owner with `approvals.decide` may submit the opaque review ID.
   No default action. Recheck the live lease and original unbroken key pin with a fresh
   confirm challenge. Reject known copies, restores or reinstalls. Software cannot
   exclude a complete clone, so the owner's declaration remains essential.

## Commit and release

Keep V1 locks, generation checks, database deadlines, single-use nonces and one audited
restart decision. Before commit a changed session or connection requires fresh review.
After commit resume that decision only. Duplicate clicks, two gateways or lost replies
must converge through existing outbox, per-row journal acknowledgments and finish.
Only verified finish releases matching bindings, provider tree stops and dependencies.
Keep `restartDecision` separate from daemon receipts and `stop_acknowledged`.
For ready placements schedule any missing host stop in the finish transaction. Wait for
`stopOriginTx` acknowledgment. Keep sealed rotation separate and recheck every blocker.
Never restore revoked grants. Use #3083 for setup and explicit mode selection.

Keep accepted IDs consumed in `localReceipt`. Use finished restart work to show unknown
for accepted messages without a turn result. Exclude open or ambiguous claims. Never retry those IDs
or answers, including on hello and stop wakes. Independent unsent inputs retain their
queue and authorization checks. Never infer a successful outcome from process exit.

## Existing screens

| State | 中文 | English |
| --- | --- | --- |
| Same boot | 请重启原电脑，回来后点一次确认。 | Restart the original Mac, then return to confirm. |
| Ready | 系统无法识别所有副本，复制、还原或重装过系统请勿确认。 **我已重启原电脑** | We can’t detect every copy. Only confirm if you didn’t copy, restore or reinstall the system. **I restarted the original Mac** |
| Chat | 旧任务需要你确认。 **查看电脑** | Earlier tasks need your attention. **View computer** |
| Blocked | 无法确认旧任务已停止。 **查看原因** | We can’t verify that earlier tasks stopped. **See why** |

## Deliberate exclusions and delivery

Keep blocked on Linux, local host switch off, missing boot/key, relogin, conflicting or
partial sets, running or ambiguous launches, commands, other services, handoff or changed
evidence. Reconnect the original Mac or update its program for transient failures. No
reboot recreates missing evidence. Installation or refusal alone belongs to #3083.
An expired attempt after reboot, another boot during delivery or authority drift can
still leave work blocked. A separate new device remains available where permitted.
Before cutover verify no active V1 attempts need finishing. Source cannot prove usage.

| PR and estimated additions including tests | Files | Verification |
| --- | --- | --- |
| 1. Evidence, 800 after #3081, disabled until PR 2 | SDK `local-restart.ts`, device `staged-*`, `restart-responder.ts`, `services/restart-*`, kernel `dial-in/{gateway/restart-*,restart-transport}.ts`, `device-access/restart/{intent,snapshot*,probe}.ts` | Adapt fixtures for mixed peers, same boot, clock jumps, missing or replaced files, forged hints and lost replies. |
| 2. Eligibility and UI, 700 after PR 1 and #3083 | Kernel `restart/{enrollment,work,status,proof}.ts`, `external/local-turns.ts`, Web `OwnerSections`, `OwnerRestart`, `RestartPreparation`, `RestartReviewDialog`, `LocalServiceNotice`, owner queries and catalogs | Test 149 exact trees, swaps, revocation, two replicas, duplicate clicks, disconnect, zero replay, fresh sends and bilingual narrow screens. Test upgrade, sleep and real reboot only on a spare Mac. |

## AGENTS.md rules touched

- Owner-only decisions, scoped transactions, outbox, SDK reports, changesets and localized design components.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
