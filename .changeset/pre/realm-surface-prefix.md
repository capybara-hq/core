---
"@capybara-hq/kernel": patch
---

The execution realm decision and forcing key retirement look up a surface permission by its whole
key when the key has no `:`, instead of cutting off its last character.
