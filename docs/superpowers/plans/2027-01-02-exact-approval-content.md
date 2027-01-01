# Exact approval content implementation plan

[#2410](https://github.com/capybara-hq/core/issues/2410) · P10 · 2027-01-02 ·
[Design and single omission policy](../specs/2027-01-02-exact-approval-content-design.md)

Four independently mergeable PRs after design review. Paths use `K` for
`packages/kernel/src`, `S` for `packages/plugin-sdk/src` and `L` for
`plugins/local-agents` in plugins. M and L indicate relative effort.
Each owner writes failing fixtures first and gets independent review of the
approval boundary. No new database tables, device protocol or read endpoint.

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
  actual scope and explain the command already ran. Coordinate the P02 helper
  if still in flight. This PR can ship without SDK, plugins or external work.
- [ ] Extend `packages/kernel/test/tools/{private-host-ask,private-host-ask.dual,network-approvals}.test.ts`
  and Web approval/inbox tests. Check genuine 1,999/2,000/2,001-unit originals,
  surrogate boundary, dangerous suffix, digest swap, deny on legacy, no
  premature remembered grant, no command retry and no changes to service asks.

## 2. Core SDK contract · M · SDK owner

- [ ] In `S/conversation-target/{external-events,contract}.ts` add optional
  `external_request.payload.review` and optional `digest` and `expiresAt`
  on `ConversationTarget.answer`. Preserve missing-field information and
  each positive option's actual scope. No change to `ServiceAdmission`.
- [ ] Share strict review parsing and encoded byte checks. Test in
  `packages/plugin-sdk/test/conversation-target.test.ts` with old events,
  malformed fields, Unicode and escaped characters, 65,536 and 65,537
  encoded bytes, full 128 KiB event and batch boundaries.
- [ ] Run `pnpm gen:sdk-api`, add the SDK changeset and check the report.
  Bundle every required public field in this release. Keep old callers
  compiling. Contract availability grants no permission.

## 3. Plugins capture and final reply · L · local-agents owner

- [ ] Pin the approved SDK release. In `L/daemon/drivers/{claude,codex,codex-protocol,acp/permissions,acp/driver}.ts`
  capture before formatting. Generate fresh public IDs. Retain the original
  callback, immutable review and exact option mapping until answer or closure.
  Build the short summary separately in `L/daemon/events.ts`.
- [ ] Preserve review through `L/src/mirror.ts`. Forward digest and absolute
  expiry from `L/src/target.ts` in the existing answer body. Update
  `L/daemon/{protocol,main,sessions/driver-events,sessions/guards,sessions/dispatch}.ts`.
  Bind to the original live callback immediately before the driver replies.
  Reject missing evidence on allows. Keep old negative body shape. No local
  handoff promise. Add a local-agents changeset.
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
  and `K/device-access/host-decisions.ts` apply the single policy to the saved
  event and compare digests inside the existing transaction. Load evidence by
  decision ID in `service/delivery-local.ts` and `delivery.ts`. Extend isolated
  `target-wire.ts` and the strict `local-admissions.ts` answer body. Compare
  fields to decision and expiry in `local-admission-actions.ts` before dispatch.
- [ ] Update Web timeline, `ExternalRequestCard.tsx`, inbox, design controls
  and both locales. Verify full text before enabling permitted buttons.
  Preserve P02/P03/M04, test 300/301 code points, 10/11 lines, bidi, zero-width,
  stale gestures, foreground restore and identity-specific inbox navigation.
  Verify that Codex `grant-turn` never passes as a one-time action.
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
   versions. A working older device program can still relay the opaque answer
   body. Test it with the new daemon. Never replay across versions on rollback.

Run focused suites, typecheck, lint, SDK and Web checks and normal repository
CI per PR. Register unit/container tests in their checked-in lists. Include
changesets for published packages and images. No live release in this plan.
