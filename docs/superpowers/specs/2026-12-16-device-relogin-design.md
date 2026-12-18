# Finish local verification before replacing a device enrollment

Refs #1556 · D1 Task 8 · Design baseline `d28bc9669`

## Decision

Keep `capybara-device login --url <deployment-url>` and browser selection. For an
existing personal local device, confirmation authorizes **one proposed replacement**.
Only the original computer can finish it, after verifying shutdown and durably
staging the complete new login. Keep the logical `deviceId`. This resolves the
remote choice in the separate logout design, now
[the accident-model logout design](2026-12-18-device-logout-accident-model-design.md)
(it supersedes the unmerged `device-logout-stop` draft at `9df8ac8f5`).
Local exclusion and proof are prerequisites owned by that separate work.

At the design baseline, `dial-in/auth.service.ts` calls `machines.issue` inside `confirmIn`.
That revokes the active machine before Redis parking, one-time delivery and
`commands/login.ts` learning the ID. Even `abandon` only revokes the successor.
Move the entire replacement transaction past those failure points. This guarantee
covers invalidation caused by login. Independent owner or security revocation
remains effective and invalidates the attempt.

## One additional finish step

1. **Select.** Bind support for deferred replacement to the authorization code.
   Use a distinct authorize route for the matched CLI so an old server fails
   before displaying a code. Reuse browser selection and polling. Leave /10 dial-in
   unchanged. For creation keep immediate issuance, unique naming and one-time
   delivery. Never infer replacement from a name collision. Install only into a
   verified unused destination under exclusion. Leave siblings alone.
2. **Approve.** Extend the browser provider choices for existing local devices
   beyond ID and name. Bind each displayed active machine A to the code, session,
   account, org, provider and device in server-held review state. Return a selection
   reference for that exact snapshot. Show the owner the target and A. Require the
   reference at confirm. A refresh cannot retarget an earlier reference. Claim the
   code once and require the same live A under the device and enrollment locks.
   Reject missing or stale snapshots and require fresh review. Record a proposal
   in PostgreSQL unique by code digest, binding that selection, program facts and
   original deadline. Tell the owner to finish on the original computer. Generate the
   fresh machine secret now and store only its hash. Park the secret once for
   the polling CLI as an explicitly pending result with the target, expected
   machine ID and connection settings. It has no machine row or dispatch rights.
   No revocation, authority change, instance reset, disconnect or connected audit
   occurs here. Failed parking, lost polling or expiry before finish leaves the
   old machine intact. Never run the issued-machine abandonment path on a proposal.
3. **Prepare locally** as below. Only after the final check send finish to the
   pinned deployment with the candidate and original credential over the private
   HTTPS request body. Match the original to the selected machine's stored
   credential hash for continuity only. Browser authorization remains mandatory.
   Neither secret enters a URL, browser, audit, log or CLI output.
4. **Commit.** Authenticate the candidate against the proposal. In one org-scoped
   transaction serialize with sign-out, lock the device, proposal and enrollment
   under the existing authority discipline and recheck expiry after waiting,
   session, active owner, membership, `agents.use`, live personal device, enabled
   provider and protocol. Under lock require exactly one active machine with
   the captured ID A, owner, org, device and original credential hash. Enforce the
   legacy settlement fence. Pass A into issuance and require exactly A revoked.
   A mismatch, no-op or zero affected rows aborts the whole transaction before
   successor insertion. Never fall through to unconditional active revocation.
   In that same transaction perform the existing
   revocation, withdrawal, debt detachment, instance reset and issuance with the
   staged hash. Record the successor machine ID, consume approval and audit once
   in that transaction. Return the outcome and IDs only. No second secret delivery.
   Two codes capturing A can both be approved. Once A becomes B, neither a second
   finish expecting A nor a delayed confirmation from a client holding A can
   replace B. Never refresh the expected identity on retry.

Enforce this at the kernel issuance boundary for every existing local target,
including direct confirm requests. Reject unbound codes, missing active identity
and attempts to change targets. Hide unavailable choices. Keep unrelated providers
unchanged. Drain old issuing replicas and outstanding old approvals before enabling
replacement. No fallback on unsupported servers, version-string trust or alternate
legacy issue path. Prevent older local writers from running during the transition,
including managed restarts. A copied secret or modified program cannot attest to
physical shutdown. The local guarantee assumes the supported program and protected
original state. Refuse in-place replacement without the original credential
and state, on another computer or after logout. Never downgrade a rejected
replacement to creation. The owner may separately choose a fresh device, or
attach to a device that has no active machine (below).

### Attach to a device without an active machine

Maintainer ruling 2026-12-18: the person may attach a login to any of their own
local devices in the org, whether online, offline or logged out. A device with an
active machine still goes only through the deferred replacement and finish above.
A device with no active machine (logged out, or its machine signed out in Devices)
has nothing to replace or settle by the original computer. The browser offers it
to both bound and plain codes, marked as attachable. Confirm then issues the new
machine straight into it, as creation does, and keeps its ID, name, settings and
conversation bindings. Under the same locks as a proposal (org, membership,
account, session, then the device), confirm re-checks the live personal device of
the same owner and provider, cancels elapsed decisions, and refuses while any
decision is pending or a machine is active. A device with an active machine is
never offered to a plain code: an older program cannot stage or finish a
replacement. Soft-deleted devices, other accounts' devices and accounts or orgs
under erasure are never offered or attached. Name collisions do not apply.

On the computer, `capybara-device login` installs the issued login into the
device's existing connection directory only when this program logged it out
completely: a finished logout record of the same device, deployment and org, no
open re-login, no credential, no running program, no unacknowledged consent
reduction and nothing the logout's cold reader finds owed or indeterminate. The
consent history and workspace stay; the login records a fresh consent as every
login does. Anything else refuses, failing closed. A refused issued credential was
never written, so the program gives it up at once through the logout endpoint;
the device shows as logged out again instead of holding an unusable sign-in.

**Lost first login.** Creation has no predecessor or pending replacement to
resolve. Losing the one-time response or failing local installation can leave
an active registration. Warn the owner and preserve any partial evidence.
Use the browser confirmation and Devices to identify the exact new org, device
and machine. After verifying it was never put into use, sign out that exact
machine in Devices and verify revocation before starting over with a new code
and new device ID. If identity or use is uncertain, stop for reconciliation.
Never guess by name, revoke a sibling or reclaim the orphan via replacement.

## Local boundary and recovery

- Before any target preparation, chmod, cleanup or consent initialization, pin the
  canonical deployment, org, device, OS account, roots, credential bytes and run
  under the logout owner of the accident-model logout design. Require its positive complete stop proof and cold
  checks, no pending logout, restart, writers or unresolved recovery dependency.
  Refuse busy or uncertain state without sending finish. Ask the owner to finish
  work, stop explicitly and verify recovery. Never auto-stop or sweep siblings.
- Start a fresh consent generation with host services and outside-sandbox
  access both off. Only new explicit local decisions may raise either ceiling.
  Unresolved reductions block finish. Keep original withdrawals, reductions,
  pending and completed receipts and recovery keys isolated with their original
  identities. Never import them as new authority or erase them during cleanup.
- Privately stage and sync the complete credential and consent pair and parent
  directories. Verify both generations. Before sending finish, durably install
  and sync a private marker binding the attempt, deployment, org, device, A and
  both generation identities and digests. Recheck identity, inventory, stop
  proof and exclusion immediately before sending. Hold through publication.
  Failure before any possible send permits discarding only verified unused
  staging. A marker on restart always means finish may have reached the kernel.

### Recover one decision

Keep a minimal durable PostgreSQL decision keyed by the unique candidate hash
with the code digest, org, device, A, outcome and committed successor ID if any.
Until permanent erasure, retain it independently of Redis, proposal expiry
and machine history. Expiry may discard approval details only after recording
cancellation under the same locks as finish. Never delete the only decision on a timer.

After a lost reply or interruption, reopen under the guard. Every entry point
must block admission and competing mutations while the marker is pending or
inconsistent. Use **resolve only** on finish with the staged secret, even after
session or code expiry. Both finish modes require a verifiable personal device
mapping to trust a retained decision, independently of current eligibility.

- With ownership verified under the device and decision locks, resolve cancels
  a pending attempt or reads the immutable winner. Return the decision and
  whether its exact A (cancelled) or successor (committed) is still current.
  A soft-deleted device with verified ownership retains its decision and
  returns `current=false`. Repeated reads never issue again.
- If the device is physically missing or ownership cannot be verified, preserve
  the pending or terminal row for reconciliation. Refuse recovery as unverifiable
  even when the candidate hash matches. Never return a trusted outcome.
- If permanent erasure removed the decision, the outcome is unknown. Never
  reconstruct it from machine history or local evidence.

Finish must lock and recheck pending state after every wait. Cancellation wins
against a late commit, including one already in flight.

- **Cancelled and A current.** Verify and retain the unchanged original pair.
  Keep the candidate available for resolve until marker removal is durable.
  Only then discard this candidate.
- **Committed and successor current.** Verify the staged pair against the marker.
  Atomically switch the generation pointer or verify an already switched pair.
  Sync its parent and verify again. Never regenerate consent on retry.
- **Unknown or superseded.** On lost contact, missing decision, damaged evidence
  or changed identity, preserve both generations and block for exact reconciliation.
  Warn that the old login may have ended. Never infer rollback from timeout,
  expiry or logout 2xx, revoke a guessed successor or retry with a fresh code.

Only for a verified decision with the expected machine still current, clear
the marker after pair verification and sync its directory.
On failed sync or uncertain removal keep admission closed and repeat recovery
from durable evidence. A visible rename alone proves nothing. Current status
is a transaction snapshot. Reauthenticate and apply pending restrictions and
stops before dispatch even after successful publication.

## Ownership and permanent erasure

The seven terminal fields remain linkable personal data. **Delete the entire
decision on permanent erasure of either the owning account or its org, whichever
comes first.** Ordinary sign-out, membership loss, device retirement and reversible
org deletion do not authorize that purge. Never copy the association into another
table, audit, receipt or job payload.

Use the existing personal device as the ownership record. Approval and commit
require a live device. Every transition to a terminal outcome must verify the
same org, device and personal owner. A soft-deleted row still supplies ownership
for cancellation and erasure. Keep this mapping immutable
until all decisions for the device are gone. Forbid reassignment, ID reuse or
physical removal with decisions outstanding. Machine history and live membership
can disappear independently. Only the org has a foreign key on the decision.
Its cascade cannot establish ownership or substitute for explicit cleanup.

### Cancel while ownership is known

In the retiring transaction, lock affected devices in ID order and cancel every
pending proposal for them, including unexpired proposals. Cover both ordinary
retirement and the direct soft delete in `orgs/offboarding.ts` for removal, leave
and directory sync. Include previously soft-deleted personal devices when
sweeping that owner in the org. Keep the existing destruction and stop targets
unchanged. A reversible org tombstone fences issuance. Restoration cannot revive
an approval cancelled during retirement.

Use one transaction-bound cancellation operation, including for expiry and
resolve. Recheck the locked row and change only pending to cancelled, clearing
`account_id`, `session_id`, `provider`, `machine` and `expires_at` atomically.
Preserve an earlier winner. A retired target is never current. Neither a late
poll nor a cached approval can recreate a decision. Never nest finish in cleanup
or treat cancellation as evidence of shutdown, settlement or debt discharge.

### Purge before losing the mapping

1. Under the existing request generation, admission and erasure fences, visit
   every org for a disabled account pending permanent erasure, including former
   memberships and tombstoned orgs. Before generic account rules, device cleanup
   or session deletion, find **all outcomes** through owned personal devices,
   including old soft deletes. Also scan pending rows directly by org and account
   even without a device, and in reverse by sessions belonging to the subject.
   A missing session alone does not hide a row. A missing device with a consistent
   pending account allows direct deletion in this purge. Never turn that orphan
   into an ownerless terminal row on resolve, expiry or retirement.
2. Before clearing evidence on any path, check any surviving session against the
   pending account. Check surviving device and predecessor or successor bindings
   in both directions for foreign org, device or owner references, including
   historical machines on surviving devices. Use the existing deployment-wide
   survivor checks for incoming links hidden by org scope. Scope mutations to
   the owning org. If A names B's session, block cleanup for **either** deletion
   order before losing the session or decision. Never guess from a name, digest
   or absent parent. An already orphaned terminal row has no trustworthy account
   attribution. Block account completion on unresolved such rows in the sweep
   and require reconciliation. Never silently skip them or assign them to the
   account being erased.
3. Discover up to 128 matching rows in candidate hash order without locking
   them. Delete pending, cancelled and committed rows only after the locked
   recheck below. Deletion itself prevents a late finish. Do not
   stage a separate cancellation that loses the lookup key. Recheck emptiness
   under lock before dropping any owner mapping. Include direct, reverse and
   device-derived references in residual checks while their parents still exist.
   Recheck before platform session deletion and at the serializable final
   account gate, including unmapped terminal decisions. Never certify completion
   from an empty join alone.
4. At irreversible org purge, after the existing destruction gates, use a direct
   org rule for every outcome, including rows without parents, before machine
   and device deletion. Preserve cross-org blockers, late checks, final locked
   residual and receipt. Either worker can drain the shared rows first. The
   other rechecks its scope and continues without recreating rows or duplicating
   effects. Keep the existing discard audits and debt checks independent.

Serialize with proposal and finish using the existing org fence and row locks.
Writers needing eligibility take org, membership and account before device,
then decision and enrollment. Cleanup takes its admission fence and org row
first where applicable. For both purges, pagination only discovers candidates.
Lock all surviving parent devices for the page in ascending device ID order
before locking any decisions. Then lock decisions in ascending candidate hash
order, including rows with missing parents under the purge fence. Recheck after
waits and repeat the page selection under lock. Verify the full candidate set,
parent mappings, scope, ownership and outcomes before mutation. If the set or
required locks changed, roll back and rediscover without advancing progress.
Never acquire an ancestor lock from a locked child. In particular, never
fetch a device for update while holding a decision lock.

An earlier commit stands until purged. A prior cancellation or purge precludes
issuance. Roll back failed batches with their progress. Resume from committed
state without skipping survivors.

After permanent erasure, both finish modes report an unknown outcome through
the existing unverifiable response. Preserve the local marker and both
generations, block admission and require reconciliation.
Never infer rollback, resend commit or start a replacement or creation on that
basis. No tombstone containing the deleted identifiers is needed.

**Integration gate against `6ef6ab7de`.** Place the unpublished migration after
0286 at the next free number. Preserve the pre-0286 fixture boundary. Extend
both sections of the [erasure map](../plans/2026-12-03-erasure-deletion-map.md)
and review the combined PostgreSQL 17 catalog before pinning its fingerprint.
Keep drift rejection, forced org isolation and explicit residual coverage.

## Existing recovery paths

Preserve the [verified /9 cutover](../../deploy/device-grants-cutover.md#switch-and-reopen).
Keep admissions closed. The /9 credential has no `machineId`. The operator
verifies the restricted cutover ledger through D and E, the original registration
at each barrier, exact drain receipts, stopped program and restart exclusion.
Only that verified handoff can replace a new-format shutdown record. During
supervised login the operator supplies the recorded device ID, machine ID A
and journal checksum from that handoff. On the same computer, OS account and
state directory the /10 CLI checks the retained deployment, org and device
against the proposal and the ledger device ID, matches the proposed A to the
recorded A and compares the journal checksum to the ledger. The kernel checks
original credential continuity under lock. Missing or conflicting evidence blocks. Neither a protocol number nor
operator input alone proves settlement. No /9 startup, /9 authentication session,
protocol edit, prior logout or new device. Record both IDs after replacement.
Reject the old credential. Inherit no grants, directory approvals or host consent,
even on identical hardware. Preserve the workspace and journal.

A known or uncertain /8 dependency blocks finish and local replacement. Keep the
original credential byte for byte for separate existing settlement, which may
reach ready and dispatch. Never connect to inspect. Verify clearance and stop
again before retrying. Preserve prior keys, placements and original machine,
boot, session, operation and tree identities for existing pre-ready challenges.
Independent #2042 debt stays owed and gates affected starts until the original
kernel transaction verifies exact evidence. Local verification, replacement,
expiry and self-reported cleanup cannot issue receipts or relabel work.

## Acceptance

Exercise lost first delivery alongside a busy sibling, stale browser selection,
zero-row revocation, missing /9 ledger, verified /9 continuity, /8 refusal
and recovery, and fresh authority on unchanged hardware. Race two replicas on one
code, two codes, sign-out, logout and resolve against a delayed finish. Reject old
clients and servers before replacement. Lose parking, polling and commit replies.
Resolve after expiry and Redis loss. Crash at every staging, marker and
publication sync. Require zero login-induced
revocations before local clearance, at most one successor per predecessor, no mixed
generation on restart and unchanged old evidence and debt throughout.

Exercise all three outcomes across 129 rows with a restart between pages.
Make hash order disagree with device ID order and change the candidate set
during a lock wait. Verify parent-first locking and rediscovery without skips.
Compare resolve on a verified soft delete (`current=false`), an orphan terminal
(unverifiable, evidence intact) and a purged row (unknown, no reconstruction).
Cover direct offboarding, old soft deletes, absent membership, missing devices
and sessions, orphan terminals, foreign references and mismatched sessions
with either account erased first. Race two replicas in both orders at real lock
barriers for approval, commit and resolve against retirement, offboarding and
account or org purge. Race device cleanup against each purge and verify that
no worker can strand a decision by removing its parent first. Race both purges
with each other. Inject failure after cancellation and after page deletion
before commit. Verify rollback of each transaction, intact unrelated owners,
no residual links or duplicate effects,
and blocked recovery after a lost reply followed by purge.

## AGENTS.md rules touched

- Keep device dependencies within the SDK boundary. Preserve owner consent and
  transactional stop obligations. Darwin assurance under #2078 remains required.
- Use org-scoped PostgreSQL with forced RLS, transactional writes and outbox
  effects. Keep human approval and credential exchange outside agent operations.
- Keep web copy localized. No new dial-in major, settlement message or legacy reader.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
