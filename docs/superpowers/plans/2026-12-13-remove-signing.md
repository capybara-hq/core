# Remove signed device approvals implementation plan

> **For agentic workers:** Use superpowers:executing-plans or the repository’s ai-native-delivery skill
> to implement this plan task by task. Steps use checkbox syntax.

**Goal:** Ship owner-session decisions and targeted grant lifecycle enforcement in protocol 9.

**Architecture:** Phase 3 owns the wire and machine changes in A. The kernel owns authority
and durable delivery in B. Web, plugins and clients consume those decisions in C.

**Tech Stack:** TypeScript, NestJS, Kysely/Postgres, BullMQ, Next, Vitest.

**Spec:** [Owner decisions and device grants](../specs/2026-12-13-remove-signing-design.md).
This amends [phase 3](2026-12-11-device-model-simplification-p3-device-provider-v2.md)
Tasks 1–7, 9 and 10. The phase 2 implementation is the deletion inventory.

## Global Constraints

Use task worktrees in each repository. Review the migration, authority boundaries and
multi-replica delivery separately. Run named tests from the repo root with
`pnpm exec vitest run <paths>` before and after each change. Observe the new assertions
fail first, then pass. Register new unit and container tests in their checked lists.
Commit each task separately. Integrate against local builds before publication. No local
links in commits, no compatibility paths, no second protocol bump. A1 and B1 can proceed
together. Join A1 and B1 for B2, then B3 and the consumers. A2 can start after A1.

## Review Focus

1. An authenticated report or another group member cannot create authority (B2, C2).
2. A renewal racing expiry or admission loses no stop and kills no covered tree (B3).
3. Lost replies and stop before start cannot revive a tag or tree (A1, A2, B3).
4. A lazy driver relaunch cannot inherit a dead grant or a prior answer (C2).
5. A remote approval cannot raise either local maximum (A2, C1).

## A. Phase 3 executor

### A1. SDK, dial-in and conformance (phase 3 Tasks 1–3)

- [ ] In `packages/plugin-sdk/test/device-protocol-{operations,shapes}.test.ts` and
  `device-service.test.ts` reject the removed fields and events enumerated in the spec.
  Replace signed and verify-frame suites. In provider conformance assert
  `kill([live, unseen]) → {killed:[live], stopped:[live, unseen]}`, then on retry
  `{killed:[], stopped:[live, unseen]}`. Reject oversize batches and partial tag matches.
- [ ] Edit SDK `src/device-{provider,protocol,rules,service}.ts` and `dial-in.ts`.
  Move the skew constant, strip all proof paths and implement the spec's strict kill
  result. Preserve phase 3 framing, negotiated limits and auth. Carry a kernel-issued
  execution deadline separately from OperationRules. Use this common control vocabulary
  for machine, kernel and service adapters.

  ```ts
  type Deadline = { lineageId: string, revision: number, expiresAt: number, remainingMs: number }
  type Work = { tag: string } | { service: string, placementId: string, treeId: string }
  type Refresh = { work: Work, deadline: Deadline }
  type TreeStop = { service: string, placementId: string, treeId: string }
  ```

  Use integer milliseconds, positive revisions, one effective earliest deadline per
  binding and monotonically increasing binding revision for multiple dependencies.
  Refresh acknowledges the exact work and installed revision. Tree stop echoes TreeStop
  only after durable stop. Keep service controls outside plugin-supplied request JSON.
- [ ] In kernel `src/dial-in/{gateway,machines,handlers,machine-consent}.ts` remove key
  reports and refusal forwarding. Preserve credential checks and consent revisions.
  Test old hello rejection, wrong instance and provider-off 4004. Keep shared signing
  exports only during branch integration until C3 removes the remaining callers.

### A2. Machine and device-local (phase 3 Tasks 6–7)

- [ ] Replace `packages/device/test/{keys,signed-consent,signed-outside-sandbox,consent-dialog}.test.ts`
  with login, ceiling and stop tests. Exercise all four switch pairs, local raise, remote
  lower during work, reconnect, stale revisions, missing state, no dialogs and no revival.
- [ ] In `packages/device/src/{cli,args,commands,consent,state,server-ops,services}`
  implement the login choices and local persistence. Remove keys commands, key/replay/
  revocation stores, signing admission, verify socket, dialogs, prompt queue and budgets.
  Move shared private-file utilities before deleting `src/keys`. Clean obsolete files
  by name without parsing them. Keep machine credentials and staged runtime cleanup separate.
- [ ] In `services/{supervisor,ops,host-consent}.ts` and the phase 3 command log and exec
  backend enforce local maxima, install deadlines before launch and persist binding fences.
  Route tree controls only to the bound service placement. Test restart after tombstone,
  late start, stale refresh, lost ack, local clock rollback and offline expiry. Check
  `test/host-services.test.ts` keeps the daemon alive when a child grant ends.
- [ ] In plugins `plugins/device-local/src/{frames,hello,pg-rows,report,provider,store}.ts`
  drop signed relay, key revision persistence and reports. Relay A1 results and controls.
  Update fakes and run `pnpm exec vitest run plugins/device-local/test` against v9.
  Exercise instance rollover and consent-only reconnect. Run phase 3 conformance for
  docker and e2b too. Neither gains owner approval semantics.

## B. Core policy executor

### B1. Schema and cutover

- [ ] Add a migration test beside `packages/kernel/test/migrations/0264.test.ts` for
  upgrade from populated 0264 and fresh install. Check absent proof columns, no revived
  authority, retained task-grant evidence, ordinary approvals and forced RLS across orgs.
  Retain historical migration tests at their own schema version.
- [ ] Allocate the next free `NNNN_remove_device_signing.sql` in kernel `src/migrations`.
  Use guarded DDL. Drop account_signing_keys, device_signed_ops and signed
  device_delegations including its live-key index. Drop devices.signed_ops_last_seq,
  device_machines.{pinned_keys,keys_revision} and signature on approvals,
  conversation_device_directories, device_projects and device_private_hosts (0258).
  Retire signature asks before rebuilding approvals_kind_check without signature.
  Preserve permission_call_grants source and evidence checks. No applied SQL edits.
- [ ] In the same migration and `src/db/kernel-schema.ts` define unsigned
  device_delegations with stable ID, revision, scoped subject, effective times, target
  XOR, owner, decision and retirement evidence. Restore org composite FKs and one-live
  uniqueness per device/target. Add device_work_bindings keyed by org/device/instance
  and tag or placement/tree, required scope, revision, deadline and status, plus indexed
  dependency rows per authority. Store owner consent by enrollment, switch and service
  digest and person-mode decisions by conversation. Enable and force org_scope on each
  org table. Keep outstanding stops independent of deletable grants. Run
  `pnpm check:org-filter` and the migration tests.

### B2. Decisions and admissions

- [ ] Replace `packages/kernel/test/signing/signing.http.test.ts` with owner-route tests.
  Expect refusal for token, model, admin acting for another, wrong org, mismatched task
  owner, stale revision and duplicate acceptance. Verify device events cannot grant.
- [ ] Move delegation and machine-consent GET/POST/DELETE handlers from
  `src/signing/signing.controller.ts` to `src/devices` with strict unsigned DTOs,
  human guard and audited transactional writes. POST delegation with expected revision
  creates or replaces, DELETE revokes. Remove signing-keys, signing-requests and device
  signing-request routes, Redis request indexes, signed jobs, sweep and module wiring.
  Update `src/platform/exclusions.ts` for retained and new human-only decisions.
- [ ] Replace `src/signing/{live-delegation,delegations.service,project-signature-state}.ts`
  with policy under `src/devices`. Rewire devices, automations, conversation permission
  profiles, sandbox operation-authority, operation-rules, private-hosts, conversation-
  directories, permission-call-grants, tools pipeline and approvals. Derive task before
  conversation. Test exact call consumption, changed command refusal, first-run delegated
  host, remembered revoke, path replacement and out-of-scope unattended denial in
  `test/sandbox/{operation-rules.unit,permission-call-grants}.test.ts`.
- [ ] Replace `src/device-access/signature-asks.ts` and proof handling in host-services,
  host-gate and external conversations with server-owned pending decisions. Bind first
  start to files digest and retry once by intent ID after confirmation. Reject changed
  files. Admit typed agent launches and answers per C2. Remove signature refusal texts,
  event payloads and channel card actions. Run `pnpm check:platform-ops` and
  `pnpm exec vitest run platform-parity.test.ts packages/kernel/test/device-access`.

### B3. Targeted lifecycle (integrate phase 3 Task 4)

- [ ] Replace `test/signing/{delegation-revoke,signed-ops}.container.test.ts` with
  two-replica admission/expiry races using barriers and controlled time. Admit two
  trees on one task, two exec tags and unrelated work. Assert covering renewal stops
  zero, narrowing stops exactly uncovered bindings, early/stale jobs stop zero, expiry
  stops remaining dependents and the daemon survives. Exercise delete, transfer and
  shared-task edits. Run `test/sandbox/private-host-revoke.container.test.ts` too.
- [ ] In `src/sandbox/{operation-intents,permission-ceiling-writes}.ts` and
  `src/device-access/{provider-intent,host-services}.ts` record actual dependencies
  under the B1 row lock before dispatch. Include admitted, dispatching, started-or-unknown
  and background-running states. Replace device-wide delegation cancellation only.
  Preserve conversation-root cleanup and independent host-service stop obligations.
- [ ] Implement the spec's locked successor comparison, expiry, reminder and stop
  transitions in `src/devices/grant-lifecycle.ts`. Insert outbox intents atomically.
  Register WorkerModule jobs keyed by kind, lineage, revision and binding without colons.
  Add a locked repair sweep. Check stale jobs and revalidate before external delivery.
- [ ] Validate stop subsets per issued batch. Test wrong device/instance, partial ack,
  timeout, duplicate ack and too_old retaining every uncertain obligation. Run the
  new container tests and confirm no device-wide cancellation on equal replacement.

## C. Web, local-agents, clients and final removal

### C1. Web and clients

- [ ] In `apps/web/test/{device-link-page,device-projects,device-approvals,approval-card}.test.tsx`
  assert linking without enrollment, exact-path confirmation, bundled switch disclosure,
  explicit remember, changed digest review and blocked local ceiling. Replace signing
  tests with mode defaults, expiry countdown, reminder, revoke and takeover tests.
- [ ] Remove `apps/web/src/lib/{signing,query/signing}.ts`, SigningCard, signing-prompt
  catalog entry, registration, key management, browser handoff and assertion dependencies.
  Update link view, device sections, ApprovalCard, ExternalRequestCard, Thread, inbox,
  PermissionPicker, NewConversation, AutomationForm, query keys, route prefetch and
  timeline. Use design components, defineQuery and useAppMutation. Show scope, owner,
  device and local time, pending stop and the yolo warning. Replace zh/en strings and
  fixtures. Run `pnpm check:i18n`, `pnpm check:web-ui` and the changed web tests.
- [ ] In clients retire desktop signing handoff and mobile app-key plans. Do not ship
  unmerged signingInBrowser work. Remove any landed device-signing bridge, copy or
  tests. Keep shell authentication, ordinary external authorization and OS protections.
  Smoke-test web, desktop and mobile owner decisions without WebAuthn.

### C2. Local agents and the kernel service adapter

- [ ] In plugins `plugins/local-agents/test/daemon` replace verify tests with table
  cases for every spec mode, wrong agent, missing grant, symlink, free workspace,
  queued relaunch, restore, expired session takeover and dead-turn answers. Pair with
  kernel external conversation tests for group member B targeting A, peer chains,
  unattended policy, foreign task edits, forged initiator and IM allow refusal.
- [ ] Assert direct agent, peer, automation and trigger turns into a person-authorized
  yolo tree never reach the driver. A human → peer → peer chain remains agent-initiated.
  Refuse agent set-mode and queued delivery after revoke. Accept a turn on the matching
  delegated tree only. Test both auto modes as non-elevated for people and grant-bound
  for agents. Reject a stale daemon request carrying initiator.
- [ ] Replace signing options in SDK `conversation-target.ts` with typed launch and
  pending-answer descriptors. Put the spec mode table in one shared SDK policy helper.
  Kernel checks the table and constructs trusted admission context from run or human
  route. The daemon checks it again. Remove initiator from plugin request bodies and
  the daemon/protocol.ts request type. Reject that field in the strict daemon parser.
  Check the live tree binding for each agent turn at ingress and before queued dispatch.
  Refuse on mismatch without fallback. Restrict set-mode to the owner human.
  Bind every launch and set-mode to B2 and every tree to B3. Keep driver safe defaults
  for people. Require explicit owner review for elevated person authority.
- [ ] In `src/{target,page,device-link,store,index}.ts` and `src/client/page.tsx`
  remove proof arguments, signing texts, cached
  signed retry payload and both signature-required flows. Retain ordinary pending
  messages by intent ID. Bind allow/deny to server pending options and close on turn end.
- [ ] Replace `daemon/verify.ts`, digest start.intent, protocol proof fields and
  `sessions.ts` watch/reverify with A1 controls, canonical cwd checks, durable request
  deduplication and deadlines. Remove signed/delegatedUntil/delegation SessionMeta.
  Gate lazy launches in drivers/base.ts and claude.ts. Test killTree with descendants,
  reparenting, restart and duplicate stop. Verify no queue survives revocation and
  a covering renewal preserves the PID. Run `pnpm exec vitest run plugins/local-agents/test`.

### C3. Integration and train

- [ ] After caller migration delete SDK `device-{signed-approval,webauthn-verify,signing-bytes,signing-text}.ts`,
  exports, signingTexts declarations and validators, ctx.deviceAccess.requestSignature,
  signed delegations lookup, TargetOption.signing, refusal codes and signingRequestId.
  Remove signing-only dependencies including unused SimpleWebAuthn packages, fakes,
  check fixtures and obsolete test list entries. Search all three repos for
  `SignedApproval|signature_required|keysRevision|requestSignature|signingTexts`.
  Explain any remaining hit in immutable history or rejection tests.
- [ ] Replace AGENTS.md text per spec with the existing relative skill link. Update
  writing-device-providers, operator and CLI guides, extension examples, protocol docs
  and phase overview. Document fresh per-device owner consent after each local-agents
  daemon digest change alongside #1940 revision review in operator and release notes.
  Mark historical signing and desktop plans superseded. Run
  `pnpm gen:sdk-api`, add changesets for plugin-sdk and each affected published
  package, then run `pnpm check:sdk-api`, `pnpm check:api-changeset --base origin/main`,
  `pnpm check:agent-docs-budget` and `pnpm verify --fast`. Run changed tests in each repo.
- [ ] Merge 4.2a, 5.1d and 5.1c before integrated phase 3. Open one cumulative version
  PR. Publish SDK RC, update plugin pins and locks, build matching plugins and server.
  Quiesce the demo, drain old jobs and work, clear obsolete pending authority and
  re-confirm projects before use. Run login → owner call → delegated first host →
  renewal → selective revoke → offline expiry → reconnect with the candidate device.
  Verify no system dialog after login, no daemon loss and no old-protocol fallback.
  Release the device last. Record versions and acceptance results on the train PR.
