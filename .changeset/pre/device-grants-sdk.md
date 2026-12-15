---
"@capybara-hq/plugin-sdk": minor
---

Move owner device admission to protocol 10. Owner commands carry their authority source, and service admissions no longer carry grant deadlines. Remove deadline refresh controls and bind settlement proofs to the new protocol. The device pairs local service admissions with `dispatchGeneration`. Daemons check it against `SERVICE_DISPATCH_GENERATION_FILE` before dispatch.
