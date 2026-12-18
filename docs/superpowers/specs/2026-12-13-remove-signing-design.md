# Owner decisions and device grants without signing

Decision for #1556, 2026-12-13. This supersedes the signing parts of the
[device model](2026-12-06-device-model-simplification-design.md), including §§5.4, 5.5,
6.10 and the project amendment, [phase 2](../plans/2026-12-11-device-model-simplification-p2-signed-approvals.md)
and [desktop signing](2026-12-13-desktop-signing-handoff-design.md). Apply it inside
[phase 3](../plans/2026-12-11-device-model-simplification-p3-device-provider-v2.md).
See the [implementation plan](../plans/2026-12-13-remove-signing.md).

## Trust and intent

Trust the self-hosted kernel as one trusts an MDM, EDR or CI server. A compromised server
can control every consenting device within the capabilities available to it. Passkey
ceremonies on a server-delivered page do not establish an independent trusted display of
intent. Remove the signing system entirely. Keep the sandbox baseline, command review,
path and network restrictions, ownerless provider policy and authentication.

1. **Device identity** authenticates a machine at dial-in only. Its credential grants no
   user API access. Reports describe state and can restrict execution. They never approve,
   renew or widen anything. The separate device-to-server isolation audit owns that direction.
2. **Human authentication** identifies the logged-in account in the active org. Require
   the interactive human guard, session and request-origin protections, current membership,
   ownership of the target and device and a matching acting account on each widening write.
   No Platform operation, API token, admin override, model, IM callback or plugin can stand
   in for the owner. If an attacker controls the owner's browser session on a compromised
   machine, they hold the owner's authority, bounded to that owner's devices and data.
3. **Intent** requires an explicit confirmation showing device name and ID, action, effective
   scope, persistence and expiry. Load the pending action from server state, compare its
   exact parameters and revision, consume once in the decision transaction and audit actor,
   target, scope, outcome and reason. Reject stale, changed, closed or replayed decisions.
   IM cards deep-link to this review. A session, page load or notification alone does nothing.

## Local ceiling

At `capybara-device login` explain server control and ask locally for exactly two maxima,
both off unless chosen. May this machine run outside-sandbox commands at all? May it run
host services at all? Persist both locally per enrollment and check locally at dispatch.
This is cheap and the one policy boundary the server cannot raise through the protocol.
It cannot defend against arbitrary code already allowed to run as the local user.
The switches are independent gates, not isolation between two forms of native code.

Only re-login or an explicit local CLI action can raise a maximum. No post-login system
dialogs, first-use prompts or CLI prompt queue. A blocked owner sees which local switch
would need changing. Distinguish a reversible server permission within the ceiling from
**lower this machine's maximum**, which warns that undo requires local action. Lowering
either is possible remotely. Deny new work on commit, durably send the reduction, apply
and persist immediately on receipt, stop affected processes and acknowledge. Show pending
while offline and reconcile before admitting work on reconnect. Fence by enrollment and
monotone revision, ignore duplicates and refuse stale increases. Unknown local state denies.
A local raise never grants server permission. Local withdrawal and unlink still work.

## What the owner approves

| Action | Kernel decision and lifetime |
| --- | --- |
| Outside sandbox | Show the reviewed command, cwd and device. One click approves that exact pending call and, if needed and disclosed, enables the server switch within the ceiling. The switch alone authorizes no command. Keep short pending TTLs, call evidence and review gates. |
| Private host | Ask separately on first access for the canonical destination. Default to this run. An explicit remember choice stores owner, org, device and exact host until revoked or unlinked. Seed subsequent rules before the first request, including explicitly delegated hosts. Preserve caps and forbidden destinations. |
| Project or directory | Owner confirms the exact device path when adding or changing a project. Persist until removal. Additional conversation directories last only for that conversation. Recheck project access, canonical paths and protected writes on use. No key epoch or re-sign flow. |
| Automatic approvals | New owner-device conversations start in request-approval mode. Switching to Approve for me or Full access confirms one overall grant with a visible summary and expandable detail. Include outside-sandbox only as disclosed within the ceiling, no private hosts by default. Keep review-model versus full-access semantics. Outside scope ask the person or block unattended. |
| Automation | Owner opts in per task. Require the live task grant for delegated crossings on every run. Check task owner, acting account, device, task revision and unattended tool policy. Invalidate on edits by another member, scope changes, transfer or deletion before cascading any rows. No fallback to a conversation grant. |
| Host services | Within the ceiling one owner action can enable the server switch and approve first start of a named platform plugin service with its exact files digest. Remember that digest until withdrawal or replacement. Changed files need fresh consent. Check placement, extension grant and service policy on every start. Background work cannot supply missing consent. |
| Host calls | Replace statements with typed server decisions for the exact service, target, operation and arguments, or a scoped delegation where allowed. A pending human action resumes once through the existing intent path. No proof travels with the request. Service consent cannot approve its calls. |

Retain the 24-hour conversation and 30-day automation maxima. Show absolute local expiry
and countdown. Schedule an owner card and content-safe push 15 minutes before expiry
(immediately for shorter grants), deduplicated per revision. Recheck on delivery. Link to
review and renew. On loss of coverage show request approval or renew in the composer,
mark unattended work blocked and offer revoke and stop from the device and conversation.

## Grant lifecycle and delivery

The phase 2 expiry check only blocks new use. Replacement retires even equivalent grants,
and replacement and revoke cancel exec/background work device-wide. The machine tracks
digests without deadlines. The supervisor lacks tree ownership and rc.8 polls verification
every five seconds. Replace all five behaviors.

* Keep one stable lineage per continuous grant for org, owner, device and exactly one
  conversation or task. Each successful edit increments its revision. Store normalized
  capabilities, roots, hosts, service scopes, effective times, status and decision evidence.
  Regrant after a gap creates a new lineage. Compare database time at admission and renewal.
* Serialize admission and change on the same locked grant row inside the transaction.
  Revalidate current revision and policy. Before dispatch persist an intent and dependencies
  for every capability actually supplied in the effective rules, including remembered
  permissions, with authenticated device instance, exec tag (foreground or background)
  or tree ID, deadline and authority revision. Include pending and uncertain starts.
  Work using no grant has no dependency on it. Recheck queued work before sending.
* Under that lock compare each binding's **required** scope with the successor. Require
  the same owner, target and device, coverage of every supplied capability, no earlier
  expiry and no time gap. If all hold, atomically rebind and owe a deadline refresh. Never restart or broaden running
  work. A narrower grant can keep a subset of trees. For every uncovered binding mark
  stopping and owe a targeted stop in that same transaction. Revocation and expiry have
  no successor. Apply the same dependency rule to remembered permission withdrawal.
  Once stopping, never transfer or resurrect. Keep stop records independent of target
  deletion. A delegation ending stops dependent agent trees, never the service daemon.
  Consent withdrawal, plugin disable or placement loss still owes the separate service stop.
* Use transactional outbox rows and deterministic BullMQ jobs for reminders, expiry,
  refresh and stop. Expiry compares lineage, revision, expected deadline and current state
  under lock. Stale jobs do nothing, early jobs reschedule. A worker-only locked sweep
  repairs missed deadlines and unacknowledged delivery. Never call the provider in the
  transaction. Route to the current connection for the bound instance across replicas.
* Install a deadline before launch. Carry absolute expiry and remaining duration computed
  from server time at send, subtract transport time conservatively using the connection's
  timing bound, reject uncertain or exhausted budgets. Stop at the earlier of wall expiry
  and monotonic receipt plus remaining budget. Never reset the budget on replay. Refresh
  only a matching live binding at a newer revision, bounded by successor expiry. Terminal
  stop wins over delayed starts and refreshes. Reconcile before restore. Offline revocation
  cannot be instantaneous. An undelivered renewal still stops at the last installed
  deadline. Show pending until acknowledged and require fresh admission after a stop.

## Protocol 9 only

Keep authenticated dial-in, instance fencing, consent reports, settings/keepAwake, flat
`service.*` frames, provider-off 4004, UUIDv7 tags and 120000 ms skew (move
`CLOCK_SKEW_MS` to device-provider.ts). Remove signed control/results, hello keys and
keysRevision, keys and signature.refused events, OperationRules.approvals, host start
and request proofs and the service verify exchange. Reject obsolete fields and majors.

Use phase 3 `{op:"kill",args:{tags}}` → `{killed, stopped}`. Exact whole tags only, at
most 1000 per array and batch within negotiated frame size. Killed lists live commands
actually stopped. Stopped acknowledges durable inability to start or continue, including
unseen tags tombstoned before acknowledgement and retained through the watermark.
A retry after a lost reply returns stopped again. Validate both sets against the issued
batch and authenticated org, device and instance before updating any row. Never look up
arbitrary reported tags. Only stopped discharges matching obligations. Missing replies,
partial results and `too_old` leave uncertainty. Never rerun uncertain work.

Carry deadline metadata separately from rules on grant-bound exec and tree admission.
Add targeted deadline refreshes and tree stop/ack through the provider and service
control paths. Use the same durable stop semantics for a tree, including stop before
start and lost replies. Bind to service placement and immutable tree ID. Persist a terminal
fence before acknowledging actual tree exit and queue cancellation. Retain through the
admission replay horizon. Never translate tree stop into daemon termination.

## Local agents

The kernel derives the acting account and initiator chain. Only a direct human route is
person-initiated. Tools, triggers, automation and peer messages are agent-initiated even
downstream of a human. Drop caller-supplied initiator. A group member or shared task
invoker cannot borrow the device owner's grant. Reject mismatches even in the same org.

Every agent-initiated start defaults to yolo and requires a live grant, even for an
explicitly safer mode. Match org, acting owner, device, conversation or owned automation
task, service `local-agents.agents`, initiators, allowed agent kinds, modes, roots and
expiry. Apply org/platform ceilings and unattended policy first. No silent downgrade,
unattended prompt or automatic CLI allow. Keep one reviewed mode table shared by kernel
policy and daemon checks, matching rc.8 `daemon/protocol.ts` and driver registries.

| Agent | Elevated and agent default | Other supported person modes |
| --- | --- | --- |
| claude | bypassPermissions | manual, acceptEdits, auto, plan |
| codex | full-access | default, untrusted, read-only |
| agy | yolo | default, accept-edits, auto, plan |

Reject unknown pairs. Direct human defaults are claude manual, codex read-only and agy
default. We deliberately classify both auto modes as non-elevated for people. Claude
delegates most approvals to a classifier and agy permits edits and sandboxed commands
without asking. Neither exemption extends to agent starts or turns.

A human elevated
decision covers that owner, device, conversation, agent, mode and root through resumes
until revoke, mode or root change, or archive. It never transfers to an agent. Re-admit
set-mode before changing privileges. After delegated work stops, the owner can explicitly
take over the conversation under fresh person authority and a new tree.

Check every incoming turn, even when the process is already running. Derive the
initiator again at ingress and recheck authority before queued delivery. A tool, trigger,
automation or peer chain (including `peer_send`) remains agent-initiated. Admit its turn
only if the live tree itself is bound to a current delegation covering agent initiators,
the acting owner, target, device, service, agent kind, mode and root. Refuse otherwise,
including on person-authorized yolo trees. Never borrow a separate grant, silently change
mode or forward a refused turn to the driver. Only the owner human may invoke set-mode.

The kernel passes the selected root and requested cwd as strings. The daemon expands
`~`, requires absolute canonical paths, rejects links (`realpath(cwd) === cwd`) and
checks containment by path components. Free mode admits only the assigned
`~/.capybara/workspace/<id>`. Say plainly in the yolo confirmation that the root selects
a starting directory and provides no sandbox.

Every launch, queued-turn relaunch after exit, resume after restart or hibernation needs
fresh kernel admission with a new tree ID. Persist its lineage and revision before dispatch.
A daemon may never launch on its own. Covering renewal rebinds the same tree and updates
its deadline. On loss of authority clear queued turns, close pending requests and use
`killTree` on descendants. Restore no rc.8 authority. Ask to start again for missing
lineage and obtain fresh person consent for elevated sessions.

Only the owner in the web/app human route can allow, including session-wide allow.
Bind the offered option and pending request ID to the conversation, session, live tree
and turn. Refuse after `external_request_closed`, turn end or tree death. Allow an
authenticated owner to deny from a re-authorized, identity-bound IM card. Agents,
automations and peers cannot answer either way. Remove the 409 signature_required retry,
start_signature_required, signed answers, verify socket, digest journal and five-second
watch. Retain request idempotency, local deadline enforcement and restore reconciliation.
Audit start, resume, relaunch, mode change, answer, issue, renew, narrow, revoke and
stop with the derived initiator chain, binding and revision, without prompts or credentials.

Prompt injection within a live yolo window can exercise full local owner power. Scope,
untrusted peer envelopes, audit and one-click chain stop limit exposure without preventing
it. A compromised device sees prompts sent to it and can forge mirrored events in its
owner's external conversations. Keep mirrored content untrusted and external events out
of model input. Neither reports nor mirrored options constitute human decisions.

### Device continuity key — not an approval

At enrollment the device generates an independent Ed25519 key pair. It keeps the private
key in a mode-0600 file separate from login credentials across logout. The kernel pins
only the public key to the authenticated org, device, owner and original enrollment.
This evidence cannot log in, approve work, widen a grant or authorize a new placement.

On re-enrollment, the kernel selects outstanding debt within that identity. A single-use
challenge expires after 15 seconds. The proof binds the attempt, both enrollment IDs,
both OS boot IDs and either the exact challenged work and proven subset or a reboot
claim. Under lock the kernel verifies the proof and compares the outstanding debt with
the challenged snapshot before committing. A verified boot change clears all local
debt on that original enrollment. On the same boot only exact proven stops settle.
A fresh credential, an echoed challenge or a missing key proves nothing.

The device deletes the key on local erasure or after the kernel confirms final settlement.
If continuity evidence is lost, the owner can retire the work as uncertain. No old command
is replayed. These keys are independent of the removed owner passkeys.

### Host process containment (amendment of 2026-12-14)

Reviewed platform host services must keep every descendant in containment. Plugin review
checks how the service launches, tracks and reaps children. Deliberately leaving containment
by starting a detached session, double-forking or reparenting violates the contract. Each
tree stop needs a durable queue fence and an exact receipt for the service, placement and
tree after exit. A launcher exit alone cannot settle its trees.

On Linux, start each host service and its trees in a systemd user scope when available.
Otherwise use a dedicated cgroup v2 subtree delegated to the device. If neither is available
at launch, use process groups and sessions as on macOS. Record the selected mechanism
with the work. For a cgroup, verify that the whole group is empty. An unreadable group
cannot be downgraded to a process-group check after launch.

On macOS and the Linux fallback, track the session and process groups together with
each recorded member's PID and start time. For same-boot settlement verify that all
recorded members exited and all required containment receipts exist. Missing receipts
and ambiguous PID reuse leave work owed. The mere possibility of an unrecorded escape
does not block settlement. A user command that intentionally daemonizes outside this
tree may survive a same-boot stop on these systems. The cgroup covers this case on Linux
when available. A verified reboot of the original machine remains the strongest proof.

**Amendment (2026-12-19, #1556):** the paragraph above does not apply to /8 legacy work.
The /8 worker recorded no containment and no receipts, and the upgraded device usually looks
long after the leader died, so an unrecorded escape cannot be ruled out. On Linux and macOS
alike, /8 legacy work settles only after a verified reboot; on the same boot it stays owed
and the device tells the user to restart the computer.

The capability detail shows the reported mode as cgroup or process group. Protocol 9
carries it in the optional `hello.program.containment` field. A `containment` event can
lower the displayed guarantee to `process-group` during a connection. Missing data
means unknown. These reports never authorize work or prove that a process stopped.

## Removal and release

A fresh migration drops signing keys, signed operations, proof columns, signing-only
indexes and the signature approval kind. Discard legacy grants and pending signature
work without converting proofs into authority. Preserve audit history, ordinary approval
evidence and applied migrations. Remove signing routes, caches, jobs, SDK methods and
exports, device key files and commands, plugin metadata and client ceremonies. Update
Platform exclusions, checks, SDK report and changesets, bilingual UI, operator docs and
skills. The plan lists the exact surfaces. No legacy reader, shim or dual protocol.

Merge 4.2a, 5.1d and 5.1c first, then integrated phase 3, then one cumulative version PR.
Publish the cumulative SDK RC, pin consumers and verify matching plugins and server
before releasing the device last. Each local-agents release changes the daemon files.
Explain in release and operator notes that each new digest requires fresh owner consent
on each device, in addition to deployment-wide super admin revision review (#1940).
The owner confirms remotely within the local ceiling. The demo can tolerate downtime. Drain old work and
reset demo authority before cutover. Old clients must upgrade and owners reconfirm.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

Replace the three Device access lines in place, preserving the skill link and line budget.

> **Device access (`ctx.deviceAccess`):** only the acting owner on their own device. Human
> session approvals, scoped automatic grants, local login ceiling. Platform plugins only
> for host services. Owe dependent stops transactionally. [writing-device-providers](../../../.agents/skills/writing-device-providers/SKILL.md)

Keep org scope and forced RLS, transactional intents and outbox, worker-only scheduling,
human Platform exclusions, SDK API reports and changesets, English model text, zh/en UI,
checked test lists and immutable migrations.
