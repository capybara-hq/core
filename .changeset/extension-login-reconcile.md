---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
"@capybara-hq/capybara": minor
---

Split database mode now provisions extension logins itself. Approving or enabling an extension
desires its login active; disabling it or uninstalling it while keeping its data desires it
disabled. Each change bumps the login's generation and owes the `cap-extension-db-reconcile` job
(`extension-db-reconcile-<name>-<generation>`) in the same transaction. The worker's reconcile
brings the login, its schema and the provisioner-owned handoff table to the current desired state
through `capybara_provisioner`, under the extension's lock. It records the handoff table's OID and
owner, and only then marks the login ready. The worker role therefore requires `db.provisionerUrl`
in split mode; `api` and `gateway` never need it. An extension whose login is not ready stays off,
with the cause in its replica status (`reason: db_login`) and in the admin view's `dbLogin`.
`capybara extensions db-login rotate <name>` rotates a password intent first and recovers from a
crash before the promotion. The relay claims only from the recorded handoff relation; a missing
or replaced table raises the health alert and owes a repair. A refused password retries at most
once per extension every 30 seconds on a replica, and when neither password works the reconcile
re-asserts the verifier (`extension.db_login.verifier_reasserted`). Data is purged only with a
super admin's confirmation bound to the login's generation, after the owed handoff rows settle.
Migration `0241` adds the reconcile and handoff columns. `@capybara-hq/testing` provisions test
logins through the provisioner and returns its URL with the split-mode config.
