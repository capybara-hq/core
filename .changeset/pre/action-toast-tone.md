---
"@capybara-hq/web": patch
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/plugin-client": patch
"@capybara-hq/kernel": patch
---

Allow UI actions to return `tone: "error"` for refusal toasts in schema views and client components. Toasts without a tone still indicate success.
