---
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Isolation host CPU weights for a load harness Engine (#1519): `docker/isolation-host/setup.sh
load-engine --engine-unit UNIT --engine-config FILE --engine-socket PATH` installs the same four
slices as `engine`, sets the given Engine's `cgroup-parent` to `capybara-lanes.slice` and adds a
`Slice=capybara-kernel.slice` drop-in to its unit, restarting it only when something changed and
it runs no containers; nothing else of the production setup. The three options must name one
Engine (the unit's `ExecStart` passes the config, the socket is served by it, canonical paths),
never the default or the production one (also by Engine ID). `rollback-load-engine` puts back the
original daemon JSON byte for byte and any slice file that existed before, and removes the
drop-in and the other slices unless the production Engine is installed. The isolation-load
reference host steps run both test dockerds as units and use it; the harness's placement errors
name it.
