---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Record platform audit events (`account.token_created` and `account.token_revoked`) in the same transaction when personal access tokens are created or revoked, with token metadata (`tokenId`, `name`, `scope`, `expiresAt`) and without token plaintext or hash, and add zh/en audit action labels in the web app.
