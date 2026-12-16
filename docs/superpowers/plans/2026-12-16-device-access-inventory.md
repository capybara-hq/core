# Device access inventory implementation plan

Follow the [design](../specs/2026-12-16-device-access-inventory-design.md) and
[phase 5.1e](2026-12-04-extension-permission-model.md). This is a private kernel slice.
Keep all three Browser operations in the inventory. Only the listing has a request and
result parser here. No operation is reachable from an isolated extension.

## Task 1 — inventory and existing refusal (high risk)

- Add `packages/kernel/test/extensions/isolated-device-access.test.ts` and list it in
  `packages/kernel/test/unit-tests.json`. Use the real `assertIsolatedSection` with an
  admissible control and the same section declaring device access. Require the specific
  trusted-execution refusal. No application, database, mock authority or grant issuance.
- Write an independent table expectation from SDK `DeviceAccessCtx`, the wrapper in
  `ctx/create-ctx.ts` and backend preconditions. Include every method, the precondition,
  completion mode and scope. Check named versus any-service requirements, host operations,
  read versus withdrawal and grant versus revocation. Distinguish void from promise returns.
- Observe the missing inventory failure, then implement the table under
  `packages/kernel/src/extensions/isolated/codecs/device-access.ts`. Use a closed key set
  checked by TypeScript against `keyof DeviceAccessCtx`. Keep it private and declarative.
  Neither a method name nor a valid argument may stand in for a grant.
- Prove that removing a Browser method or treating a withdrawal as a new grant fails.
  Restore the implementation and repeat the focused tests before independent review.

## Task 2 — pure listing and failure validators (high risk, after Task 1)

Use only the same test and codec files plus a kernel patch changeset. Start each group
with a failing assertion, implement, then restore and verify the positive controls.

1. Use strict JSON and the existing control frame bound before parsing. Accept a listing
   with the three specified fields only. Reject extra authority fields, forged method
   names, noncanonical references, invalid service names, accessors, inherited data,
   oversized inputs and exotic prototypes. Never resolve a handle.
2. Compare listing fixtures with the backend projection and live query order. Cover empty,
   singleton and maximum lists, both port boundaries, each source, UTC timestamps and
   database classification. Reject duplicates, sparse or unsorted arrays, excess entries,
   invalid dates, unknown fields and inconsistent flags. No use of local time to infer expiry.
3. Reuse `parseDeviceError` in `device-provider-errors.ts` and narrow to access errors.
   Test both SDK consent reasons, missing details, unknown reasons, misplaced details,
   prompts, stack, cause, unsafe diagnostics and non-access failures. Keep the original
   refusal when no details exist. Never forward a raw exception.

## Verification and handoff

From the task worktree root run:

```sh
export CAPYBARA_TEST_NO_SHARED=1 CAPYBARA_TEST_WORKERS=1
pnpm exec vitest run packages/kernel/test/extensions/isolated-device-access.test.ts --maxWorkers=1
pnpm exec biome check packages/kernel/src/extensions/isolated/codecs/device-access.ts packages/kernel/test/extensions/isolated-device-access.test.ts packages/kernel/test/unit-tests.json
git diff --check
```

Record assertion failures, restored passes, exact revisions and file hashes separately.
Check that no product module imports the new codec. Run type checking and the repository
fast check before pushing, then the normal PR checks and isolation workflow on the same
head. Require independent review of the trust boundary. Leave real calls, owner binding,
revocation races, multi-replica evidence, Browser deployment and 5.3a for later decisions.
A pure validation pass cannot satisfy those gates.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Keep SDK dependency direction, device ownership and existing isolation admission unchanged.
- Use English comments and test names, register the unit file and include a kernel changeset.
