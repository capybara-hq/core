---
"@capybara-hq/kernel": patch
---

Isolated extensions: a request carries a PostgreSQL lease token only when the revision's
kernel-derived permission set has tables. Pre-issued tokens have their own cap of 16 per lane,
and tokens the child asks for keep all 32 of theirs. The child asks for a new token only when
the lane refused the pre-issued one (`28000`).
