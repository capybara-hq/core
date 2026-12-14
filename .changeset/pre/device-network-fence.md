---
"@capybara-hq/plugin-sdk": minor
---

Reserve `SandboxHandle.networkFence` for the kernel's committed device generation.
Every provider declaring `egressAllowlist` must atomically fence network publication
using the existing create fence and this handle field on later rules-bearing calls.
Keep the high-water mark across replacement and fail closed on stale or missing tokens.
