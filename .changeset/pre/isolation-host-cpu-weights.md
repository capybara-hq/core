---
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Isolation host CPU weights (#1519): `docker/isolation-host/setup.sh engine` installs
`capybara.slice` (`CPUWeight=1000`) at the cgroup root and inside it `capybara-kernel.slice`
(400), `capybara-data.slice` (400) and `capybara-lanes.slice` (100, with the existing sandbox
caps), and sets the dedicated Engine's `cgroup-parent` to `capybara-lanes.slice` (it replaces
`capyiso.slice`). `compose.isolation-host.yaml` puts the kernel roles, the guard and HAProxy in
`capybara-kernel.slice` and PostgreSQL and Valkey in `capybara-data.slice`. `preflight` checks the
weights, that a probe sandbox lands in the lanes slice and where each running container sits.
Security agents, `docker.service` and `containerd.service` are untouched. The isolation-load
harness refuses a `--reference-host` run outside `capybara-kernel.slice` or with other weights,
and the capacity report records the cgroup weights the run used.
