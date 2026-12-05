---
"@capybara-hq/testing": patch
---

`prepareRlsTestDb` provisions each registered extension's login through the worker's reconcile
path (`ExtensionDbLoginReconciler`, as init's pass runs it) with the test database's own
non-superuser provisioner, so the enforce suites and the plugins' two-org enforce tests run on
logins made exactly as in production: the reconcile seals the first password, provisions the
login, its schema and the provisioner-owned handoff table, records them and audits the login. The
reconciles of one process use one logical database of the run's shared Valkey (a container of
their own when sharing is off), never a test kernel's.
