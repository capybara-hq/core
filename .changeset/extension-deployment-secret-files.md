---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Read extension deployment string fields at startup from `CAPYBARA_EXTENSION_CONFIG__<EXT>__<KEY>_FILE`. Remove the direct variable when using a file. Compose now mounts the S3 credentials in private files for kernel containers. Protect rendered Compose output because it includes the SeaweedFS server identity.
