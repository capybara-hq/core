# Desktop signing in the system browser — implementation plan

> **Superseded.** This document records an earlier design. Follow
> [Owner decisions and device grants](../specs/2026-12-13-remove-signing-design.md)
> for implementation and review.

Follow the [step 1 design](../specs/2026-12-13-desktop-signing-handoff-design.md).
Deliver core before enabling the capability in clients. Keep hardware keys,
device linking and changes to the signed statement format out of these PRs.

## 1. Define the desktop preference in core

- [ ] In `apps/web/test/external-auth.test.tsx`, exercise the shell adapter with
  no shell, mobile's ordinary opener, a malformed field, a callable opener with
  the flag and capability changes. Verify the new case fails first. Preserve
  connector and identity-link behavior, including return schemes.
- [ ] Add readonly `signingInBrowser?: true` to `OpenExternalCapabilityV1` in
  `packages/plugin-sdk/src/shell-capabilities.ts` and the `apps/web/src/lib/shell.ts`
  mirror. Expose it via `lib/handoff.ts`. Keep OAuth request bodies unchanged.
- [ ] Run `pnpm gen:sdk-api`, add the SDK changeset and run
  `pnpm check:sdk-api` and `pnpm check:api-changeset --base origin/main`.
  Include changesets for other affected published packages with their changes.

## 2. Add owner-scoped request projections in core

- [ ] Extend `packages/kernel/test/signing/signing.http.test.ts` with failing
  cases for pending, accepted, expired, denied, replaced and revoked requests.
  Include an approved signature awaiting a tool decision, a revoked standalone
  delegation and a machine-consent record retained past answerBy. Assert exact
  response keys. Check a different account, org, token principal and logged-out
  or re-enrolled machine cannot recover state.
- [ ] In `packages/kernel/src/signing/signing-requests.service.ts` factor shared
  owner, enrollment, deadline, approval and live key checks. Provide a pending
  review projection and a status projection. Reuse verifiedResult for staged
  tool proofs, check active grants where applicable and keep result, externalResult
  and approveTool internal. Preserve the decision transaction and signed-op path.
- [ ] Resolve the originating approval via the authorized view in
  `tools/approvals.service.ts`. Cover command digest, task, root conversation,
  reserved conversation, project and host service cases. Preserve only necessary
  review fields at request creation if they cannot be recovered later. Fail
  closed on missing context. Do not expose external binding or retry snapshots.
- [ ] Check the status If-Match header against the stored challenge. Preserve
  nonce rotation on predecessor change and the locked assertion digest check. Prove a concurrent review invalidates the earlier page and that inline
  assertion, identical resubmission and conflicting assertions retain their rules.
- [ ] Wire status through `signing.controller.ts` and `dto.ts`. Add the
  human-only exclusion to `packages/kernel/src/platform/exclusions.ts`.

## 3. Issue and redeem signing tickets in core

- [ ] Test malformed and cross-purpose tickets, login with the wrong account,
  lost role, CSRF, unavailable public URL, expired request, changed epoch,
  stale review and duplicate redemption. Check no ticket in logs and no
  cookies or proof bytes in JSON. In a new signing container test, issue on
  one replica, race redemption on both, assert once and read status on the
  other. Add the file to the checked-in container list. Use controlled clocks
  or explicit expiry and barriers, with one app per integration file.
- [ ] Share hash, random generation, TTL and atomic take primitives with
  `src/handoff/handoff-tickets.ts`. Keep OAuth storage and redirects compatible.
  Register a signing-specific provider and controller in `signing.module.ts`.
  Implement both starts and redeem from the design with strict schemas,
  session guards, org entry and authorization, no-store, issuance limits and
  platform exclusions. Validate removal snapshots using the live key, pin
  and consent reads. Prevent exchanging a removal ticket for a request view.
- [ ] Run the signing and handoff suites plus platform parity from the root.
  Run `pnpm check:platform-ops`, `pnpm check:org-filter` and
  `pnpm check:kernel-conventions`. Verify existing OAuth and linking tests pass.

## 4. Build the standalone browser review in core

- [ ] Extend `apps/web/test/handoff-pages.test.tsx` and `signing.test.ts`.
  Cover login-next, single redemption across rerenders, URL cleanup, invalid
  context, changed grant, missing passkey, cancellation, expiry and successful
  assertion. Assert no credential call before the user confirms.
- [ ] Add `apps/web/src/app/(auth)/handoff/sign/[ticket]` beside the existing
  handoff page. Use AuthPage, existing login routing, no-referrer and no-store.
  Use `useAppMutation` for redeem and submission, without automatic retries
  or persistence. Render shared SigningCard review in fixed browser mode.
  Reuse `lib/signing.ts` checks, re-fetch live state, keep the assertion body unchanged
  and handle stale review and uncertain responses. Never redirect to the app.
- [ ] Extract the removal collector from `DeviceApprovalsSection.tsx` for
  reuse on this page. Revalidate the snapshot before signing and submitting.
  Test two pinned machines, excluded key, partial cancellation, changed epoch,
  deferred consent acknowledgment and exactly one final DELETE. Clear proofs
  on abort, completion or unmount. Keep inline removal behavior intact.

## 5. Resume the desktop card in core

- [ ] Start with failing tests in `apps/web/test/approval-card.test.tsx`,
  `device-approvals.test.tsx` and `external-auth.test.tsx`. Mock the opener,
  use fake timers for query intervals and simulate focus and reconnect.
- [ ] In `SigningCard.tsx` use the final reviewed request. Start on click,
  validate the returned URL and open it via the adapter. Reuse SigningPrompt
  and add English and Chinese copy for the design's actions and recovery states.
  In `DeviceApprovalsSection` divert removals before local proof collection.
- [ ] Add status to `lib/query/signing.ts` and `keys.ts`. Implement bounded
  visible waiting keyed by challenge, the status If-Match header, immediate focus refresh, cleanup, stale-response guards
  and once-only completion. Stop on deadline even during a network outage.
  Invalidate device data and preserve `useSigningRetry` and `ApprovalCard`
  callbacks. Confirm selected hosts, multiple proofs and reserved ids survive.
- [ ] Verify no desktop WebAuthn call or assertion payload, no success on
  browser open, missing list entry or failed read, no duplicate retry on focus,
  and no mutation after dismissal or account switch. Exercise ordinary web,
  mobile web, native mobile and disabled flag paths. Run `pnpm check:web-ui`,
  `pnpm check:i18n` and the changed suites with `pnpm exec vitest run <path>`
  from the root. Fetch origin/main and run `pnpm verify --fast` before pushing.

## 6. Enable in capybara-hq/clients and verify end to end

- [ ] In a separate clients worktree follow that repo's checks. Test the
  capability fields in `apps/desktop/test/capabilities.test.ts`, then set the
  flag in `apps/desktop/src/main/capabilities.ts` through `openExternalOptions`.
  Verify the preload forwards the boolean alongside returnScheme. Keep current
  top-frame checks and URL restrictions. Leave mobile untouched.
- [ ] Extend desktop smoke coverage with a captured browser launch. On macOS,
  Windows and Linux check the real default browser with an enrolled test key,
  both signed in and signed out. Include a MacBook approving for a Mac mini.
  Confirm the exact target, browser-only verification, automatic card update
  with both windows visible and one resulting operation. Verify the device's
  acknowledgment separately. Test missing browser, cancellation, link reuse,
  offline return and an expired request.
- [ ] Record platform results and any unavailable environments in the clients
  PR. Roll back routing by withdrawing the field. Outstanding tickets expire
  naturally and existing browser approvals remain valid under their own rules.
