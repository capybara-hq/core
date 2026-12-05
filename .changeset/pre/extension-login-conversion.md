---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
"@capybara-hq/capybara": minor
---

The one-shot schema transfer becomes the conversion from one login to split roles
(`convertToSplitRoles`, run by `capybara migrate` with `db.extensionProvisioningUrl`, a superuser,
and `db.provisionerUrl`). In one transaction under the schema migration lock it creates each known
extension's login or adopts the existing `cap_ext_*` role whose comment marks it, grants it to the
provisioner `WITH ADMIN TRUE, INHERIT FALSE, SET TRUE`, revokes other roles' memberships in and
database privileges other roles granted an adopted login, transfers plugin schemas, hands handoff tables to the provisioner, writes
`extension_db_logins` rows with owed reconciles and records the `split` marker; a database already
in split mode is left alone. It never reads password files. The operator provisioning path
(`provisionExtensionRole`, `createProvisionedExtensionSchema`, `provisionExtensionHandoff`) and
`db.extensionEffectRelayLogin` are removed. `capybara extensions db-login reconcile` (new) reconciles
every active login one at a time; it exits 1 only when a required bootstrap extension's login is
not ready and warns about any other (that extension stays off). Compose `init` runs it after
`bootstrap approve`. `capybara migrate` and the reconcile need `db.provisionerUrl` in split mode.
Split mode's preflight also refuses any database of the cluster, the Capybara one included, that
grants `CONNECT` to PUBLIC, naming the exact `REVOKE` statements. `capybara migrate` in split mode
leaves extensions whose login is not ready to the host. `@capybara-hq/testing` revokes PUBLIC
`CONNECT` on the test databases it creates. The reconcile refuses (`role_attributes`) a login
another role than the provisioner is a member of, and `db-roles.sql` no longer grants `CONNECT` to
extension logins.
