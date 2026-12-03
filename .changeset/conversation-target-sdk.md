---
"@capybara-hq/plugin-sdk": minor
---

Add the extension point `conversation-target@1` (`ConversationTarget`, `ExternalEvent`,
`parseExternalEvents`, `EXTERNAL_EVENT_LIMITS`) for plugins that run conversations on a person's own
devices, and the `ctx.conversations` methods `appendExternal`, `setExternalState` and
`streamExternalText` for a provider of it.
