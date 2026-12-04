---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Bootstrap review and approval (extension permission model, shadow mode). `capybara bootstrap review [--print-review]` shows the permission review of every bootstrap pin and config-declared extension with its batch hash, and `capybara bootstrap approve --review-hash <hash>` exchanges the hash for the revision grants in one transaction, refusing a stale hash. A matching `bootstrap.approvedReviews` preseed is applied by `bootstrap approve` and at start, audited as operator (config). The start logs a missing required approval with the hash and the command, without refusing. An extra-manifest npm pin, such as Google sign-in, runs in process under an explicit server full-access grant of its exact revision (#1371). `extensionPermissions.autoApprove` now grants with source `auto` and a startup banner, and the setting is refused in the official images and with `NODE_ENV=production`. The testing package adds `grantPackageRevision` and `approveBootstrapReview`.
