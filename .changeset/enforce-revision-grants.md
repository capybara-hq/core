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
super admin moved off its pin. `capybara extensions approve` requires `--review-hash`.

Upgrading is a one-time stop-the-world step at this milestone: review and approve the bootstrap
batch (`capybara bootstrap review`, then `capybara bootstrap approve --review-hash <hash>`) and
re-approve any other installed extension in the admin console before serving.
