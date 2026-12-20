---
"@capybara-hq/kernel": patch
---

`ctx.models.embed` now refuses an input whose kernel token estimate (ASCII characters ÷ 4, one
per other UTF-16 code unit) is over the model's `maxInputTokens`, with `ModelError("invalid_request")`
before any `model.request` hook or provider call, on in-process and isolated providers alike. The
estimate undercounts dense ASCII; the provider's own error remains the backstop for those inputs.
