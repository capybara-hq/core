---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-sdk": patch
---

An isolated connector's credential origins are found through the kernel's wrappers of the provided
connector (the provides gate and the in-flight tracker), so a connection with credentials no longer
fails with "declares no endpoint field that may receive them". Schema marks are read through the
schema instance: `connectorEndpointJsonSchema` and `configJsonSchema` keep `credentialOrigin`, `hot`,
`ui` and `description`, and the kernel's config fields keep `secret`, when the schema comes from
another zod instance than the one converting it.
