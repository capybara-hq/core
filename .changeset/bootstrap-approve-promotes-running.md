---
"@capybara-hq/kernel": patch
---

`capybara bootstrap approve` (and a matching preseed or `autoApprove`) now makes a granted pin the install already runs its approved revision and clears its candidate, as an approval in the admin console does. The permission inventory no longer reports a pending candidate equal to the running revision. Migration 0256 repairs installs an earlier approval left that way.
