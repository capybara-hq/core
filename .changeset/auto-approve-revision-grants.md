---
"@capybara-hq/kernel": patch
---

`extensionPermissions.autoApprove` (development and tests only) now also records an `auto`
revision grant (source and authority `auto`, audited as `extension.revision_granted` with actor
`auto`) for each enabled install whose revision has none, full access included, and promotes it;
required (bootstrap) installs keep being granted with their batch by the bootstrap review. A
revision without purposes is skipped with a warning. The grant store refuses an `auto` grant in the
official images and with `NODE_ENV=production`, in addition to the config refusal. Shadow mode: the
legacy snapshot still decides admission.
