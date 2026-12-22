# Testing a fresh kernel-built E2B template

Only in an approved test team, set `CAPYBARA_TEST_E2B_API_KEY` and explicitly set
`CAPYBARA_TEST_E2B_BUILD=1` for one invocation. Leave sweep mode unset. The suite spends
account resources and keeps the new private template. It creates a sandbox from that alias,
checks the agent digest and removes the test sandbox. Run with the build deadline included.

```sh
pnpm exec vitest run packages/kernel/test/sandbox/e2b.live.test.ts --hookTimeout=1260000
```

# Cleaning up an interrupted E2B live test

A killed runner can leave a sandbox paused indefinitely. From the repository root,
load `CAPYBARA_TEST_E2B_API_KEY` only inside each command. The example uses a local
test environment file. Check that the sweep test runs, since it skips without the key.

```sh
(
  set -a
  . ~/.capybara-test.env
  set +a
  CAPYBARA_TEST_WORKERS=2 CAPYBARA_TEST_E2B_SWEEP=list pnpm exec vitest run packages/kernel/test/sandbox/e2b.live.test.ts -t 'sweeps interrupted live runs'
)
```

This lists running and paused sandboxes with a valid `w2312-<UUID>` run marker.
Confirm the run is yours and has stopped. Replace the placeholder with its entire
marker. Wildcards are refused.

```sh
(
  set -a
  . ~/.capybara-test.env
  set +a
  CAPYBARA_TEST_WORKERS=2 CAPYBARA_TEST_E2B_SWEEP='delete:w2312-<UUID>' pnpm exec vitest run packages/kernel/test/sandbox/e2b.live.test.ts -t 'sweeps interrupted live runs'
)
```

The sweep requires an unambiguous listing, reads the sandbox again to match its ID
and ownership marker before deletion, and verifies absence. Repeat the list command
to check the result.
