# Required store warm authorization

[Design](../specs/2026-12-24-storage-warm-grant-design.md)

The runtime coordinator owns the following changes. Each needs independent
review. No external API, shared contract or authorization change is in scope.

## 1. Characterization and expected failure (test only)

Preserve the eight-case run at 3c3a8ff7e. In isolated-storage-startup.dual.test.ts
and storage-warm-window.ts, hold a real positive deployment warm read. Commit
one sibling status, refresh the candidate epoch and prove the row is unchanged.
On the old product require the original live denial, no capacity attempt,
no activation, no probe or publication and normal cleanup before classifying
a missing recheck. A harness failure or timeout is inconclusive. The new
publication expectation needs a real second read and successful startup.

Keep the stable single read. Distinguish revoked authority from a different
but still eligible identity. After a positive recheck, separately advance the
epoch again, hide freshness only from that warm continuation, drain the host,
or hold delivery through the original warm timeout. Require independent
evidence of each injection and no serving lane. A missing second read cannot
satisfy these controls. Do not attribute any historical CI failure.

## 2. Future kernel change (high risk, separate review)

In host.ts reuse the startup comparator from prepareStorage and checkWarmGrant.
Use internal request ownership in isolated/lanes.ts to match the actual
deployment group, cutover reason and original verifier signal for the
lifetime of one seed. Preserve the demand signature and scheduler fences.
Never infer eligibility from a plugin name or staging alone. Stop for review
if exact ownership requires a shared interface or a wider grant.

Before shipping, run the complete startup file, storage readiness, reload
and epoch controls. Add focused exclusion checks for a different candidate,
an occupied slot, non-storage and ordinary warming, org and personal lanes,
and the shorter verifier deadline. Check that cancellation cannot issue a
third read or hand off a late result. Keep the existing restart and recovery
gates. A kernel change requires its own changeset.

## Evidence boundaries

After the fix, even the stable single read must use the initial predicate.
The old stable result predates this requirement. Every crossing except the
explicit old single-read failure must reach the second SQL decision before
startup settles. A successful publication also needs the exact returned
promise to fulfill, followed by a fresh E2 observation inside the same warm
call before it authorizes. Check both outcomes with the real comparator.

Hold the late read until demand rejects with the original deadline reason
while the verifier is live. A verifier abort or startup completion first fails
the control. Then release the read and observe queued reactions, startup
settlement and cleanup for any serving start. Promise fulfillment alone
cannot establish that all internal continuations finished.
