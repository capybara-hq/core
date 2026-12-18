---
"@capybara-hq/kernel": patch
---

Isolated model listings: on a ready lane, a listing now ends at `models.listTimeoutMs` (it got
the 5 min transfer limit, since a listing's result travels as a streamed transfer); the lane cold
start budget covers only the lane start. The listing's limit is a required part of its resolution,
and a listing without one is refused (#1519).
