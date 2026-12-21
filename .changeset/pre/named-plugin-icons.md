---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/plugin-tools": patch
"@capybara-hq/plugin-client": patch
"@capybara-hq/kernel": patch
"@capybara-hq/design": patch
"@capybara-hq/web": patch
---

Declare named light and dark icons in plugin.json and use them in conversation targets and plugin page avatars. Conversation target providers must replace image URLs and inline data with a declared icon key or omit the icon. Existing conversations without a stored key show a neutral avatar.
