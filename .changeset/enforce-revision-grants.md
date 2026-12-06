---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": minor
---

Extension admission is enforced by revision grants (extension permission model plan task 1.5a,
part 1). An extension loads only when its exact revision (version and package digest) has a live
grant that covers it; the legacy permission snapshot no longer admits anything. A required
bootstrap or config-declared revision without a serving grant stops the kernel from starting
(`BootstrapStartGateError`, naming the revisions, the batch hash and the command to run), and so
does a required plugin whose package cannot be read. An `auto` grant does not count in the official images or with `NODE_ENV=production`: it is shown as
needing review, is no continuity source, and a person's review (or the operator CLI) retires it and
records the next generation. `extensionPermissions.autoApprove` also grants a required install a
super admin moved off its pin. A replica is bound to the grant of exactly the revision it serves
(`extension_replica_status.serving_sha512`, migration 0244), so a replica still running an older
package of the same version never borrows a newer one's grant. Isolated deployment config schemas
accept the `purpose` annotation. `capybara extensions approve` requires `--review-hash`.

Upgrading is a one-time stop-the-world step at this milestone: review and approve the bootstrap
batch (`capybara bootstrap review`, then `capybara bootstrap approve --review-hash <hash>`) and
re-approve any other installed extension in the admin console before serving.

A grant revoked key by key keeps those revocations through a new review; a review that would
reopen it with every key revoked is refused with the restore command, and a bootstrap entry in
that state is named in the start gate's `--restore` list instead of reopening unaudited. The
operator's `--restore` of a full-access key is copied into every affected org's audit log
(`extension.permission_keys_restored`). On an isolation host (`docker/isolation-host`) init now
has the isolation config, so it applies the isolation profile's bootstrap preseed and readies the
granted extensions' database logins before the serving roles start.
