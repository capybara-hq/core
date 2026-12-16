# F12 — Enable outside-sandbox consent when confirming auto mode

#1556, baseline `849bc303a`. Apply [I4](2026-12-13-remove-signing-design.md#what-the-owner-approves)
to [D1](2026-12-15-device-grants-without-duration-design.md#one-owner-decision).
Today `Grant.tsx` disables the choice until the owner visits device settings.
`Delegations.writeGrant` checks the declaration and local ceiling, while execution also
requires live server consent. One owner confirmation can satisfy both requirements.

## What the owner confirms

Use the existing scope dialog for Approve for me and Full access, including scope edits.
This covers a new root conversation at first send, an existing root from any current entry
point, and a separately reviewed automation task revision. A task never inherits the
conversation decision. Preserve the two profiles' review rules and the existing defaults.

| Outside-sandbox choice | Effect of confirmation |
| --- | --- |
| Unavailable under the provider declaration or local ceiling | Block expansion. Keep scope removal and exit available. |
| Unselected | Leave the device switch unchanged. |
| Selected, server switch already on | Use the current consent without writing another one. |
| Selected, server switch off and local ceiling allows it | Show in the confirmation summary that this also enables the server switch for this device across the owner's targets and that it stays on after leaving auto. Enable it with the displayed grant only if no other target would gain access. |

The switch alone approves no command. Only the displayed target gets this delegation.
Opening, editing or cancelling the dialog writes nothing. For a new conversation the
decision takes effect only on successful creation with the first message. No extra prompt,
duration, host-service consent, private host, directory or per-call approval follows from
selecting outside-sandbox access.

## Prevent activation of other grants

At this baseline an unrevoked delegation can include `outside-sandbox` while the server
switch is off. Opening it for conversation A could silently enable conversation B or an
unattended task. On **every** off-to-on transition, including first enable, apply one
kernel check in the transaction that writes consent.

| Writer | Delegation allowed to gain access |
| --- | --- |
| Auto confirmation through first send, profile change or device delegation (including task edits to grant scope) | Only the exact delegation being confirmed or replaced at its checked revision for this root or task revision. First send has no prior delegation. |
| Device settings (`OwnerDecisions.change`) | None |
| One-command approval (`ApprovalsService`) | None, even for the command's own root or task |

Under the device write lock, check the complete set of unrevoked, untimed
`device_delegations` for the org, owner, device and current machine and epoch. Block if
any other scope includes `outside-sandbox`. Include idle targets and future starts.
Never rely on a page of results, active runs or whether dispatch succeeds today.
Fail closed if scope or identity cannot be established. Revoked rows, dated rows
excluded by D1 and proven different enrollments cannot gain access from this switch.

On conflict reject the whole action. Leave consent, grants, mode and pending approval
unchanged, with no successful decision audit, first message or dispatch. Tell the owner
to review grants on the device, remove outside-sandbox access from conflicting scopes,
switch those conversations to Request approval or revoke those task grants, then review
and retry the original action. Keep these reductions available while the switch is off.
Restoring access for a removed target requires its own fresh confirmation.

**Trade-off for review.** This can block a settings change or a single command until the
owner resolves the conflict, even for an idle task. It avoids silently broadening access
or revoking unrelated work. No bulk change or automatic retry occurs.

## One decision under the owner's authority

Use the authenticated human session and current org membership with approval authority.
The account must own the personal device, its live enrollment and the target. Preserve
task acting-account checks. Neither a supplied owner ID, a token, an agent, an admin role
nor an unattended run can supply this decision on someone's behalf.

For outside-sandbox access, carry the reviewed switch state and revision alongside the
grant in both `DeviceGrant` and `DelegationInput`. When off, include explicit intent to
enable it. Preserve these fields through the device-page conversion to a profile decision.
Bind the decision to the current org, owner, device, machine and epoch. Use the latest
revision including a revoked record, or zero only if none exists.
Keep this one-time intent out of persisted delegation scope. A profile, scope kind or
existing grant alone never implies intent. A client without these fields can use an already
active switch. If the switch is off, reject its outside-sandbox grant and require fresh
review. Reject enablement without the matching choice.

Within the existing org-scoped transaction, serialize with device consent changes and
target changes in the established lock order. Choose device write authority up front
for any possible enablement. A device write currently takes a shared root lock.
Conversation enablement needs both device and root writes in one ordered acquisition
to satisfy `setModeLocked`. Never upgrade a held lock or weaken the root assertion.
Serialize all delegation inserts and scope edits with that check through commit.
Every grant writer must verify active
consent or pass the same guarded enablement before storing outside-sandbox scope.
Concurrent writes cannot slip a new delegation between the check and the switch write.

Recheck ownership, provider availability, enrollment, ceiling revision and pending
reductions, the reviewed consent state and
revision, and all applicable D1 checks including profile, preview, grant and task versions.
Check before any unchanged-scope return. Enabling the switch for an unchanged scope
still requires the check, consent write, publication and audit. Reject stale decisions without retrying against
newer authority. Two confirmations of the same off revision cannot both enable it.
A stale confirmation cannot undo a concurrent withdrawal, even after an intervening
enable and disable. Preserve D1 idempotence for unchanged live decisions.

Commit the existing `device_owner_consents` change, target grant, applicable profile or
first-message creation, authority publication, audits and owed outbox work together,
before dispatch. Publish the switch change at device scope even for a root decision.
A failure rolls everything back. Never issue a separate settings write from the browser.
Record `device.owner_consent_changed` only on a real transition, with the session actor,
device, enrollment, kind and revision. Link it to the target and grant revision in the
same decision. Keep the existing delegation and profile audit history.

## First-message retries

Preserve `createWithMessage` deduplication by org, account and `clientMessageId`.
Include the reviewed switch fields and enable intent in the existing request hash.
Resolve a committed match before applying any permission decision. After a lost response
return the existing conversation and message without repeating creation, grant, consent,
audit or dispatch, even if the owner has since left auto or disabled the switch.
A changed request under the same key conflicts. Concurrent duplicates commit at most once.

## Withdrawal and verification

Leaving auto, narrowing scope or ending the target follows D1. Withdraw the affected
authority and stop work that loses coverage. Preserve independent decisions, other targets
and the device switch. Explicit device switch withdrawal still invalidates affected
authority across targets and owes the existing stops. Enrollment loss and ceiling
reductions retain their existing effects. Raising a ceiling or enabling the switch later
cannot restore withdrawn grants. Keep command review and live checks at admission and send.

- Web tests cover blocked, off and on states, disclosure in both locales, cancellation,
  and the exact decision sent from first send, existing conversation and task controls.
- Kernel tests cover owner-only access, missing intent with the switch off, reuse when on,
  stale enrollment or revisions, concurrent withdrawal, and rollback after a failed grant.
  Verify the consent, audit, publication and target binding on success.
- With the switch off, seed a dormant grant on another root and separately on a task.
  Test all three writers, including a task confirmation against a dormant root and a
  one-command approval on the same target. Assert atomic rejection, then narrow or revoke
  and retry successfully. Race a scope write against enablement across replicas and
  verify no unreviewed target gains access.
- Lose the first-send response, withdraw consent and replay the same `clientMessageId`.
  Verify no reopening or duplicate effects. Change the intent under that key and expect
  conflict. Race identical sends and verify a single committed decision.
- Exercise an in-scope command under the chosen profile, then leave auto and verify the
  dependent stop and retained switch. Verify explicit device withdrawal separately.

## AGENTS.md rules touched

- Device access and platform operations keep human consent on session-only routes and
  enforce the local ceiling. No new token or platform operation can widen authority.
- Multi-replica discipline keeps org scope, transactional writes, durable stop work and
  shared authority checks. The web uses existing HTTP mutations and bilingual design UI.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
