# Exact approval content implementation plan

[#2410](https://github.com/capybara-hq/core/issues/2410) · P10 · 2027-01-02 ·
[Design and single omission policy](../specs/2027-01-02-exact-approval-content-design.md)

Four independently mergeable PRs on main `7ad0e8c44` (#3067). Paths use `K` for
`packages/kernel/src`, `S` for `packages/plugin-sdk/src` and `L` for
`plugins/local-agents` in plugins. M and L indicate relative effort.
Write failing fixtures first. No new tables, device protocol or read endpoint.

## 1. Core private network command · M · tools and Web owner

- [ ] Remove `clipText(given.command, 2000)` in `K/tools/pipeline/network-blocked.ts`.
  Save the original, `complete/reason/digest` in existing detail. Update
  `tools/approvals/{types,requests,records,views}.ts`. Keep lists, inbox, PAT
  and decision responses summary-only for this case. Serve full detail via
  the existing owner session GET. Check the channel `describeApproval` path
  and any run initiator who is not the device owner. Preserve the kept result.
- [ ] Extend the existing decision DTO and `decide-network.ts`, `decide-tx.ts`
  and `decide-private.ts`. Verify the locked row before remembering a host
  or approving a run grant. Automatic decisions check the stored bytes without
  a browser digest. Missing, legacy or incomplete evidence cannot authorize.
- [ ] Update Web approval parsing, network card and inbox-to-chat link. Replace
  the 1,999-unit guess with verified review state. Send the digest, label the
  actual scope and explain the command already ran. Reuse the merged P02
  controls. Ship independently of SDK and plugin changes.
- [ ] Extend `packages/kernel/test/tools/{private-host-ask,private-host-ask.dual,network-approvals}.test.ts`
  and Web approval/inbox tests. Check genuine 1,999/2,000/2,001-unit originals,
  surrogate boundary, dangerous suffix, digest swap, deny on legacy, no
  premature remembered grant, no command retry and no changes to service asks.

## 2. Core SDK contract · M · SDK owner

- [ ] In `S/conversation-target/{external-events,external-review,contract}.ts`
  expose optional `payload.review`, `externalReviewDigest(text)`, `ExternalReviewFailure`,
  `EXTERNAL_REVIEW_KNOWN_MISSING` and answer `digest` and `expiresAt` (Unix ms).
  Include the `approval_unavailable` notice in [#3073](https://github.com/capybara-hq/core/pull/3073).
  Keep `ServiceAdmission` unchanged. Reject extra notice parameters.
- [ ] In `packages/plugin-sdk/test/conversation-target.test.ts` accept seven keys
  including future ones. Reject eight and duplicates. Test 1 KiB metadata, inherited review, invisible-only
  text, negative-only failures, nonempty options, escaped 65,536/65,537 bytes,
  128 KiB events and batch boundaries. Only text contributes to the digest.
- [ ] Run `pnpm gen:sdk-api` and check the report and SDK changeset.

## 3. Plugins capture and final reply · L · local-agents owner

- [ ] Pin the approved SDK release. In `L/daemon/drivers/{claude,codex,codex-protocol,acp/permissions,acp/driver}.ts`
  capture before formatting. Assign a fresh public `requestId` per callback.
  Include omissions and actual option effects in `text` before hashing.
  Retain the original callback, review and option mapping. In `L/daemon/events.ts`
  batch by serialized bytes and count. Never split one review. On capture loss
  keep only deny/cancel and empty scopes. If no usable option remains, send no request.
  Cancel by protocol or await user stop. Test both paths for an immediate
  `external_notice` with only `noticeId` and `code: "approval_unavailable"`.
- [ ] Preserve review through `L/src/mirror.ts`. Forward digest and absolute
  expiry from `L/src/target.ts` in the existing answer body. Update
  `L/daemon/{protocol,main,sessions/driver-events,sessions/guards,sessions/dispatch}.ts`.
  Verify the live callback and evidence before allowing. Preserve negative
  replies. Add a local-agents changeset.
- [ ] Extend `L/test/daemon/drivers/*.test.ts`, daemon session and target tests
  using the pairs below. Simulate same-ID replacement after approval, colliding
  native IDs, changed input or option effect, expired delivery, stop and restart
  with persisted metadata. Assert zero positive callbacks for every stale reply.

## 4. Core external review and Web · L · conversations and Web owner

- [ ] Preserve review in `K/conversations/events/external.ts` and
  `conversations/external/service/mirror.ts`. Use the existing event and decision
  JSON. Project summaries for inbox, history, Platform reads and SSE. Add the
  owner-only single-event exception in `conversations.controller.ts`.
- [ ] In `external.schemas.ts`, `external-conversations.service.ts`, `service/writes.ts`
  and `K/device-access/host-decisions.ts` trust only the saved event under lock.
  Reject client-supplied text, labels, `missing` and scopes. Compare the submitted
  digest to stored and recomputed digests in the same transaction. Load evidence by
  decision ID in `service/delivery-local.ts` and `delivery.ts`. Extend isolated
  `target-wire.ts` and the strict `local-admissions.ts` answer body. Compare
  fields to decision and expiry in `local-admission-actions.ts` before dispatch.
- [ ] Update Web timeline, `ExternalRequestCard.tsx`, inbox and design controls.
  Localize `approval_unavailable` in both languages. Verify full text before enabling approval.
  Preserve P02/P03/M04, test 300/301 code points, 10/11 lines, bidi, zero-width,
  stale gestures, foreground restore and identity-specific inbox navigation.
  Enforce the 2027-01-02 decision. Name omissions, allow once without another
  prompt and refuse broader options even if only turn/session grants exist.
- [ ] Add kernel external answer HTTP and container tests, isolated codec,
  Web and design tests. Race two approvals and approval against denial on
  separate replicas. Expect one resolution and at most one delivery. Forge
  old/missing evidence or a broader scope via HTTP. Check refusal and usable
  denial. Test another account, admin, PAT, Platform, lists, push, logs and
  SSE replay for absent body. Measure a page of large events and one open.

## Driver fixtures and rollout

| Fixture | Full input | Tool omission, show warning and restrict scope |
| --- | --- | --- |
| Claude | Bash with cwd and dangerous tail past 4,000 | Launch cwd only |
| Codex | Ordered argv and cwd | File approval with only write root and reason |
| Antigravity | ACP command and explicit cwd | Description without command |
| Copilot CLI | ACP command and network target | Title only |
| Qwen Code | Edit with path and complete replacement | Edit path only |
| Kimi Code | ACP permission with full input | Permission with no diff, distinct from a verified question |

For each pair also remove a supplied field inside the adapter and require zero
allows. Check exact-cap and one-byte-over, changed final byte, rejection,
real session scope and Codex turn scope. Use inert strings and fake peers.

1. Ship 1 independently. Merge 2 and request user approval for **one SDK
   release**. Develop 3 against a locally packed SDK and 4 against merged 2
   in parallel. Pin the published SDK before merging 3. Test 4 with fixtures.
2. Stage 3 before activating 4. Prepare the matching plugin, daemon and Web
   together. Drain pending local prompts and old answer jobs. During cutover
   pause new local asks and old answer writers, replace all API and worker
   replicas, activate matching components and resume after a smoke check.
3. A busy old daemon may survive rollout. Show update/restart and retry for
   that device only. Old plugin or missing review means deny/cancel only.
   A new daemon refuses old unbound allows. Old Web must refresh. Keep other
   tools and questions usable. Never temporarily trust a summary to bridge
   versions. Test opaque replies on older devices. Never replay on rollback.

Run focused suites, typecheck, lint, SDK/Web checks and CI per PR. Register unit/container
tests in their lists. Include changesets for published packages and images.
