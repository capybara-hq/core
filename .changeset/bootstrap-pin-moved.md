---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

A rolling upgrade that moves a bootstrap pin no longer unloads the plugin. A kernel now trusts a bootstrap install on its own pin or on a pin of the deployment's latest completed bootstrap run (checked against that pin's integrity), so replicas of the old and the new kernel both serve it on either pin; an earlier pin is not trusted. A bootstrap install on any other version is reported pending (`bootstrap_pin_moved`, shown on the platform plugin page with the CLI and web steps to the pin) instead of failed (`import_failed`). A run of `capybara bootstrap --manifest <path>` makes that manifest's pins trusted until the next run: run only a released manifest.

The bootstrap step no longer moves an enabled install to a pinned revision that has no grant while the serving one has one: the install keeps serving, the pinned package is stored for the review, and the run is not recorded done. A start retries it after applying a matching `bootstrap.approvedReviews` preseed (or `autoApprove` outside production); `capybara bootstrap` exits 1 and says to approve the batch first.

`@capybara-hq/testing`: `createDualReplicaHarness` takes `fixtureTrust: false` (the replicas run the kernel's own trust admission), and `startExtraReplica(roles, { bootstrap | bootstrapManifest })` starts a replica with another bootstrap manifest.
