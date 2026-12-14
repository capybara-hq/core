---
"@capybara-hq/kernel": patch
---

Isolated deployments now validate numeric exclusive minima, two reviewed identifier patterns
and whole-field secret string maps. **OpenAI-compatible endpoint names longer than 4096
characters fail deployment validation in isolation.** Shorten any longer names and update
their matching key entries before switching to isolation. Tool inputs and connector endpoint
schemas keep their existing rules.
