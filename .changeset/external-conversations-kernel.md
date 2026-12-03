---
"@capybara-hq/kernel": minor
---

Run external conversations through `conversation-target@1` providers (local agents spec, Part 2):
`GET …/conversation-targets` lists what serving providers offer per personal device; a first
message with a `target` creates a conversation of kind `external` (migration 0226: `external`,
`external_state`, `external_delivered_seq`; `agent_id` nullable) bound to a device the target lists,
with start options checked against that device (`conversation.target_fields`) and messages limited
to the external text limit. The kernel never runs it: `start`, `send`, `answer`, `stop` and
`deleted` are owed through the outbox (`cap-external-calls`) and delivered in order under a
per-conversation lock with a stall sweep; the provider mirrors through `ctx.conversations`
(`appendExternal`, `setExternalState`, `streamExternalText`). A target's request posts a personal
inbox item. External conversations appear in lists, groups (one per target), search, `@` mentions,
retention and the Platform tool, with their activity taken from the reported state.
