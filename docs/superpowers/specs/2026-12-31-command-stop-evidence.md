# Preserve per-command stop evidence across device replacement

Part of #2410. The [same-enrollment restart](2026-12-29-same-enrollment-restart.md)
requires every pending stop on the device to belong to the exact sealed set.
A revoked command can have an acknowledged journal and still have an open
provider stop record. The command outcome can remain unknown even after a
verified exit. Keep those facts distinct.

## Owner decision and scope

Keep the existing current-enrollment rule. Only an exact authenticated stop
for the original command and binding can settle it. No new kill request,
automatic recovery action, credential replacement, assumed exit, manual
clearance or substitution of a tree restart for command proof.

For a revoked enrollment, the existing debt handshake verifies the original
enrollment's proof. Carry its coverage through to matched command stops in the
same transaction as the journal and detached work. Use only the original
authority, including the existing reboot proof of that origin over a locked
snapshot. The replacement transports proof but cannot supply its own proof
for that enrollment. Never trust a count or a past completion marker as proof
of any one command.

Pin the immutable obligation, tag, exact command execution, instance and
generation, owner, epoch and original machine before challenge and at commit.
Bind the evidence to the challenge snapshot. Preserve the existing lock
order. A partial receipt can cover one tag without completing the challenge.
Settle only covered identities. Roll back together on failure. A retry cannot
extend a deadline or move a receipt to a successor. Existing background task,
private host and detached work rules remain in force. Never replay a command
or turn an unknown result into success.

A historical open stop can be re-presented for fresh original proof only
when its command and original enrollment still match exactly. No access to
the old key, missing or ambiguous evidence, unverified legacy data or an
uncertain owner retirement must leave it outstanding. Suppress both new and
replayed completion while a command stop remains open for that enrollment.
An old program may already have deleted the key after a previous completion.
Upgrade all gateways together before relying on the new behavior.

## Owner visibility

When no saved recovery takes precedence and the authenticated owner of the
eligible sealed placement has outstanding command evidence, explain the
blocker on the device page. A read-only recheck performs no device action.
Disclose no command, path, tag or machine history. Never infer eligibility
from the explanation. Prepare still resolves every source again.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

- Kernel org scope, ordered locks, transactions and exact per-owner decisions.
- Device access and sandbox stop verification, including separate enrollments.
- Existing Web queries, design primitives and bilingual owner text.
- Real isolated PostgreSQL and replica fixtures, no production cleanup.

## Data lifecycle

Keep existing erasure and retention schedules. A pending provider stop does
not grant authority to retain conversation data indefinitely. Acknowledged
historical journals can already be missing or be purged between challenge
and confirmation. Re-read the locked source before every decision. Refuse
completion when an open stop loses its source, even if an earlier proof or
completion marker exists. Never reconstruct a purged journal. A future change
to retain minimal evidence separately requires a data lifecycle decision.
