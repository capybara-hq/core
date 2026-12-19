---
"@capybara-hq/capybara": patch
---

Add `capybara relogin residual`, a super-admin operator command that lists (dry run by default)
and with `--apply --reason` erases terminal device replacement decisions whose personal device is
gone, which otherwise block every account erasure until their org is purged.
