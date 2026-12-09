---
"@capybara-hq/kernel": patch
---

Extension calls, ctx.models and ctx.dialIn requests, isolated invocations, cron runs, external conversation and service event deliveries, title and suggestion calls, channel file reads, blob puts, review and vision calls follow their long-lived signals through listeners that end with the call instead of AbortSignal.any composites, which kept weak references and finalizers on those signals until a major collection.
