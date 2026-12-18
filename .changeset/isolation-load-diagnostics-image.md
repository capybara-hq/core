---
"@capybara-hq/testing": patch
---

The isolation load README states that the runtime image must come from the kernel's commit when
diagnostics are on, since traced calls ask the child for its pauses (#1519).
