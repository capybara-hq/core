---
"@capybara-hq/kernel": patch
---

Harden the isolated device-local work pipe (test seam only): a sent request with a lost, withheld
or forged answer is reported as an unknown outcome, an exec whose answer cannot fit its budget is
refused before any frame, and only the device owner acts on the machine (a worker only stops work).
