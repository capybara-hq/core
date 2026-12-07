# Abort Withdrawn Setup, UI and Service Event Calls

**Goal.** Extend core issue #1522 so the replica serving a registration ends that registration's
in-flight calls within the five-second grant epoch bound. Other calls of the same instance keep
running.

**Architecture.** Reuse the instance's `InflightTracker`, its existing withdrawal errors, and the
grant epoch fence. Enter calls with the exact grant keys that control the registration. Keep
registration tracking on the instance that supplied the handler, including across a reload.

**References.** [Core #1522](https://github.com/capybara-hq/core/issues/1522) and task 1.5c in
[the extension permission model plan](2026-12-04-extension-permission-model.md).
Base for this plan is `46ba30252`. Implementation starts after plan approval.

## AGENTS.md rules touched

- Use the existing per-revision lease and epoch path. Test on a sibling replica with the hint
  dropped so a local in-memory side effect cannot satisfy the test.
- Preserve org scope and the device-event delivery lock, retry, cursor, and transaction rules.
- Preserve existing UI, setup-check and SDK contracts. Put new dual-replica coverage in the
  existing container test. Use observable barriers and keep existing timeout limits.
- The isolated host proxies for UI and setup checks already register through `create-ctx`. Their
  existing RPC receives the handler's signal. This plan requires no changes to
  `extensions/isolated/revision.ts` or the sandbox entry.

## Key mapping

| Invocation | Keys watched by the tracker |
| --- | --- |
| Setup check | `SETUP_CHECK_KEY_PREFIX + check.id` |
| UI render | `UI_VIEW_KEY_PREFIX + id` or `UI_COMPONENT_KEY_PREFIX + id`, as selected at registration |
| UI action | The render's owning view/component key and `ui.action:<id>` |
| UI query | `UI_COMPONENT_KEY_PREFIX + id` and `ui.query:<id>` |
| Device service event | `DEVICE_HOST_KEY_PREFIX + service`, using the local service name |

A component key withdraws the component and its registered operations. An action or query key
withdraws just that operation, even when the same component has a render and both operation
handlers. A component query's request name and a UI action's action ID do not identify separate
registrations.

## Task 1. Route each invocation through the tracker

- [ ] Add the six new key prefixes to the abort list in `packages/kernel/src/ctx/create-ctx.ts`
  beside the existing map removals. Reuse the SDK prefixes and the existing `ui.action:` and
  `ui.query:` spelling. Retain the single `inflight.withdraw(aborted)` call after the removals.
- [ ] In `packages/kernel/src/setup/setup-check-registry.ts`, return `KeyedInflight` for a plugin
  check by binding its ID to the resolved instance's tracker. In
  `packages/kernel/src/setup/setup-checks.service.ts`, preserve the caller timeout, redaction
  and result validation. Map `RegistrationWithdrawnError` to an unknown result with a withdrawal
  reason and `ExtensionUnloadedError` to the existing non-running result. Keep kernel checks
  on their current path.
- [ ] In `packages/kernel/src/ctx/create-ctx.ts`, wrap each of the three registered UI callback
  functions with the same instance's `inflight.run(args.signal, ... , keys)`. Reuse the existing
  owning-key calculation and lease gate. Enter the tracker after the lease gate checks the owner,
  immediately before invoking the original callback. This lets the tracker reject an action or
  query key withdrawn while the owner check was pending. Check the merged signal before dispatch
  and pass it to the callback. The stored wrapper travels with the handler, so a reload between
  resolving a contribution and calling it cannot attach the call to the new generation. Leave
  validation in `packages/kernel/src/ui/views.ts`, where the existing `finally` clauses revoke
  person handles when the tracked call rejects. Map an unloaded or withdrawn callback to
  the operation's existing not-found response without a failure warning.
- [ ] In `packages/kernel/src/device-access/service-events.ts`, supply the service key in the
  existing `instance.inflight.run` around `callWithin`. Withdrawal rejects the delivery attempt
  and releases its lock via the existing `finally`. Preserve delivery marking and the retry/drop
  behavior. The current `onServiceEvent` callback has no signal parameter; this change ends the
  kernel delivery attempt and discards late completion, as the existing timeout does. It does
  not promise to interrupt already executing callback code or reverse side effects. No SDK
  change is proposed.

## Task 2. Prove selective withdrawal on a sibling

- [ ] Extend `packages/kernel/test/extensions/withdraw-inflight.dual.test.ts` and the
  `packages/kernel/test/helpers/revocation-replicas.ts` packed fixture. Keep the existing
  route/tool case. Add fixture registrations for two setup checks, distinct UI views, component
  render/action/query callbacks, and handlers for two services. Use the reviewed package's real
  permission keys and full-access forcing rows. Give the fixture a guide with both check IDs;
  make the component fixture provide valid client metadata. Retain other serving keys so a
  partial withdrawal does not unload the generation.
- [ ] Start both named checks through `SetupChecksService.deploymentRun` using the real guide. Enter UI
  handlers through `UiViews.render`, `act`, and `query` on the sibling for eligible targets.
  For device events seed one valid device and one pending event per service, following the
  `service-events.test.ts` fixture. Invoke the sibling's `ServiceEvents.deliver` under the event's
  org scope so the real delivery lock, lookup, and cursor path execute. Keep workers off for this
  fixture so the delivery attempt under test owns the lock.
- [ ] Have callbacks signal entry through the existing in-flight probe and then wait on a test
  gate. Let UI and setup-check callbacks record their received signals, and use handlers that
  deliberately ignore the signals to prove prompt completion at the kernel boundary. Record
  all outcomes immediately so early rejections cannot be unhandled. Release all gates in
  `finally`.
- [ ] Commit revocations on the primary and keep the sibling's `fenceRevocation` hint disabled.
  Prove within 5 s of revocation that the sibling sees the withdrawn keys, the matching
  signals carry `RegistrationWithdrawnError` with the correct key, and the affected calls settle.
  For service events inspect the delivery rejection itself and verify the aborted attempt did
  not advance the delivery cursor. Release the other callbacks immediately after observing the
  cancellation and assert normal completion. Verify that the instance generation remains the
  same and new dispatch through the withdrawn registrations is refused or dropped as before.
- [ ] Exercise a view key and separate action/query keys, including an unaffected render on the
  same component. Exercise a component key affecting all its callbacks in its own phase.
  Check that withdrawn UI requests report not-found rather than timeout; the render
  and action budget is itself 5 s, so elapsed time alone cannot prove withdrawal. Use signal
  reasons and completion ordering. Do not adjust test or product timeouts.
- [ ] First run the dual regression against the baseline and observe the missing selective
  abort. After implementing, run the existing dual file and changed setup, UI, and device-event
  suites from the root with `pnpm exec vitest run --maxWorkers=2 <paths>`.
  Include `setup/setup-checks.http.test.ts`, `ui/views.http.test.ts`,
  `ui/components.http.test.ts`, `ui/component-query.http.test.ts`, and
  `device-access/service-events.test.ts`. Run `pnpm verify --fast`, then report the dual-replica
  results and any unverified case before opening the PR.
