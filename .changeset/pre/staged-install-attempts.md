---
"@capybara-hq/kernel": patch
---

Warm enabled isolated extension upgrades on participating replicas before publishing the new install. Keep the previous version active if preparation fails or review is still pending. The maximum revision drain is 600 seconds.
