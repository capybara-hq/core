---
"@capybara-hq/capybara": patch
---

Fix the isolation-host Compose overlay: init no longer fails to start with `unknown config key initBootstrapApprove`. The overlay's switch that leaves the bootstrap review preseed to the kernel start is now `INIT_BOOTSTRAP_APPROVE` (no `CAPYBARA_` prefix: the kernel reads every `CAPYBARA_*` variable as config and refuses unknown keys, and a failing init kept api, worker and gateway from starting). A new check, `check:compose-env` (part of `pnpm check`), refuses any compose file that gives a kernel service an unknown `CAPYBARA_*` variable.
