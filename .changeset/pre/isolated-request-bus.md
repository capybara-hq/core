---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Isolated extensions can call `ctx.bus.subscribe` inside a call (#1519 P3.2), so an SSE route that
subscribes per request (example-board's `GET /ui/events`) works on the isolated tier instead of
answering 500.

- A subscription made inside a call belongs to that call: its events reach only the child and the
  call that hold the stream, and it ends with its unsubscribe, the call (the client went away, the
  request aborted or settled) or the lane (crash, drain, recycle, revocation or disable). Publishes
  still cross replicas through the kernel bus. Topics and the `permissions.bus` gate are those of
  setup subscriptions.
- An isolated stream route whose client goes away while the stream waits for its next chunk now
  ends at once (its body is cancelled); before, the invocation outlived the kernel's cancel grace
  and the kernel ended the whole lane, failing the lane's other calls.
- A call holds at most 32 such subscriptions (`ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL`) and a
  lane 256 (`ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE`); past either the subscribe throws an error
  naming the limit and what to do.
- When an isolated call fails in the extension's own code, the kernel's warn log
  `Isolated RPC handler failed` now carries the child's error message (`childMessage`: first line,
  control characters removed, at most 300 characters), redacted and rate-limited as the
  extension's own log lines are (the call's secrets, the org's log window). It never reaches the
  caller, an event or an audit record; an identity source's refusals are never logged.
- `@capybara-hq/testing`: the `isolation-http` fixture has member routes `GET /bus/events` (an SSE
  stream of topic `board`), `POST /bus/publish` and `GET /bus/many`.
