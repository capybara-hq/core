---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The platform model gateway admits Anthropic's `GET /v1/models/{id}` (the SDK's `models.retrieve`)
for isolated revisions: one path segment in the model id grammar, no query, the same origin,
prefix and `x-api-key` placement. In `model-provider.stream` the id must be the call's own
model. In `model-provider.listModels` it must be one of the configured `models`. Without a
catalog only the list GET is available. A placement declares it with the path prefix `/v1/models`.
