---
"@capybara-hq/testing": patch
---

The isolation-load harness runs its sibling-replica revocation check on the grant epoch: it drops
the sibling's hints and periodic revalidation, checks that the org switch-off advanced the epoch,
waits for a `refused` call and reports the epoch. Its Engine guard process gets the repository
tsconfig (it failed to start without it), and `CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1` makes its
self-test fail instead of skipping without the isolation profile.
