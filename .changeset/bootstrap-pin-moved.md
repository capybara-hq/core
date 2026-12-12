---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

A rolling upgrade that moves a bootstrap pin no longer unloads the plugin. A kernel now trusts a bootstrap install on its own pin or on any pin an earlier bootstrap run of the deployment recorded (checked against that pin's integrity), so replicas of the old and the new kernel both serve it on either pin. A bootstrap install on a version no trusted pin names is reported pending (`bootstrap_pin_moved`, shown on the platform plugin page with the update to the pin) instead of failed (`import_failed`).

The bootstrap step no longer moves an enabled install to a pinned revision that has no grant while the serving one has one: the install keeps serving, the pinned package is stored for the review, and the run is not recorded done. A start retries it after applying a matching `bootstrap.approvedReviews` preseed (or `autoApprove` outside production); `capybara bootstrap` exits 1 and says to approve the batch first.

`@capybara-hq/testing`: `createDualReplicaHarness` takes `fixtureTrust: false` (the replicas run the kernel's own trust admission), and `startExtraReplica(roles, { bootstrap | bootstrapManifest })` starts a replica with another bootstrap manifest.
