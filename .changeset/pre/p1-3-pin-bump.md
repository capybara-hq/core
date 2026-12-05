---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The bootstrap pins move to the official plugins that declare a purpose for every permission, route their egress through `ctx.net` (or declare `permissions.fullAccess.rawEgress`) and carry provenance (plugins commit 77336d5; object-store-s3 0.1.0-rc.15, file-preview 0.1.0-rc.8, device-docker 0.1.0-rc.38, device-local 0.1.0-rc.25, todo 0.1.0-rc.21, the model providers, connectors and jina). The Compose quickstart's bootstrap review preseed is regenerated and now grants the whole batch on a fresh `up`. object-store-s3 0.1.0-rc.15 reaches its endpoint through `ctx.net`, so the bootstrap preflight now refuses a private object-store endpoint without an `object-store` alias (the Compose files ship it), and the CLI's object store (`capybara bootstrap`'s second pass, which stores the builtin plugins' skills) gets the kernel's guarded `ctx.net` for the platform. device-docker defaults to gVisor (`runsc`): the Compose files set `runtime: runc` (override with `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` once gVisor is installed). See docs/deploy/upgrade.md.
