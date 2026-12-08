---
"@capybara-hq/testing": patch
---

Dual-replica kernels report unscoped org queries to the test file when `CAPYBARA_TEST_UNSCOPED_REPORT_DIR` is set (the repository's test setup sets it), so the unscoped-query guard covers queries made in replica processes.
