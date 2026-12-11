---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
"@capybara-hq/capybara": patch
---

New config `http.host` (platform-only, default `0.0.0.0`): the address the kernel's HTTP server listens on; a gateway's default internal address uses it when it names one address. Kernels started by `@capybara-hq/testing` (`startTestKernel` / `testKernelConfig`, the dual-replica and isolation-load replicas) listen on 127.0.0.1 unless a test sets `http.host`.
