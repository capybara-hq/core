---
"@capybara-hq/plugin-sdk": patch
---

`counter@1` has one registration type, `CounterProvider`: at least one of `readUsageCounters` and
`report`, and an optional `configured`; `COUNTER_PROVIDER_METHODS` lists them. On the isolated tier
these are the only methods a counter may offer: a custom method is refused when it registers. In
process, custom methods keep working.
