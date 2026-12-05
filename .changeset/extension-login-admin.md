---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

The super admin manages extension database logins from the admin console in split database mode.
The extension page says "Database login not ready" with the cause and a Retry while the login keeps
the extension off, and shows the login's state among the facts. `POST
/api/v1/admin/extensions/:name/db-login/retry` retries the login reconcile (Platform operation
`extensions.retry-db-login`). "Uninstall and delete data" (`POST
/api/v1/admin/extensions/:name/delete-data`, session only, body `{ "confirm": true }`) turns the
extension off, deletes the catalog plugins that ship it, then uninstalls it and writes the purge
confirmation in one transaction; the web asks the super admin to type the extension's name, and
the Platform operation `extensions.delete-data` only opens that confirmation. Declared, required
and built-in extensions are refused before anything changes. The extension list returns
`dataKept`, the uninstalled extensions whose data is still kept, which the Plugins page lists
with their own page for the deletion's progress and "Delete data".
