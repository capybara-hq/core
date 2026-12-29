---
"@capybara-hq/kernel": patch
---

Keep outstanding local Stop requests visible after job handoff. Track command and goal read attempts independently so a late result cannot replace a newer request.
