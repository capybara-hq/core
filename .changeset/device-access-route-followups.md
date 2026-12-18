---
"@capybara-hq/kernel": patch
---

A viewer's panel request stops as soon as its route's client leaves or the invocation ends, not
only at its timeout, in process and for an isolated child. An isolated child passing a viewer
scope outside its route is refused `not_owner`, as in process, with the same text.
