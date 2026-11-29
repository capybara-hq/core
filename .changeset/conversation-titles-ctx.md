---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
---

Expose each conversation's current `title` (`string | null`, generated or user-set) on
`SubjectConversation` returned by `ctx.conversations.bySubject`, within the existing visibility
rules.
