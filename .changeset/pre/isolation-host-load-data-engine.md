---
"@capybara-hq/capybara": patch
---

Isolation host load harness test dockerd (#1519): `docker/isolation-host/setup.sh load-engine` takes
optional `--data-engine-unit`, `--data-engine-config` and `--data-engine-socket` for the harness's
test dockerd and sets its `cgroup-parent` to `capybara-data.slice`, so the harness's PostgreSQL,
Valkey and HAProxy run in the data slice (its unit stays in `system.slice`, no drop-in). They follow
the Engine options' rules (canonical paths, the unit's `ExecStart` passes the config, the socket is
served by it, never the default, dedicated or harness Engine, also by ID), and the dockerd restarts
only when its config changed and it runs no containers. `rollback-load-engine` puts its daemon JSON
back byte for byte, and refuses without the options while that change is recorded. The state
directory `/var/lib/capybara-load-engine` and its per-unit directories are now created `0700`, as
the dry run prints (they were `755`).
