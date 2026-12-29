# Review one service start from the owner's setup action

Refs #2410. The maintainer accepted the device dialog preview on 2026-12-29.
This applies to explicit setup in a plugin page. First messages keep their
[existing waiting path](2026-12-29-local-start-approval.md).

## Journey

A device owner starts setup. If that action needs review, the platform
opens the matching device and presents its existing owner dialog. Identify
the computer, service, scope, outside-sandbox execution, account, duration
and exact file digest. Explain the host switch. Focus Cancel on open.
Cancel or Escape returns to the originating setup without a decision.
Keep a separate way to deny on the device. On approval, return after the
decision succeeds and read current setup state. The existing approval job
owns startup. A saved decision need not mean the service is ready.

Ordinary navigation, reload, history traversal and background updates never
ask the owner to approve. Keep manual review available if the action lost
its context or the user navigated away. No home-page prompt.

## Correlation

Use the exact start decision selected or created by the committed prepare
operation. Reusing it preserves expiry. Carry a reference for this request
only, outside plugin inputs and results. The optional HTTP response member
`hostReview` has `deviceId`, `intentId`, `service` and `digest`. It grants no
authority. Require an organization session, component setup action with
matching device, and no conversation or agent scope. Ignore ambiguous,
late or uncommitted outcomes. Do not derive a request from a missing-consent
error, matching timestamp or the single visible row.

Consume once in trusted Web code for a deliberate interaction in the
still-current page. Restore only a trusted in-app location. Never take
a plugin return URL or render its text as consent. Read the device and
pending decisions as the signed-in owner. Match the exact ID, service
and digest, enforce eligibility and expiry, and keep the submit-time
checks and server validation. Invalidate stale review on replacement,
ownership change or query failure. A conflict cannot authorize a different
request. Leave the ordinary fallback intact for clients without the hint.

## AGENTS.md rules touched

- Keep owner-only approval interactive. No new automatic grants, changes to
  placement retirement, message replay or access to another account.
- Correlation lives only for one action. Shared decisions remain in scoped
  PostgreSQL under the existing lock. No change to the outbox or SDK.
- Web consumes the HTTP API and uses design components and localized text.
  Existing design and permission checks continue to apply.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
