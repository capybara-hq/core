# Read commands and goals from an existing local session

Part of #2410, steps 1–2 of the [transport plan](2026-12-29-local-command-transport.md).
Apply the [owner and freshness rules](../specs/2026-12-29-local-command-transport.md).
This proposal ends at the two personal GETs. No operation, Stop change, composer,
passive goal, new host permission or general extension access ships here.

## 1. SDK owner · high risk · review first

Build on #2845 after integration. At `e766b6439`, `callLocalReadProvider` validates
callback output, but `LocalTargetReadCall` has no observation input and its person
cannot access devices. Add a discriminated, required readonly `observation` to
the corresponding callback arguments in `conversation-target/contract.ts`.
Keep the methods optional. Register explicit support for the new input per
method in both realms. Old or missing support yields unsupported before I/O.

Add closed codecs in `packages/plugin-sdk/src/local-session-read.ts` and the
dial-in frame unions. Negotiate `localSessionReadV1` independently on each
authenticated device-local connection. Use these exact JSON objects.

- The supervisor registers `{kind:"ready",placementId,digest,launchId,connectionId}`
  on the new lane only. Mint random IDs per committed launch and per active
  connection respectively. Keep the supervisor token and gateway lease private.
- Each request contains `{kind:"read",requestId,method,launchId,connectionId,
  placementId,digest,orgId,accountId,deviceId,conversationId,treeId,turnId,
  agent,mode,modeDigest,root,cwd,model,effort,expiresAt}`. Method is
  `readLocalCommands` or `readLocalGoal`. The service is fixed to
  `local-agents.agents`, initiator to person. Use SDK control IDs for the four
  principal/resource IDs, target launch validation for agent and mode, lowercase
  SHA-256 hex for modeDigest and `sha256:` plus that format for service digest.
  Use admission path rules with 4096 UTF-8 bytes per path, 256 each for model
  and effort, null for unselected options. Require nonblank well-formed strings
  without NUL. Turn is a kernel message UUID or null for verified idle.
- Reply with `{kind:"result",requestId,method,launchId,connectionId,placementId,
  treeId,turnId,revision,observation}`. Match every echo against the outstanding
  request. Use `parseLocalCommandCatalogObservation` or `parseLocalGoalObservation`
  by method. Require a daemon revision for reported, present or absent, otherwise
  null. Require source claude for Claude, acp for verified ACP drivers, codex
  for Codex. Only Codex accepts goal reads. Use SDK unavailable reasons only.
- For final validation send the original request with kind `check` and its
  daemon revision. Echo the result header with kind `checked`, replacing
  observation with boolean `current`. Compare against the same live state
  without another provider call. No other verbs. All new identities, placement,
  tree, non-null turn and revisions are canonical lowercase UUIDv4. Use positive
  safe Unix milliseconds for expiry. Reject unknown, duplicate, inherited,
  accessor and undefined fields. Never coerce, truncate or reflect bad input.

Cap each encoded frame at the smaller of 48 KiB and the negotiated limit,
including framing. Limit the normalized observation separately to 32 KiB
(the isolated result sink), catalog to 128 entries and objective to 4096
UTF-8 bytes. Bound isolated input independently, including IDs and overhead.
Test both decoders at and beyond limits, duplicate JSON keys, malformed UTF-8,
invalid IDs, mixed variants and unsupported statuses. Generate the API report
and SDK changeset before consumers.

## 2. Kernel owner · high risk · reserve and verify

In `conversations/external` guard both no-store GETs with
`decisionSessionAccountId`, org membership and exact ownership. Exclude both
from platform operations. Allow only the conversation ID, no body or selectors.
Hide inaccessible conversations. Under the conversation lock reserve the
latest per-conversation, per-method sequence and request UUID in a transaction
before dispatch. Use an org-scoped forced-RLS migration, one replaceable slot
per method, cascade on deletion. Set expiry from the initial DB clock plus
30 seconds maximum. Never hold the lock or transaction across I/O.

1. Resolve one placement via `observationPlacements`, `approvedHostService`
   and `currentCeiling`. Require the live negotiated gateway lease and exact
   enrollment, machine, epoch, running instance, placement, approved files
   digest and registered launch/connection. Reject withdrawal or suspension.
   Join `device_local_launches` and `device_work_bindings` using
   `launchContext` and `currentObservationBinding`. Pin binding ID/revision,
   person mode and both consent IDs/revisions. Derive mode digest from current
   policy, root and cwd from the admitted directory and model/effort from
   external options. Reject pending questions, permission or delivery ambiguity.
2. Match open message decisions in `device_host_decisions` for that same
   owner, conversation, placement and tree. Require one accepted dispatched
   turn under `currentTurn` or zero open turns for idle. Reject multiple,
   queued or uncertain candidates. An idle tree still requires a running
   binding. Neither the launch message nor a sidebar receipt identifies a turn.
3. Resolve the exact serving local-agents target and method with effective org
   config. Extend registry resolution to pin the actual implementation, realm,
   package SHA or config version/SHA-512 and reviewed grant generation to the
   approved placement caller and live target and host keys. `PointProvider`
   alone has only name, implementation and config. Add missing launch provenance
   at approval time and reject unverifiable launches. Pin policy, project,
   membership, config and conversation change epochs. Add transactional
   invalidation where revisions cannot detect changes away and back.
4. Repeat authority, expiry and latest-sequence checks before dispatch, on reply,
   before callback and at final conditional commit. Consume one internal read
   permit bound to the exact request and scope at gateway handoff. Permit
   one matching check only while that read is outstanding. Route directly
   to the owning gateway by authenticated lease over bounded transient RPC,
   never via provider relay operations. No retry or rerouting. Keep the parsed
   daemon result privately in the calling kernel invocation. The synchronous
   #2845 scope check cannot replace the async authority checks. Revalidate the
   pinned callback before giving it a separate deeply frozen copy of just the
   observation. Update `service/local-reads.ts`, isolated `target-wire.ts` and
   `bind-local-reads.ts` to parse and freeze again after serialization. Preserve
   the read-only person, mirror prohibition, cancellation and revocation.
5. Compare the parsed callback return structurally with the private original,
   including order and optional fields. Discard differences. For successful
   evidence require a positive final daemon check and unchanged lease. Return
   only the original SDK value and a fresh opaque server revision bound in PG
   to that scope, sequence and daemon revision until the original expiry.
   Unknown and unavailable have no server revision. Persist no observation.
   Keep content out of logs, traces, errors, caches, jobs, events and replay.

## 3. Device and plugin owners · high risk · private channel

Device owner in `dial-in/gateway`, `staged-session` and `services/host-launcher`.
Accept the new frames only on the negotiated kernel lane. Reject them in
`services/ops.ts`, generic requests and both isolation brokers. No ensure
(including ifRunning), service admission, suspension exception or fallback.
Add a separate inherited socket on fd 5 with its own immutable post-commit
guard marker. Leave fd 3 and passive fd 4 unchanged. Sanitize inherited IPC
settings and claim once. Bind it to the exact supervised child. Before and
after every exchange reread placement, launch token, digest, local login
ceiling, consent binding, enrollment and dispatch readiness. Require the
same live supervisor and socket. Never publish a dispatch marker for a read.
Invalidate pending calls on disconnect, replacement, stop or exit. Reconnect
requires fresh registration and a new read. Bind fd 5 to the active
connectionId via the same ready frame from supervisor to daemon. Require
the exact echo before registering upstream. Invalidate on supersession.
Keep this separate from the work-only dispatch generation file.

Use four-byte big-endian length plus strict UTF-8 JSON on fd 5. Reject before
allocation, bound partial frames and writes to one frame each, allow one
outstanding read per tree and four per launch, no backlog. Apply a five-second
monotonic end-to-end budget within DB expiry, decreasing across hops. Fail
closed on overload, abort, timeout, unsolicited or mismatched replies.
Drop late results and release slots on every exit. Retire only the active
lane on framing loss. Never delay Stop, shutdown or passive observations.

Plugin owner in `plugins/local-agents` after SDK release. Implement identity
callbacks in `src/target.ts` and a separate daemon pipe. In `daemon/sessions.ts`
look up only the current `Live`. Compare its original person binding, metadata,
canonical `admittedDirectory` without creation, launch cwd and driver identity.
Require no pending requests, revocation, stopping, exit or unconfirmed identity.
For idle require no activeTurnId, running flag or pending turns and a ready
live driver. For active require the exact activeTurnId and sole matching
pending tree/turn with running true. Bind native thread and native turn
separately inside the driver. Refuse missing proof. Never recover a journal,
scan, launch, resume or enqueue a read on the work chain.

Add an opaque revision per live snapshot. Rotate on driver process, thread,
native or kernel turn, readiness, scope, catalog or goal changes, including
equal notifications and invalidations. Check immediately before driver I/O,
after each await and at final validation. Ignore obsolete callbacks. Use
`drivers/session-commands.ts` snapshots, preserving unknown versus reported
empty. Wire the experimental `codex-goal.ts` read only to a verified live
peer. Require fresh matching `thread/goal/get` evidence for Codex controls,
advertise at most `goal.read` and discard goal content on catalog reads.
Only explicit null means absent. Missing, failed or malformed evidence
never means absent. No setter, interrupt or arbitrary driver method.

## 4. Coordinator · acceptance

Run focused SDK, device, plugin packaged-daemon and both kernel isolation
suites, dual-replica container tests and `pnpm verify --fast`. Prove idle and
active success, explicit absence, missing service and old versions. Race
delayed replies against a newer read, callback replacement, policy changes away and back,
reconnect, decision, successor turn and process exit. Try token, other owner,
wrong org, grant, generic service and suspended paths. Assert zero device
reads for unsupported callbacks, zero objective delivery to another revision,
rejection of mutated or substituted callback results and no content in
diagnostics. Exercise split frames, pressure, timeout and fd reuse while Stop
and passive observations continue. Assert zero starts, writes to session
state, prompts, approvals, title jobs or mutations. Deploy readers before
producers and verify each real driver separately under owner approval.
Record versions and outcomes only. Keep unverified drivers unsupported.
