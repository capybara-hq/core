# One grant recheck during cold storage warmup

## Decision

A replica's first loaded report can advance the deployment grant epoch even
when the required store's authorization is identical. The startup checks
around prewarm already pin that identity (#2401). The intervening demand
check currently discards a positive read across that change and stops.
Keep discarding that result. Allow one independent authoritative read.

Only the actual deployment cutover of the unpublished required store in a
cold, non-personal startup qualifies. Require no org, closed worker gates,
the same live candidate, lanes, readiness gate, original verification
signal and empty registry slot. Exclude install staging, reload, recovery,
published instances, ordinary warming and other providers. A staging flag
alone is insufficient. Bind eligibility to the exact in-flight warm request
and discard it on completion or cancellation. No ambient grant or cache.

The initial check pins the identity from admittedApprovalCovers. Compare
against it on the warm read and any recheck. A denial, exception, unverified
identity or missing freshness is final. If a successful read starts at E and
ends at a different fresh E2, recheck once on the primary under E2. Require
the same authority and ownership before and after each await and at warm
handoff. E2 must remain fresh and unchanged. Never reset the original
three-second demand limit or the verifier's shorter remaining deadline.
Cancellation, shutdown, slot changes and late completions cannot open a lane.

Success permits only normal capacity admission. Preserve initialization,
activation, private probe authorization and release, final grant and readiness
checks, publication and the two subsequent startup verifications. No retry
of a failed probe, deadline extension or fallback is added by this change.

## AGENTS.md rules touched

- Isolated extensions fail closed. PostgreSQL remains authoritative and
  the grant epoch, identity comparison and revocation bounds stay intact.
- Container coverage stays in the listed dual-replica file. Use barriers
  and real status transactions, with no sleeps or test-specific timeouts.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
