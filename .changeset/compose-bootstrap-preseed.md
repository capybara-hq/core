---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The Compose quickstart preseeds the bootstrap review: `docker/compose.yaml` sets `bootstrap.approvedReviews` to the batch hashes a fresh deployment of the release's pins has (without and with the isolation overlay, recorded in `docker/bootstrap-preseed.json` and recomputed by `pnpm version-packages`), and init runs `capybara bootstrap approve`, so a fresh `docker compose up -d` needs no approval step. A deployment whose plugins were approved at an earlier revision has another hash: init reports it and goes on, and the start logs the hash and the command (see docs/deploy/upgrade.md). Set `CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS='[]'` to turn the preseed off. The start now warns about a preseed that matches nothing whatever is pending. The kernel exports `freshBootstrapReview` and `bootstrapPinInputs` to compute a fresh deployment's batch hash without a database.
