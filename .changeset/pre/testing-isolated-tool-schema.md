---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Export the kernel's `assertIsolatedToolSchema` check from `@capybara-hq/kernel` and re-export it
from `@capybara-hq/testing`, so plugin test suites can validate their tool input schemas against
the exact isolated tool-schema subset without copying it.
