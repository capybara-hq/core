---
"@capybara-hq/kernel": minor
---

Expand `conversation_events` in migration `0215` with nullable `org_id`, `conversations`
`UNIQUE (id, org_id)`, a `NOT VALID` composite foreign key to `conversations(id, org_id)`, and the
dark `org_scope` RLS policy (short locks only). Populate `org_id` in event append and full-run
replay insert paths, and add the worker-only batched `EventOrgBackfillJob` maintenance job to
backfill existing and rolling-window `NULL` rows in committed 5,000-row batches.
