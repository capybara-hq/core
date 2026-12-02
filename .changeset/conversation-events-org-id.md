---
"@capybara-hq/kernel": minor
---

Expand `conversation_events` with nullable `org_id`, a validated composite foreign key to
`conversations(id, org_id)`, a batched backfill from `conversations`, and the dark `org_scope`
RLS policy, and populate `org_id` in event append and full-run replay insert paths.
