---
"@capybara-hq/capybara": minor
"@capybara-hq/kernel": patch
---

Docker Compose routes Docker devices through the device-engine guard: `device-engine-guard` (the
kernel image, non-root, on no network) is the only service that mounts `/var/run/docker.sock`, and
`sandbox-proxy` (HAProxy uid 99, the device-docker ACL v2) reaches only the guard's Unix socket. New
required `.env` values: `CAPYBARA_DEPLOYMENT_ID`, `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET` (given to
the guard as a 0400 Compose secret) and `CAPYBARA_DOCKER_GID`. The guard's key volume
`device-engine-key` must be excluded from backups. The isolation overlay wires the peer probe
(paired mode). `pnpm check:compose-sandbox` checks the rendered Compose models.

The kernel's bootstrap marketplace pin moves to the plugins commit that ships the guard-route
`haproxy.cfg`.
