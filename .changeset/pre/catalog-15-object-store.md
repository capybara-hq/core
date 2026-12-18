---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

Permission catalog 15 marks `object-store@1` isolatable, so the brokered `object-store-s3` can
require an SDK that knows the mark. The kernel holds object storage in process until it pins that
build (#2204): placement, admission and forcing-key retirement still treat `object-store@1` as not
isolatable, and the review hashes change only with the catalog version.
