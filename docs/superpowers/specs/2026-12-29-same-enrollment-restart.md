# Recover a sealed local service after an owner-confirmed OS restart

Part of #2410. This narrowly extends the stop rule in
[owner decisions](2026-12-13-remove-signing-design.md). The ordinary path still
requires exact daemon receipts. An interrupted daemon may never be able to
write them. Reporting a service as restarting forever leaves an owner with no
way to use the replacement they approved.

## Trust decision

The maintainer accepts the original enrollment's pinned continuity key,
a verified change of OS boot, exact work correspondence and a separate
interactive declaration that the owner restarted the original computer.
The software evidence alone cannot exclude a complete transfer of machine
state. Explain this limitation before confirmation. Never accept copied or
restored state by design. Do not claim hardware attestation. Do not let a
declaration compensate for missing evidence. No command, service approval,
mode grant, login, key rotation or message replay follows from the proof.

Scope the first delivery to personal macOS devices on a single active
enrollment and the platform local-agents.agents service. Require a sealed
superseded placement and a nonempty bounded set of stopping local conversation
trees. Verify every tree. The motivating case has three. Never use a count
as identity. Exclude command journals, legacy work, revoked enrollments,
delegated work and unrelated services. Keep existing same-boot and revoked
enrollment settlement separate. Ordinary recovery by exact receipt wins
when available. A changed set invalidates uncommitted evidence.

## Before the restart

The owner explicitly requests preparation from the trusted device page.
A passive page visit never probes the computer. Older devices without the
negotiated feature remain fenced. Installing a compatible binary must not
require replacing the blocked daemon. Check the original evidence before
any launcher cleanup can discard it. Never ask for a restart until both
sides have durably recorded an eligible preflight.

Under the existing device, authority and enrollment locks, capture the owner,
org, personal device, original machine, pinned verifier, epoch, authority
revisions, old boot, placement ID, generation, digest, seal and exact ordered
work set. Include tree, instance, binding and revision, conversation and
accepted launch evidence per row. Require matching dispatched launch decisions
and accepted launches on that placement. A pending ID can be a stop fence
alone. Unknown dispatch, ambiguity, mixed owners, missing or additional rows,
an active handoff or pending work outside the allowed scope prevent recovery.
Invalidate changes away and back. Preserve the old boot separately from the
mutable machine hello. Disable preparation if the key was ever lost or changed.

On the authenticated device serialize with service operations and the
startup sweep. Check the original placement, matching private launcher token
and boot, exact pending and stopping sets, no unsent work, correct enrollment
and closed admission. Keep the token local. Refuse an occupant or active
launch. Persist a private, versioned, bounded snapshot before losing any
evidence. Acknowledge preparation only after durable storage and a verified
single-use challenge with the original pin. No snapshot created after a
boot change can stand in for the original. Expire incomplete attempts and
allow cancellation without changing the existing stop obligations.

## After the restart

Before confirming launcher exit or removing its records, retain the exact
restart cause against the prepared record. Confirm an actual changed v4 OS
boot UUID, matching original launch and complete tree identities. Reject
missing evidence, ambiguous identity and active occupants. A daemon exit,
sleep, elapsed time or a new connection cannot substitute for an OS restart.
Never delay regular cleanup to manufacture evidence. If capture fails, keep
the trees blocked and explain the missing prerequisite.

Verify a fresh proof from the same registered device. Only the owner may
review the original device name and identifier, service and affected
conversations. Label the separate action as confirming a full restart of
the original computer. No default check, plugin-provided consent, CLI,
background approval or platform token. Cancel or a changed session closes
the pending review. Bind the POST to one opaque server review. Do not
accept any scope from the form. Issue another fresh challenge after the
owner responds. The human review has its own lifetime. Each device challenge
lasts at most 15 seconds. Domain-separate the proofs from enrollment debt,
bind phase, nonce, scope, row set, old and new boots, live session, review
and expiry. Recheck the current clock after all lock waits.

## One decision and recoverable delivery

Commit once under the same locks after revalidating the complete authority,
pin, review, live session and exact work. Record a distinct audited OS restart
decision, consume the attempt and owe the exact per-row deliveries through
the same transaction. Preserve the old launcher evidence until the decision
is durably correlated. Never synthesize ordinary daemon receipts.

Before that commit, session replacement invalidates the confirmation. After
commit a fresh authenticated session may fetch only the same decision with
unchanged authority, boot and identity. Persist its exact local correspondence
before acknowledging any row. Interrupted delivery must resume idempotently
without a second decision. Retain the fence during partial delivery. Require
all matching acknowledgments and a finished device journal before the
existing retirement path can proceed. Revalidate the independent service
permission for any replacement. An expired confirmation or a stale packet
cannot affect a successor. Close out durable data under the existing device
and account erasure rules. Never log raw proofs, private identifiers used as
secrets or conversation content.

## AGENTS.md rules touched

- Keep extension authority separate from owner-only device control. The SDK
  owns closed transport schemas and API reports. No generic plugin operation.
- Use scoped transactions, forced RLS, deterministic outbox work and shared
  persistence across replicas. Keep migrations immutable.
- Use localized Web design components and the existing interactive approval
  exclusion from platform tools. Maintain the original grant boundary.
- Test isolated synthetic devices first. A real upgrade, reboot and recovery
  require separate permission from the owner.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
