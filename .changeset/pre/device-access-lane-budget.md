---
"@capybara-hq/kernel": patch
---

An isolated child's device access uploads and answers also reserve in their lane's share of the
replica's codec sink budget (64 MiB): one lane's calls can no longer spend the budget every
other lane's codec results share.
