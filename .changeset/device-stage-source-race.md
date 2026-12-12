---
"@capybara-hq/device": patch
---

Staging a private runtime file is now atomic: two commands starting at once no longer fail with
"Runtime source identity mismatch", and a copy damaged by an earlier crash is replaced.
