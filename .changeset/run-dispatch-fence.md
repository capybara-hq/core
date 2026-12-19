---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Recheck the active execution claim at tool and model dispatch and require transactional writes under a run fence. A replaced worker cannot record sandbox lifecycle changes or archive tool results.
