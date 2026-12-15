# D1 — Device grants without duration

Decision for #1556. Supersedes the lifetime rules in the [device model](2026-12-06-device-model-simplification-design.md)
and its P1–P4 plans. Baseline `origin/main@bd30a1e26` includes 5.1b #2042 (`6beaba0aa`).
References below use paths under `packages/kernel/src` unless marked SDK (`packages/plugin-sdk/src`),
device (`packages/device/src`) or web (`apps/web`).

## One owner decision

- Start in Request approval. Confirming auto mode and its displayed scope **is** the grant.
  Leaving auto revokes and stops dependent work. No duration, renewal, reminder or refresh.
  Keep separate local ceilings, command review, exact once decisions and host file consent.
- One org-scoped transaction checks a live human owner, membership, enrollment, ceilings,
  target and expected mode and grant revisions. Write mode, delegation, audit and owed work
  together. Replace the split calls in web `src/components/conversation/PermissionPicker.tsx:673-684`
  and `NewConversation.tsx:249`. Bind at creation before first dispatch. Device settings,
  agent settings and composer use the same transition. A stale client cannot restore auto.
- Key by org, owner, device and enrollment, root conversation or specific automation revision.
  Agent auto applies only to the confirmed target. No blanket future conversations or inherited
  unattended authority. Task auto needs its own decision (`automations/device-grant.ts:21-46`).
  Recheck under lock at admission and before send. Bind actual scope including remembered
  dependencies and uncertain starts. Record the auto dependency even for baseline commands
  admitted by auto (`devices/grant-exec.ts:81-94` currently skips these).
- Same decision is idempotent. A continuous same-target scope edit increments revision.
  Rebind only directly preceding, fully covered dependencies. Otherwise call `changeAuthority`
  without a successor for revoked authority. Stop uncovered work. Re-entry after off gets a
  fresh ID and cannot cancel a stop. Reject late starts, decisions and stale placements.
## Revocation and loss of contact

Every withdrawal fences admission at commit, invalidates network snapshots and closes pending
dependent decisions. Lock affected rows in stable order. Persist stop debt with the transition
before removing any parent. For bulk disable, fence the entire scope and owe paged org-scoped
revocation in the same transaction. Block re-enable until invalidation finishes. Keep maintenance
stop delivery available while ordinary dispatch is disabled.

| Event | Required effect |
|---|---|
| Off, explicit revoke or target change | Revoke the old delegation and its directory scope. Stop dependent tags and queued or running trees. Preserve independent person decisions, unrelated tasks and the daemon. |
| Archive, end, delete or retention purge | Extend `conversations/conversations.service.ts:1291-1301,1513-1536` to revoke root directories and person modes and stop dependent descendants before cascade. A reply ending consumes once authority only. Unarchive starts in Request approval. Task disable, edit, expiry or deletion invalidates its revision. |
| Disconnect | Preserve auto and let running work continue. Block all new starts, including queued launches. A revoke issued offline takes effect on the device at reconnect. Show “stop pending” until proven. On reconnect apply pending revocations, stops and reductions and reconcile receipts before accepting new dispatch. Never replay a start. |
| Web sign-out or session timeout | Both leave auto grants and directories intact. Answering a pending interactive approval requires a live session. |
| Machine logout or identity change | Stop locally before clearing credentials on machine logout. Revoke grants and directories on machine logout, unlink, re-enrollment, owner change or membership loss (`dial-in/revoke-enrollment.ts:39-61`, `enrollment-permissions.ts:23`). Carry unresolved work as enrollment debt, never transfer grants. |
| Ceiling reduction, org or provider disabled | Revoke affected grants and directory rights. Stop affected work including independently prohibited work. Enforce local reductions immediately. Keep `GrantWorker.lower/reduction` (514,528), exact epoch, revision and both maxima. Raising later never restores authority. |

**#2042 settlement stays authoritative.** Mode-off calls `stopBinding` or `stopTreeBinding`
(`devices/grant-lifecycle.ts:456-485`). Keep first-transition evidence there and in
`fenceCommand` (575), durable stop and OPERATION_REVOKE jobs and repair. Settle in the same
transaction as the matching source transition. Require exact tree and placement receipt or
authenticated org/device/instance and exact tag in validated `stopped` or verified exit
(`sandbox/operation-intents.ts:1069`, `operation-reconcile.job.ts:108,121`).
Missing, killed-only, unknown, too old, retirement and erasure cannot prove stop. Keep host
service stop debt and enrollment debt with their existing owners. Erasure must remain possible.

## Duration inventory and implementation boundaries

### Kernel

| Location | Decision |
|---|---|
| `devices/owner-decisions.dto.ts:72`, `delegations.service.ts:40-70,114-155,183-207,247`, `live-delegation.ts:13,100-128` | Remove expiresAt from input, list, decision, result, live filters and continuity. Remove 24 h / 30 d caps and scheduling. Preserve start timestamp, revocation, target and revision checks. |
| `devices/grant-lifecycle.ts:45-47,72-93,112-142,143-223,325,439-455,486-570` | Remove timed and refresh job variants, reminderAt, scheduleGrant, deadlineFor, installedTreeDeadline, lockGrant time comparison, bindWork minimum and dependency expiries. reserveTree returns binding identity. confirmTree keeps dispatch CAS. changeAuthority keeps coverage and revision checks, drops expiry comparison, recomputation and refresh. |
| `devices/grant-worker.ts:79-132,158-231,274-513` | Delete timed, remove refresh from process, binding, prepare and receipt. Keep stop preparation, verified receipt, abandoned and rotation. Move live authority checks needed for admission to dispatch. |
| `devices/grant-repair.ts:17-22,66-71,87-176` | Drop dueBinding deadline and ack mismatch, sweep delegation union, repair expiry/reminder scan and refresh fallback. Keep abandoned, withdrawn, stopping, placement and pruning paths. |
| `devices/grant-exec.ts:10-94,97-110`, `sandbox/operation-intents.ts:388,537-553`, `sandbox/sandbox.service.ts:1957,1984,2003,2027-2036`, `sandbox/held-operations.ts:48,71-81` | bindExec admission only, await binding in begin. Remove workDeadline from runAs dispatch, ExecArgs exclusion and Admission passed through createHeldOperations. Mechanical exception at trackExec:110, delete acked_revision assignment only. Preserve #2042 evidence and settlement. |
| `device-access/local-admissions.ts:495,576-596,620-640`, `host-decisions.ts:53,119-124`, `conversations/external/external-conversations.service.ts:860-878` | Replace deadline-as-discriminator with stored initiator and exact delegation or person-mode dependency. Check active status, identity and current revision before dispatch. Reject missing or inconsistent evidence. Keep binding revision on messages. |
| `devices/retirement.ts:228,269` | Remove ack and expiry projections from retirement snapshot. Preserve identity and revision. |
| `sandbox/conversation-directories.ts:15-46,97-138`, `operation-rules.ts:54,138`, `devices/grant-exec.ts:58-67`, `tools/approvals.service.ts:3118`, `sandbox/rule-caps.ts:13` | Remove directory TTL, filters, extension on conflict, audit expiry and model hint. Bind to root and enrollment, explicitly revoke on withdrawal or end. Re-approval gets a fresh identity. A call-only choice never creates a directory row. |

### Independent clocks to keep

- Pending approval windows and single-use reply binding prevent stale answers.
  Keep `tools/approvals.service.ts:1657,1741,1839`, `migrations/0273_host_admissions.sql:17`,
  `device-access/host-intents.ts:97,216-227,369-401,519`, `local-admissions.ts:428,667`,
  external conversations (1408,1693) and `retention/purge-batch.ts:175`. Consume against the
  exact request, turn and placement. No conversion to auto.
- Browser site access and legacy loopback ports are separate network permissions.
  Preserve `device-access/site-grants.ts:113,205-220,260-286` and
  `sandbox/loopback-grants.ts:245,402-408` including expiry cleanup until P4 removes loopback.
  Keep automation schedule end, placement fences (`devices/grant-lifecycle.ts:225-281`),
  abandoned launch recovery, stop retry and evidence retention. None extend owner authority.
## Protocol and release

**Bump capybara-device/9 to /10.** SDK `device-service.ts:505` requires a deadline for
agent admission. A /9 peer can reject new work or misclassify an untimed command.
Require exact hello version (`device-protocol.ts:54-59`, `dial-in.ts:20-23`). Update proof
prefixes together (`dial-in/gateway.ts:1334`, device `deadlines.ts:29,37`) and both debt
transcript domains (SDK `dial-in.ts:287`, kernel `devices/debt-settlement.ts:151`).
Keep device-provider@2 under pre-0.1 direct change rules. No dual parser or downgrade.

| Boundary | Remove together |
|---|---|
| SDK `device-controls.ts:5-15,104-115,124-155,195-209`, `device-provider.ts:18-22,247,396,470,1327-1331` | Deadline, budget, Refresh and ack types and parsers, ExecRequest.deadline and refreshDeadline. Add explicit kernel-supplied command authority source (auto or once) for logs and stop targeting only. Never infer permission from this label. |
| SDK `device-service.ts:248,425,497-505,521,528,573-577-578`, `device-protocol.ts:99,278,533,596,719` | ServiceAdmission.deadline, required-field check and refresh control, request, reply and routing. Preserve initiator and exact tree identity. Reject obsolete fields. |
| `ctx/device-provider-check.ts:36,75`, `extensions/isolated/codecs/device-provider.ts:27,285,485` | Provider requirement, descriptor, argument parser and reply projection. Update provider fixtures and local-agent service plugin in lockstep. |
| Device `server-ops.ts:80,111-117,152-161`, `command-log.ts:19-20`, `exec/mac-operation-backend.ts:223-224,375` | Deadline-derived source, expiry log payload, installation and refresh dispatch. Keep explicit source. |
| Device `exec/operation-supervisor.ts:785-893,1353-1419`, `exec/operation-worker.ts:73,166,281,447-452,751-756,1183,1342-1347`, `services/supervisor.ts:1345-1351,1365-1408,1495,1556` | Grant timers, cutoff, refresh IPC, ack, service forwarding and grant-only checks. Preserve stop control and command timeout evidence. |

**Keep transport timing for service.network only.** Remove grant branches from
`dial-in/envelope.ts:226-232,274-280` and device `staged-session.ts:628-639`.
Delete device `deadlines.ts:46-70`, retain receipt timing and single-use ping proofs (4-45).
Keep transportBoundMs (SDK `dial-in.ts:169,491`, `device-protocol.ts:837`), 5 s bound
(`dial-in/envelope.ts:259-269`), 60 s network lease (SDK `service-network.ts:9`,
`migrations/0271_device_service_networks.sql:12`), device `services/network-scopes.ts:246-292`
and `network-proxy.ts:474-483`. Keep RPC deadlines, command timeout, tag admission and
output retention (SDK `device-provider.ts:231-259`, device `exec/operation-supervisor.ts:777-788`).

**Accepted rollout** — Drain under /9 first. Ship core and SDK, rebuild and deploy matching providers
and service plugins, release device last. Devices stay offline until reinstalled on upgrade day.
Gate new work
on matching revisions and reconciliation. Run `pnpm gen:sdk-api`, commit report and breaking
pre-1.0 minor changesets for SDK and device, include affected published kernel/CLI and plugin
changesets in their releases. Check SDK API and API changeset against origin/main.

## Storage cutover

1. Expand in a new numbered SQL migration. Relax NOT NULL on delegation and directory
   expires_at. Keep old columns, index and checks for old writers. Preserve finite starts_at
   independently before removing the combined check. Applied migrations stay immutable.
2. Quiesce admission and old producers. Revoke every outstanding timed grant and directory
   through normal withdrawal under org scope, reset auto and drain dependent work with /9
   stop support. Never promote a timed decision to indefinite authority. Require proof or
   explicit retirement for unreachable devices before losing /9 support. Drain or cancel only
   expiry, reminder and refresh outbox and delayed jobs. Preserve stop debt and audit history.
   Fence old replicas before enabling untimed writes. Rollback after cutover requires another
   withdrawal and drain.
3. Contract separately after all old readers and jobs are gone. Drop expiry index, obsolete
   checks and columns with guarded DDL. Remove corresponding `db/kernel-schema.ts:1565-1566,
   1601,1610,1639,1678` fields. Preserve RLS, unique live targets and revision fences.

| Applied migration under `migrations/` | Drop |
|---|---|
| `0258_device_owner_rules.sql:38-52` | conversation_device_directories.expires_at |
| `0268_remove_device_signing.sql:211-243` (replaces `0264_signed_approvals.sql:41-55`) | device_delegations.expires_at, reminded_revision, duration cap and expiry index |
| `0268_remove_device_signing.sql:304-321,341-348` | device_work_bindings.deadline and acked_revision, device_work_dependencies.expires_at |

## Web, audit and IM

- Web `src/lib/query/owner.ts:33,42,53-74`, `src/components/Grant.tsx:38-66,124-192,227-244,345-357`,
  `OwnerSections.tsx:113,239-274`, `conversation/PermissionPicker.tsx:709-727,809-815`.
  Remove grant clock, hours, countdown, preserve/renew action and expiry filtering.
  Show mode, target, scope, edit and turn off. Retain pending decision time at
  `OwnerSections.tsx:205-213` and query owner line 65.
- Web `messages/en.json:36-76,2230,2490,2885`, `messages/zh.json:36-76,2218,2478,2873`.
  Replace duration and renewal copy in both locales. Explain that turning off auto stops
  dependent work and directory access ends on revocation or conversation end.
- Emit granted, scope-changed and revoked with target, scope, revision and reason.
  Remove renewed and expired emissions and bilingual device_grant_expiring inbox post
  (`devices/delegations.service.ts:203`, `devices/grant-worker.ts:184-227`). Preserve historical
  labels (`src/lib/audit-actions.ts:129-156`, en 5650,5747 and zh 5638,5735).
  IM has no separate renewal flow. Keep selection and web handoff at `channels/phrases.ts:13-39,84-86`
  and pending card expiry at `channels/cards.ts:546`. Never offer renewal via IM.

## Verification plan

- Advance fake clocks beyond 15 minutes, 24 hours and 30 days. Check unchanged authority,
  no timed jobs, notification or refresh, and independent once, timeout and network expiry.
- Dual replicas race admission, scope reduction, off and re-entry. Assert one transition,
  durable stop on uncertain start, stale revision rejection, no cross-org effects. Exercise
  every event above, restart, stale enrollment and repair after lost receipt.
- Verify web sign-out and timeout preserve auto and directories while blocking approval
  answers without a live session. Machine logout must stop work before credential removal.
- Disconnect with running and queued work. Assert running work continues, queued and new
  starts are blocked, and offline revoke stays pending until proven. Verify reconnect drains
  revocations, stops and reductions before dispatch. Without a revoke, verify continued work.
- Pin #2042 positive and negative receipts, retirement and erasure. Test person versus agent
  with no deadline, scope edits, directory withdrawal, independent tasks and host consent.
- Exercise expand, drain and contract on populated data, delayed jobs and blocked /9 rollout.
  Test /9 rejection, /10 provider codec and real device dispatch, lost connection, tree stop,
  kill, network proof replay and timeout reporting. Check both locales, IM handoff and audit.
  Run scoped kernel, container, SDK, device and web suites plus `pnpm verify --fast`.

## AGENTS.md rules touched

Update Device access (`AGENTS.md:119-121`, already revised since “bound and short-lived”)
within the line budget. Keep approvals reply-bound and automatic grants scoped until mode
exit or explicit revocation. Replace the old limits and refresh rule in
`.agents/skills/writing-device-providers/SKILL.md:190-204`. Preserve acting owner, local
ceilings, platform host consent, org isolation, transactional outbox, multi-replica repair,
immutable migrations, SDK report and changesets, bilingual UI and reviewed plan before code.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
