# Retiring uncertain work by enrollment

An owner who signed in on a replacement computer can have unfinished work from several
enrollments on one device. The owner needs to acknowledge each group separately without
deleting the device. The [continuity contract](2026-12-13-remove-signing-design.md)
still applies. Only verified settlement can prove that a process stopped.

## Owner decision

Under the existing owner and enrollment locks, partition outstanding operations by the
original enrollment, including revoked enrollments whose only evidence is the journal.
Use the recorded epoch on durable records when consent is absent. Never substitute the
replacement's epoch. Validate placement, binding and host identities before including
them. A reused tag or service name alone cannot establish ownership. Keep work recorded
as unknown at cutover separate from every known enrollment.

Return one actionable group at a time in deterministic order. The machine consent read
keeps the existing retirement decision and adds a separate summary of origin and counts
of operations, enrollment debts, services and private hosts. Distinguish cloud work from unknown cutover records and flag unknown epochs.
The owner sees the summary
and the consequences before confirming. Keep identifiers and the fence out of visible
copy. Refresh after success so the next group requires another explicit decision.

The session-only POST still accepts only the machine identifier (possibly null) and
fence. Bind the fence to the actual records even when an enrollment still has a legacy
handshake identifier. Recompute the selected snapshot under lock and reject an obsolete decision with
the existing conflict. If work remains but no group is safe to identify, expose
`retirementUnsupported` without a decision and distinguish this case on POST with
`device.retirement_unsupported` (409). Do not offer a destructive fallback.

Only the reviewed group is acknowledged and audited. Preserve unrelated obligations,
replacement authority, and the distinction between uncertainty and a stop receipt.
No replay, new permission, device deletion or change to the continuity protocol.

## AGENTS.md rules touched

Device access stays bound to the acting owner and a human session. Keep org scope,
transactional audit and outbox effects, and database locks across replicas. Web uses
existing design components, query invalidation and English and Chinese messages.
No repository rule changes.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
