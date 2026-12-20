---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
---

E2B create finality (#2312), behind the device provider fixture. An E2B create writes its intent
first: the reservation, a pending intent with its request digest and a reconcile job, capped at
one pending create per device and four per org. The send has a database-time budget; a definite
reply binds and a definite E2B refusal retires, and anything else stays pending. The
`device-create-reconcile` worker job waits for the database fence, claims the intent, looks the
allocation up by its marker with its own key version and adopts only this request's sandbox,
settles no effect when there is none, and hands several (or a foreign echo) to cloud erasure
recovery with a `create_multiple` orphan record. Failed lookups back off; 20 failures or 7 days
end the create unresolved. New metrics: `capybara.device.e2b_create_intents`,
`e2b_create_refused`, `e2b_create_settled{outcome,by}` and `e2b_create_reconcile_failures`.

`startFakeE2B` gains `dropReplyNext(match)` (the effect happens, the reply is lost) and
`GET /sandboxes/{id}`.
