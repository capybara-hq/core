---
"@capybara-hq/kernel": patch
---

The isolated grant read reuses a prepared plan on scoped kernel pools (`db.rls` scoped or
enforce). It was planned anew on every cold admission: its SQL contains `count(*)` and is longer
than 4,096 characters, and the plan reuse refused both. Plan reuse now allows `count(*)`, and each
connection may prepare up to 4 reads longer than 4,096 characters (none over 32,768). The grant
read tests its required keys with one `?&` instead of one `?` per key, so every plugin shares one
statement shape.
