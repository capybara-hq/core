---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

Allow up to 10 MiB of files per device service spec in both isolated and full access extensions.
Request and reply messages still allow 8 MiB each. Transport rates and device frame limits
still apply. Extensions exceeding the file limit now receive the total size and how to reduce it.
