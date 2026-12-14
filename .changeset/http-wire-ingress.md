---
"@capybara-hq/kernel": patch
---

Count extension HTTP response bodies once at their compressed wire size across isolated and in-process execution. Count in-process uploads by bytes sent, including streamed bodies.
