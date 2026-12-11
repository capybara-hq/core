---
"@capybara-hq/kernel": patch
---

An isolated identity source whose deployment config is marked `platformOnly` on its root object (the
SDK's documented form, e.g. Sign in with Google) is no longer refused at sign-in start and setup
probes: the identity policy's client, secret and public fields count as platform only by their own
mark or by their top-level key's level, as org levels read it.
