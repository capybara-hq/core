---
"@capybara-hq/web": patch
"@capybara-hq/design": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The admin agent detail lists its connectors, pending connectors and sub-agents as compact one-line
rows: the connector's icon (else its initial), its name linking to the connector's admin detail,
its slug, and its state, with 停用 and 待配置 in the warn tone. The admin agent read returns each
connector's `setup` and `icon`. ItemList plain rows take a mono `code` and a `warn` status tone.
