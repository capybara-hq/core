---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
---

Declare reviewed credentials for model discovery, chat, embedding and image generation.
Model call options carry cancellation for discovery and credential presence for isolated
calls. The kernel reserves request budgets for these operations. Model providers still
require server full access until the isolation rollout reaches this point.
