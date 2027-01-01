# Exact approval content implementation plan

P10 of [#2410](https://github.com/capybara-hq/core/issues/2410), 2027-01-02.
Implement only after maintainer review of the [design](../specs/2027-01-02-exact-approval-content-design.md)
and this plan. This is a proposed sequence across `core` and `plugins`.

## Merge order and ownership

Each row is a separately green PR against its repository. Dependencies mean merged
and, across repositories, available in a released package. Use one approved SDK
version for all consumers. Effort estimates are relative engineering and review
effort, L = 3 and XL = 5. They exclude vendor availability and release queues.
All rows carry high risk (H) and require independent review of the relevant
security or concurrency boundary. No PR enables an accepting route before its
checks and consumers exist.

| PR | Repository and owner | Depends on | Deliverable | Risk | Effort |
| --- | --- | --- | --- | --- | --- |
| 1 | core SDK | Design | Evidence, read, admission and provider contracts plus vectors | H | L |
| 2 | core database | 1 | Review storage, receipts, quotas, expiry and lifecycle | H | L |
| 3 | core transport | 1 | Isolated codecs and device capability, live reads and final checks | H | L |
| 4 | plugins device providers | Published 1 | Device-local relay and native provider enforcement | H | L |
| 5 | plugins local service | 4 | Frozen requests, private reads, invalidation and final answer check | H | L |
| 6 | plugins native CLI drivers | 5 | Claude Code and Codex operation capture | H | L |
| 7 | plugins ACP drivers | 6 | Four ACP mappings and verified question separation | H | L |
| 8 | core decision API | 2, 3 | Interactive review endpoints, receipt and common gate | H | L |
| 9 | core native tools | 8 | Native tool, command, file and git execution binding | H | XL |
| 10 | core network | 9 | Private host, service, site and loopback grant binding | H | L |
| 11 | core local conversations | 8 | Mirror, live verification, admission and answer delivery | H | XL |
| 12 | core Web and design | 10, 11, P02/P03/M04 | Shared chat and inbox review, release checks | H | L |

After 1, run 2, 3 and the provider release line independently. After 8, run 9
and 11 in parallel with separate test fixtures and module ownership. Serialize
6 and 7 around the driver registry. Keep shared error codes, API definitions and
route registration with 8, user copy with 12 and SDK exports with 1. PRs 9 and 11
are the largest because they span both decision and consumption. Split a provider
or driver implementation into separate follow-ups if needed to keep each review
near 1,500 changed lines. Never split a positive path from its refusal tests.

**Integration rule.** PRs 1–8 add inert paths, with closed defaults for v1 requests.
Keep new provider and daemon revisions unpublished for activation until the enforcing
core fleet is ready, or require negotiated v1 before enabling permission requests.
From PR 9 onward each converted family enforces proof immediately. Until updated
clients are available it may be deny-only. Ship 9–12 together operationally.
There is no permanent permissive switch or legacy reader. Complete the plugins
line through 7 and the mixed-version rehearsal before enabling local allows.

## Tasks and evidence per PR

Paths starting `K/` are under `packages/kernel/src/`, `S/` under `packages/plugin-sdk/src/`,
`D/` under `packages/device/src/`, `L/` under `plugins/local-agents/` in plugins.
New file names below are proposed. Start with failing focused fixtures. Assert
observable decisions, dispatches and effects as well as serialized shapes.

### 1. Freeze the public contracts

- [ ] Add `S/approval-review.ts`, exports in `S/index.ts` and validators for the
  versioned body, manifest, binding, receipt-independent admission and read frames.
  Specify canonical byte vectors, allowed reason codes, per-operation required
  fields, option effects, source generations and exact integer/size bounds.
- [ ] Extend `S/conversation-target/external-events.ts`, `S/device-service.ts`,
  `S/device-protocol/{types,frames}.ts` and `S/device-provider/{provider,exec}.ts`.
  Make feature advertisement additive. Keep answer/body and review/read mutually
  exclusive. Define guarded native exec/write options and support discovery.
  Update schema/report docs and SDK fixtures. Run `pnpm gen:sdk-api` and add
  an SDK changeset. Do not introduce a kernel dependency or browser SDK import.
- [ ] Extend `packages/plugin-sdk/test/{conversation-target,device-service,device-protocol,device-provider}.test.ts`
  and add review vectors. Assert unknown-field rejection, correct option effects,
  strict feature parsing, preservation across SDK projection, byte boundaries,
  invalid encodings and rejection of a positive action with missing v1 evidence.
  Verify existing consumers still compile before releasing the contract.

### 2. Store immutable evidence

- [ ] Add `K/migrations/NNNN_approval_reviews.sql` with the next free number and
  update `K/db/kernel-schema.ts`. Use the design's parent keys, checks, partial
  indexes, RLS and nullable expansion. No historical reconstruction. Add
  `K/tools/approvals/review-store.ts`, private keyring wrapping, transactions,
  quota reservations, read intents and receipt compare-and-set.
- [ ] Wire closure through `K/tools/approvals/lifecycle.ts`, conversation deletion
  and source generation fences. Implement worker-only expiry and quota repair
  under a locked schedule, with bounded org-scoped batches. Preserve parent
  tombstones and idempotent outbox resolution. Add the new AAD to key rotation.
- [ ] Add `packages/kernel/test/tools/approval-review-store.test.ts` and
  `approval-review-store.dual.test.ts`. Exercise two orgs, two replicas, ciphertext
  moved to another row, deleted key version, quota contention, duplicate cleanup,
  deadline equality, deletion and unconsumed approvals. Assert zero leaked bytes
  and no double decrement.

### 3. Enforce the transport in core

- [ ] Update `K/extensions/isolated/codecs/{device-provider,device-arguments,target-wire}.ts`,
  `K/extensions/isolated/device-provider-broker.ts` and the device gateway. Check
  both serialization directions, including actual frame budgets and the reserved
  read header. Prevent plugin-provided headers from reaching the privileged path.
- [ ] In `D/staged-device.ts`, `D/staged-session.ts`, `D/staged-session/dispatch.ts`,
  `D/services/ops.ts` and `D/services/supervisor/transport.ts` advertise support
  only with all checks installed. Authenticate current owner, enrollment,
  generation, mode, deadlines and stop state. Pair reads with a currently running
  service and disallow revive. Preserve the signed answer stop barrier. For native
  operations compare the final provider inputs and conditional write state.
- [ ] Add isolated codec vectors, `packages/device/test/approval-review.test.ts`
  and targeted `service-control.test.ts` cases. Use fake sockets and supervisors.
  Check restart after read, replacement connection, refused stale dispatch, no
  launch on read, malicious body/header collisions and lost acknowledgment.
  Add the device changeset.

### 4. Support the wire in plugins

- [ ] Pin the released SDK in provider packages. Extend `plugins/device-local/src/provider-services.ts`,
  `frames.ts` and authenticated connection feature handling. Check feature and
  expected connection on every chunk, preserve binding in both directions and
  reject mismatched device, org or service. Never convert a failed read to a
  normal request. No new CLI credential or user config.
- [ ] Carry guarded native exec/write conditions through device-local and implement
  support in `plugins/device-docker` and `plugins/device-e2b` only where the
  provider can enforce it. Otherwise explicitly report unsupported for that
  operation and test the refusal. Keep provider conformance and changesets current.
- [ ] Extend `plugins/device-local/test/services.test.ts` and provider exec/write
  tests. Round-trip the largest chunk through actual encodings. Simulate missing
  feature, field stripping and connection change. Confirm zero provider calls
  on a failed precondition and correctly distinguish proven unsent from unknown.

### 5. Preserve each local occurrence

- [ ] Update `L/daemon/{protocol,events,main}.ts`, `L/daemon/sessions/{types,driver-events,guards,dispatch,lifecycle}.ts`
  and `L/src/{mirror,target}.ts`. Build the immutable record before any summary.
  Generate fresh IDs, persist only safe metadata, serve authenticated sequential
  reads, compare the trusted answer with the live request and discard the buffer
  on settlement. Keep `L/src/target.ts` answer payload ID-only. Reject body-supplied
  authority. Share one implementation across drivers.
- [ ] Bound outstanding bytes and remove raw duplicates from event and diagnostic
  paths. Emit explicit incomplete state for unconverted drivers. Close orphan
  requests on restart even if a persisted request ID and option list survive.
- [ ] Extend `L/test/target.test.ts` and `L/test/daemon/session-journal.test.ts`,
  add `L/test/daemon/approval-review.test.ts`. Assert safe journal and resend,
  challenge mismatch, service restart with identical files, ID collision, changed
  answer mapping, cleanup and exactly one or zero native replies.

### 6. Capture Claude Code and Codex

- [ ] In `L/daemon/drivers/{claude,codex,codex-protocol,process/format}.ts`
  separate display formatting from immutable callback data. Bind Claude's exact
  `updatedInput`. Preserve typed Codex RPC ID, peer, argv boundaries, cwd,
  network context, result mapping and complete file changes where available.
  Disable unknown or broad positive effects. Verify the pending descriptor in
  the synchronous consume path.
- [ ] Extend `L/test/fixtures/bin/{claude,codex}.mjs` and
  `L/test/daemon/drivers/{claude,codex}.test.ts`. Cover long Bash, genuine
  4,000 units, missing cwd, multiple replacements, empty argv entries, original
  patch values, root-only requests, turn-wide grants and a native ID reused by
  a different peer. Compare bytes offered to bytes used for the allow.

### 7. Cover the four ACP tools

- [ ] In `L/daemon/drivers/acp/{permissions,driver,protocol}.ts` and
  `L/daemon/drivers/acp-requests.ts` bind `toolCall`, peer epoch, session,
  version and the exact public-to-native option map. Preserve raw structured
  changes before text extraction. Define explicit allowlisted evidence per
  version in `L/daemon/agents/{agy,copilot,qwen,kimi}.ts`.
- [ ] Extend `L/test/daemon/drivers/{acp,agy,copilot,qwen,kimi}.test.ts` and
  `L/test/fixtures/bin/`. Test Antigravity's command with and without proven cwd,
  Copilot's title-only prompt in allow-all, Qwen path-only read versus edit and
  mode switch, Kimi verified question versus partial/mixed plan options. Verify
  cancel when no safe negative choice exists. Require one passing exact positive
  fixture per supported shape and one refusal for each omitted required field.
- [ ] For 5–7 add local-agents changesets and pin the reviewed SDK. Test both
  packaged daemon and extension mirror. Record which real versions still require
  evidence. An unverifiable method stays unavailable with a recovery action.

### 8. Add the common decision gate

- [ ] Implement `K/tools/approvals/review-service.ts` with adapters for native
  and external parents. Register both POST review routes, proof DTOs and errors
  in `K/tools/approvals.controller.ts`, `K/conversations/conversations.controller.ts`
  and their schemas. Add Platform exclusions and verify `K/platform/ops/approvals.ops.ts`
  exposes metadata only. Keep unregistered adapters unavailable.
- [ ] Thread evidence through `K/tools/approvals.service.ts` and
  `K/tools/approvals/{decide-tx,records,views}.ts`. Require an exact locked
  selection at every grant-producing entry, including paths that write a grant
  before the common decision. Older DTOs, indirect automation and channel
  callbacks cannot bypass the gate. Keep verified denial independent.
- [ ] Extend `packages/kernel/test/tools/approvals.http.test.ts` and platform
  parity tests. Add direct HTTP tests for someone else's review, session swap,
  wrong org, admin without authority, PAT, missing proof, stale proof, option or
  host substitution, partial response, duplicate decision and safe errors.
  Verify an incomplete operation stays blocked across automatic and bulk routes.
  Assert no positive write or delivery on every negative case.

### 9. Bind native execution

- [ ] Build final descriptors in `K/tools/pipeline/{policy-approval,review-command,review-permission-prep,review-permission,run-call}.ts`.
  Freeze execution defaults once. Update `K/tools/approvals/{request-command,requests,decide-git-command}.ts`,
  `K/tools/git-asks.ts` and the approval records. Move full content off the
  public event and list paths. Preserve secure input and existing replay semantics.
- [ ] Compare approved to current at resumption, permission reuse, intent claim
  and dispatch. Cover `K/tools/builtins/sandbox/{bash,edit,write,file-state}.ts`,
  outside execution, git updates, generic commands and all generated file paths.
  Reject unreviewable outside image writes with the workspace alternative.
  Preserve tag-based recovery and prevent reuse on changed attempt or timeout.
- [ ] Extend `packages/kernel/test/tools/{tool-review,permission-approvals.dual}.test.ts`
  and sandbox permission and file tests. Compare actual exec arguments, flags,
  base and result bytes. Change a late hunk, cwd, policy, file base or candidate
  after decision. Assert no side effect, no remaining session grant and a fresh
  review or explicit refusal. Check a push with the final ref beyond the old
  event cap cannot appear as a complete smaller update.

### 10. Bind network grants

- [ ] Pass the actual execution snapshot to `K/tools/pipeline/network-blocked.ts`
  before clipping. Touch `K/tools/{network-asks,private-asks}.ts` and
  `K/tools/approvals/{requests,decide-network,decide-private}.ts`. Bind grant
  breadth and selected targets. Retain execution context separately from kept
  output. Check automatic and task settlements, remembered grants, site and
  loopback paths including `settleLoopbackAsksFlow`. An unrelated pending ask
  cannot borrow another request's receipt. Preserve live authority lock order.
- [ ] Extend `packages/kernel/test/tools/{private-host-ask,private-host-ask.dual,network-approvals,network-asks-service}.test.ts`.
  Verify an exact 2,000-unit original, hidden suffix beyond it, absent command,
  port and canonical host changes, DNS policy rechecks, stale enrollment,
  wrong service attempt, subset widening, loopback and site scopes. Assert the
  original command ran once, only the chosen grant is installed and no incomplete
  ask produces authority, including under automatic approval.

### 11. Bind local decisions and delivery

- [ ] Preserve the manifest at `K/conversations/external/service/mirror.ts`,
  `K/conversations/events/external.ts` and `K/device-access/host-decisions.ts`.
  Compare duplicate source events before dropping them. Post a safe inbox item
  tied to the exact request. Add a private read adapter using the service gate
  beside `K/device-access/host-services/ensure-request.ts`. Read without starting
  a service and verify the chunked response before issuing a receipt.
- [ ] In `K/conversations/external/service/writes.ts` and
  `K/device-access/{local-admissions,local-admission-actions,local-launches}.ts`
  bind one decision ID through outbox, claim, admission and validation. Fence
  generation changes, closure, expiry, re-enrollment and plugin reactivation.
  Keep the prepared claim on ambiguous delivery. Publish bounded delivery state
  separately from the original answered event. Close and resolve stale inbox items.
- [ ] Add `packages/kernel/test/conversations/external-approval-review.dual.test.ts`
  and `packages/kernel/test/device-access/approval-review.test.ts` with fake
  provider/target. Assert replica A reads, replica B decides, either worker can
  claim and exactly one live RPC is answered. Interleave stop, activation reset,
  deadline, claim recovery and delayed events using barriers. Check no deadlock,
  no cross-turn resolution, no duplicate dispatch and no lost expiry work.

### 12. Share one Web review and rehearse the release

- [ ] Integrate P02/P03/M04 behavior first. Update `apps/web/src/lib/{approvals,conversations}.ts`
  or their barrels, `lib/timeline/types.ts`, `components/{ApprovalCard,ExternalRequestCard}.tsx`,
  `components/approval-card/review.tsx` and `app/(app)/inbox/{view,approval-detail,resolve-detail}`
  under the same source root. Wire `K/inbox/inbox.service.ts` projections.
  Use `defineQuery` for safe metadata, `useAppMutation` for the private read
  and decision. Clear transient mutation data and avoid query persistence, SSR,
  prefetch and back-forward cache reuse. Delete the private length heuristic.
- [ ] Review compact and wide mockups before layout changes. Extend
  `packages/design/src/conversation/hitl/`, design styles, `docs/design/spec.md`
  and both languages' resources. Render all files and scopes without active
  markup. Make copy, failure, keyboard and focus states explicit. Use the
  reference and visual workflows for baseline updates.
- [ ] Extend `apps/web/test/{approval-card,approval-card-file,inbox}.test.tsx`,
  add `external-request-review.test.tsx` and design tests for escaped controls,
  long content and scope labels. Test both entry points, two browser sessions,
  touch, keyboard, stale response ordering, resume and assistive announcements.
  Assert exact request IDs on the wire, no stale action and no next-card jump.

## Cross-repository acceptance checklist

Use deterministic canonical fixtures and an instrumented executor that records
arguments without executing dangerous commands. Compare the source, bytes served
to the authorized reviewer, selected effect and final invocation independently.
For every refusal check the database, outbox, grants, driver and executor. A disabled
button alone proves nothing.

| Case | Expected result |
| --- | --- |
| Harmless prefix with dangerous test fragment at tail or hidden in middle, same preview and different suffix | Full fragment appears in both surfaces. Digests differ. Swapping proofs fails. No real command runs. |
| 299/300/301 code points, 1,998/1,999/2,000/2,001 and 3,999/4,000/4,001 UTF-16 units, genuine final ellipsis, split surrogate | Only UI folding varies. Complete originals pass. Any explicitly clipped, unknown or lossy source fails, regardless of length. |
| 16 KiB display, 64 KiB chunk, 32,768 native units, 2,048-byte manifest, 1 MiB canonical body, each at minus one, exact and plus one | Inclusive ceilings, stricter limits preserved, count after canonical escaping. Multi-byte last character may span chunks. A valid exact-cap body succeeds. One extra byte refuses the whole request. |
| U+200B, U+200D, U+202E, U+2066–2069, ESC, CRLF, literal escape strings, combining marks and trailing whitespace | Visible escaped controls and distinct literal escapes in command, cwd, files and targets. Original bytes survive unchanged. Malformed UTF-8, duplicate keys and unsupported NUL fail. |
| Missing final chunk, reordered data, bad digest, truncated diff or mismatched option map | No receipt or allow. Retry only transient reads. A conflicting source closes the old occurrence. |
| Desktop and phone approve concurrently, allow races deny, stale gesture after replacement, API replay on a second replica | One terminal decision and at most one dispatch. Loser sees original outcome. A new prompt with identical text cannot reuse the proof. |
| Change argv, cwd, input, base file, last patch, network target, grant scope or peer after approval but before execution | No changed operation, positive RPC reply or expanded grant. Require a fresh occurrence. No fallback to invocation text from the log. |
| Restart plugin/service/CLI with the same IDs, switch machine epoch or mode, expire at claim, disconnect just after dispatch | Old answer invalid. Only proven unsent work is eligible for revalidation. Unknown outcomes never replay automatically. |
| Secret in command, URL, title, option or edit, forbidden disclosure, role loss during transfer, deleted conversation | Safe reason only. No new copies in public views, events, push, traces, audit, errors, browser persistence or plugin journal. Ciphertext and reservations are reclaimed. |
| Six supported drivers and partial legacy combinations | Exercise each matrix row with a supported and an incomplete payload. For an unsupported shape verify refusal and a real exit. Verified questions still work. Missing proof always blocks positive decisions. |
| Load and retention | Compare 100 small and 100 maximum-size reviews under quotas with batched arrival. No body fetch on list or SSE. Event size stays bounded, queries skip body storage, expired reads fail immediately and cleanup releases quotas once. |

## Verification and rollout

1. Run affected package typechecks, focused tests from the repository root and lint
   per PR. Register new unit and container tests in the checked-in lists. Use one
   app per integration file and the container project for replica races. Use fake
   clocks and explicit barriers. No fixed sleeps or per-test timeouts.
2. Check SDK snapshots and changesets, org filtering, migration sequence and
   immutability, kernel conventions, Platform parity, Web rules, i18n, dependency
   boundaries and API drift. Use the normal fast verification and CI gates per
   repository during implementation, including isolation coverage and the relevant
   focused suites. Add changesets for released packages, plugins and image changes.
3. Rehearse an additive deployment with old and new components in an isolated
   environment. Test each component one version behind, an old writer with a new
   reader, a busy old daemon after plugin upgrade and rollback with an in-flight
   answer. Block positive delivery until all writer, gateway and worker versions
   enforce review. Confirm no old queue can bypass the gate.
4. On an authorized test setup verify the six real vendor versions against the
   matrix using harmless disposable operations. Record command/cwd provenance,
   file and network completeness, cancellation and actual scope per version.
   Never infer support from fake drivers. Keep unproven shapes deny-only.
5. Release only after end-to-end evidence links the exact source to final dispatch
   for each enabled shape. Monitor bounded counts of incomplete reasons, refused
   stale answers, read latency, event bytes, unknown outcomes and cleanup lag.
   On a mismatch fence the affected capability, drain delivery, invalidate pending
   proofs and keep refusal available. Do not restore summary-based approval.
