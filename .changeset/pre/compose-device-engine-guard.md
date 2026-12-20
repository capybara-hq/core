---
"@capybara-hq/capybara": minor
"@capybara-hq/kernel": patch
---

Docker Compose routes Docker devices through the device-engine guard: `device-engine-guard` (the
kernel image, non-root, on no network) is the only service that mounts `/var/run/docker.sock`, and
`sandbox-proxy` (HAProxy uid 99, the device-docker ACL v2) reaches only the guard's Unix socket. New
required `.env` values: `CAPYBARA_DEPLOYMENT_ID`, `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET` and `CAPYBARA_DOCKER_GID`, plus the
guard's copy of the caller secret in `secrets/device_engine_caller_secret` beside `compose.yaml`
(0400, owned by uid 10003; `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET_FILE` names another file).
`sandbox-proxy` and the guard run read-only, and `sandbox-proxy` mounts
`sandbox-proxy/haproxy.cfg` from beside `compose.yaml` instead of an inline config, so copy that
file with it. The guard's key volume
`device-engine-key` must be excluded from backups. The isolation overlay wires the peer probe
(paired mode). `pnpm check:compose-sandbox` checks the rendered Compose models (now also `read_only`).

The kernel's bootstrap marketplace pin moves to the plugins commit that ships the guard-route
`haproxy.cfg` (2a65171, the merge of capybara-hq/plugins#569), and device-docker to 0.1.0-rc.44,
the version that commit lists.
