---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-sdk": patch
---

Add scoped isolation codecs for directory paging, web search, and file preview rendering. Directory
and web search configuration probes can return a promise. Incomplete directory scans preserve
unseen members, and isolated preview reads are limited to the selected file's declared size.
