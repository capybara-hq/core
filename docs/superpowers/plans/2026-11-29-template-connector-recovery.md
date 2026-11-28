# Template connector recovery implementation plan

Issue #815. Design: [Template connector recovery](../specs/2026-11-29-template-connector-recovery-design.md).

1. Reproduce the skipped list followed by a stale re-enable in catalog integration tests. Cover a
   later list removing the need to enqueue, and enable through the org, platform and plugin.
2. Add the optional endpoint-change timestamp and set it on effective endpoint changes. Share the
   stale-list decision across the three status transitions and owe the existing tool list in the
   current transaction. Run the connector drift and catalog tests.
3. Reproduce an unavailable provider rolling back the template switch. Add an opt-in deferral
   on the interactive switch path, owe the existing ensure job, and verify that once the
   provider is available the job makes the connector with the normal readiness rules.
4. Add the kernel patch changeset. Run focused integration tests, quick verification and an
   independent review, then open the issue-linked PR.
