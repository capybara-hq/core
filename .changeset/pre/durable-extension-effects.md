---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
---

Add durable extension effects for inbox posts, triggers, and queued work. Pass a stable `idempotencyKey` and the extension database transaction to stage an effect with its domain write. Existing one-argument `ctx.triggers.emit(event)` and `ctx.inbox.post(item)` calls remain available for one release. The kernel derives a key from the validated effect and logs a deprecation warning on first use of each method by an extension instance. Update callers to pass an explicit key before the next release.
