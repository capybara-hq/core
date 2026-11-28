# Browser site access implementation plan

Core portion of #1134. Design: [Browser developer tools](../specs/2026-11-29-browser-dev-tools-design.md),
§§5–6 and §11. The browser plugin uses the released SDK after this change. The issue stays open
until both plugin waves are released and verified.

## Wave 1 · Contract and durable grant store

- Add the SDK permission bit, bounded ask, action set, call approval and grant views. Wire the
  manifest parser, approved permission snapshot/keys and platform review label. Validate canonical
  HTTP(S) origins at the kernel boundary, exact service name and action, and byte-independent
  character caps. Update API reports and permission tests.
- Add the site-grant migration, schema and transactional service in the device-access domain.
  Scope each query to the org, personal device, approved service and root conversation. Cap the
  live rows, serialize creation/revocation with the root lock and use the caller's transaction
  for approval and conversation deletion. Expire through the maintenance sweep. Verify revocation,
  cap, stale and concurrent decisions, owner checks and unattended reads.
- Keep the grant interface independent of pipeline and web fields. A row is returned as
  `{ origin, action, source: "human", expiresAt }`. An approved call carries
  `{ action, origin, detailSha256, source }`. The daemon receives neither a kernel grant token
  nor an input-provided approval.

## Wave 2 · Request, review and approval

- In device access, reuse existing call scope association and owner/root/device resolution.
  Reject undeclared or superseded callers. Expose read and revoke over the owner-checked scope.
  Raise one bounded ask from the active tool scope, replacing earlier reports from the same call.
- Add `site-access` to the crossing classifier, treating unattended and non-owner calls as
  unavailable before resolving an approver. Subagents under Full access require model review.
  Keep the prompt bounded and record review outcome without script content outside the approval.
- Add logged site approval detail, scope validation and the transaction that records the human
  decision and optional grant. Re-run the preserved call once, seeded with the exact origin,
  action and detail hash; never honor approval shaped by the tool input. Test one decision
  and one re-run across replicas and ensure denial, expiry and re-run failure return cleanly.

## Wave 3 · User surface and verification

- Add the bilingual approval UI, exact origin and action context, disclosure for long script,
  and the session button only when offered by the kernel. Test rendering and the two choices.
- Run API report generation, SDK/kernel/web changesets, fast check and focused integration,
  replay, permission and approval suites. Review trust-boundary changes on their own before
  PR and release. The plugin's second wave binds the released contract to daemon-side checks.
