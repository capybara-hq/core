---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

The super admin manages extension database logins from the admin console in split database mode.
The extension page says "Database login not ready" with the cause and a Retry while the login keeps
the extension off, and shows the login's state among the facts. `POST
/api/v1/admin/extensions/:name/db-login/retry` retries the login reconcile (Platform operation
`extensions.retry-db-login`). "Uninstall and delete data" (`POST
/api/v1/admin/extensions/:name/delete-data`, session only, body `{ "confirm": "<name>" }`) turns
the extension off, then uninstalls it and writes the purge confirmation in one transaction; a
failure after the disable returns `extension.purge_incomplete` and running it again resumes. It
never deletes a catalog plugin: while a declaration, a required install or any catalog plugin of
any owner still ships the extension it is refused before any write (`extension.purge_blocked`,
each plugin listed), and `GET /api/v1/admin/extensions/:name/delete-data` lists those blockers for
the web confirmation, which links each plugin to its own delete. The Platform operation
`extensions.delete-data` returns the same check and only opens the confirmation. The extension
list returns `dataKept`, the uninstalled extensions whose data is kept, which the Plugins page
lists with their own page, and `extensions.platform-get` reads their login state.
