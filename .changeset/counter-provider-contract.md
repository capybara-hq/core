---
"@capybara-hq/plugin-sdk": patch
---

`counter@1` has one registration type, `CounterProvider`: at least one of `readUsageCounters` and
`report`, and an optional `configured`; `COUNTER_PROVIDER_METHODS` lists them. The provider object
may carry only these functions, its prototype chain included (helpers live outside the object): on
the isolated tier any other function is refused when the counter registers.
