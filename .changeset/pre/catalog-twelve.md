---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Permission catalog 12 admits connector@1, web-fetch@1, declared HTTP routes and UI embeds
to isolation. Other server full-access reasons still apply. Pause approvals of affected
revisions while replicas run different catalogs. After all replicas upgrade, the kernel
retires obsolete server full-access reasons. Rolling back may require a new review.

Before upgrading the kernel, upgrade and review any independently managed Jina installation
at 0.1.0-rc.16 or earlier, including extra pins, to 0.1.0-rc.17 or later. Without its reader
credential placement, isolated web fetch fails with an authentication error. The shipped
bootstrap already pins rc.17.
