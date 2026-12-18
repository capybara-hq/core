---
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Isolation host CPU weights for a load harness Engine (#1519): `docker/isolation-host/setup.sh
load-engine --engine-unit UNIT --engine-config FILE --engine-socket PATH` installs the same four
slices as `engine`, sets the given Engine's `cgroup-parent` to `capybara-lanes.slice` and adds a
`Slice=capybara-kernel.slice` drop-in to its unit, restarting it only when something changed and
it runs no containers; nothing else of the production setup. `rollback-load-engine` restores the
recorded `cgroup-parent` and removes the drop-in and, without a dedicated Engine, the slices. The
isolation-load reference host steps run both test dockerds as units and use it; the harness's
placement errors name it.
