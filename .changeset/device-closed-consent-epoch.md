---
"@capybara-hq/device": patch
---

An unreadable consent file is reported as closed consent (everything never) under a fresh epoch,
kept while the file stays unreadable, so the kernel and device-local accept it as a new state and
owe the stop of withdrawn host services instead of dropping it as not newer.
