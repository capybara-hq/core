# First conversation contracts

[Issue #2410](https://github.com/capybara-hq/core/issues/2410) · 2027-01-02 ·
[Delivery plan and tests](../plans/2027-01-02-first-conversation-contracts.md)

Each stage ends with usable V2 pages. The contracts below reflect the architecture review. The fourteen
candidate screens still need visual approval. The mappings flag differences for that review. They do not
authorize changes to a reference.

| Stage | What a person can do at its end | Relative effort |
| --- | --- | --- |
| A1 | Open the new shell and chat immediately, with or without a Bot | Large |
| A2 | Connect a computer, allow detection and start Codex or Claude Code | Large |
| A3 | Queue, edit, take back, supplement and stop while typing. Check offline delivery. | Large |
| A4 | Find requests, pinned work, archived chats and search results | Medium |

## Shared boundaries

Routes are relative to `/api/v1/orgs/:orgId` unless absolute. Below, C means `conversations/:id` and D means
`devices/:id`. New personal actions require a session. Derive org, active membership and actor at entry.
Recheck permissions and ownership at commit and hide inaccessible IDs. Scope caches, drafts and
invalidations by account and org. Read current state after reconnect, focus, a lost response or conflicting
write.

Mode, model and effort switch without a confirmation dialog. Show the actual choices and effective turn.
Keep authorization of protected operations separate. Shared Bots isolate history, memory, credentials and
grants per person. Respect the administrator's local-use setting for each connector. No permission to expose
platform connectors to local tools follows from a native mention. This slice needs no public SDK or
plugin-client change.

## A1. Open and chat

### Direct identity

A fresh composer selects Direct chat and No computer. Opening it creates nothing. Explicit Bot, tool and
location actions carry only their stated picks. Recent items affect sorting only. A lost pick blocks send
with a repair action and preserves the draft.

Use one kernel-provisioned native agent per org. This preserves native versioning, event replay and
authorization. Reusing the last Bot would inherit private behavior.

- Add `agents.is_direct boolean NOT NULL DEFAULT false` with a unique partial index on
  `org_id WHERE is_direct`. Leave all existing agents, conversations, logs, grants and memories intact.
  Never infer direct history from names, device absence or recent use.
- New and existing orgs provision lazily on first valid direct send. Resolve the enabled chat model outside
  the transaction. Under `OrgLock` recheck `agents.use`, reread, then insert identity and version 1 together
  if missing. Concurrent attempts use the winner. Audit the actual actor. Use the earliest surviving owner
  with stable ID tie-break for the required owner FK. Transfer on offboarding without a reassignment prompt.
  Refuse provisioning without a live owner. Never borrow the owner's privileges.
- Use neutral instructions and current member and org authority. Default to asking before protected actions.
  No copied role, roster, saved permissions, tool overrides, defaults or cross-chat memory. Skip optional
  `context@1` injection and deny memory tools at discovery and invocation for this tree. Preserve policy
  hooks. Explicit authorized mentions still work.
- Keep the identity internal to authenticated chat execution and history resolution. Exclude it from every
  public Bot list, count, recent ID, facet, profile, version, admin, Platform and token surface. Refuse
  explicit IDs for use, mutation, delegation, channels, skills and automations. Project direct rows without
  agent ID, name, avatar or profile link. Use org visibility internally after authorizing the conversation.
  Keep the public lookup separate, including service tokens and event or audit projections.

### First send and return

Extend `POST conversations/first-message` with exactly one of `direct:true`, `agentId` or `target`. Native
requests take `permission`, placement and the existing `message` including client ID, text, tokens, uploads,
model and effort. Require use permission only. Local requests take text, target options and the chosen
computer. Reject mixed fields.

Add `GET direct-chat` returning availability, reason, selected model and mentionable connectors under the
neutral definition. Use `GET readiness` and `GET models?kind=chat`. Prefer an explicit enabled pick, else
the first enabled chat model in the template resolver's provider order. Display and submit that choice.
Record switches per chat. Never rewrite the shared definition for a personal pick. A stale selection needs
repair. Remove the shell's visible-agent requirement. Separate no history, no Bot, no device, forbidden,
loading and model-list failure. Retry transient errors. With no model, direct members to the responsible
admin, org admins to `/capabilities/models` when fixable and super admins to `/admin/capabilities/models`.
Keep history and local entry available.

Use the existing unique `(org_id, account_id, create_request_id)` and hash the submitted intent including executor,
placement, project proof, permission and full submitted input. Include local requests without project proof.
Check committed retries before volatile preflight and again under contention. Return the authorized original
events on replay (200, new 201). Conflict on changed intent or unverifiable collision. Commit creation,
events and run or delivery outbox together. Preserve text typed during the send across both remounts.

Derive `entry: direct | bot | target` from the reserved flag and external kind. Return it in detail, list
and group rows. Filter by entry before ranking, totals, lateral joins and continuation. Bot chats group by
visible Bot. Direct chats stay direct even with a device. Group local rows by exact device ID and project
path, including device-only rows. Preserve historical locations and ordinary unbound Bot chats. Never infer
parentage from a folder.

### No computer

Add root `conversations.device_policy` with `auto | none | selected`. Keep historical unbound roots
automatic and label them accordingly. Backfill bound roots as selected. Preserve existing internal IM,
automation and eval defaults. Require null device and project fields for none. Selected keeps its device
identity through outages and deletion. A nullable device alone would still permit both default creation and
late binding.

- The new composer sends `devicePolicy:none` or `selected`. Require it for direct. Without a pick a new
  interactive native chat uses none. Local tools require a listed, explicit personal device. Extend
  `GET conversation-permission-preview` with a none variant supplying org profiles only. Return policy in
  conversation and permission reads.
- For none reject device IDs, location proofs, project files, project skills and device grants before
  preflight. Skip default selection, provisioning, probes and implicit project prefetch. Deny in `forTool`
  before lookup and in `bind` under the authority fence. Qualify the update and verify the stored result.
  Never return a fallback ID.
- Resolve the trusted root for discovery and actual admission, including subagents, background work, resumed
  waits, retries, Platform operations and plugin device access. Block sandbox, file, command, browser, port
  and service paths even with a cached grant. Deny detached device work if lineage cannot be proved. Remote
  connectors and library attachments continue under normal policy. A mode change cannot override placement.
- Offer **Start a new chat using a computer** on the person's own messages for none. Surface it inline under
  the triggering message on a structured device refusal. Seed a separate local draft with that exact user
  utterance. Preserve visible reference positions, flag unsupported or stale attachments, and never transfer
  grants, resolved private blocks or unrelated history. Keep any other draft intact. The person selects a
  computer and sends with a fresh ID. Cancel leaves the source untouched. Same-chat attachment and its
  activation boundary move together to slice two. Old work never gains device access.

## A2. Connect and start work

Start with the person's computers from `GET devices`. Overlay the official plugin's observations by device
within that owner and org. Target-first filtering loses computers that need setup. Keep offline and
unavailable entries. Exclude logged-out and removed devices from new choices. Preserve history. This extends
the entry points in [discovery](2026-12-27-local-agent-discovery.md), [owner
setup](2026-12-29-owner-setup-review.md) and [first start](2026-12-29-local-start-approval.md) while
retaining their authority checks.

1. **Sign in.** Before leaving, save a tab-local draft keyed by deployment, account, org and conversation or
   draft ID. Include revision, text, ordered mentions, uploaded IDs, executor, model, effort, mode, computer
   and project. Never store raw files, codes, secure inputs or grants. On storage failure keep the editor
   mounted and open login separately. Revalidate on return, preserve newer typing and clear only the
   acknowledged draft revision. Isolate orgs and clear on sign-out or account change. Use
   `capybara-device login --url <deployment>` and existing browser confirmation. Ask local ceilings first
   for fresh login, default off. Preserve recovery and replacement safeguards. Same-flow new login uses the
   exact `deviceId` and `machineId` from `POST /api/v1/device/confirm`, checked against the current owner,
   org and enrollment. Carry that exact pair back via the initiating browser flow only, never a broadcast to
   all drafts. Wait for authenticated handshake and live lease. Replacement returns a predecessor. On
   relogin, another browser or lost correlation require explicit selection from the refreshed list. Never
   infer from timestamp, device name or heartbeat.
2. **Allow.** Only deliberate setup for one device invokes the official `agents` org component's
   `setup {deviceId}`. Use the committed `hostReview` and fresh `GET D/host-decisions`. Show one trusted
   inline review with computer, execution account, outside-sandbox scope, switch effect, service, expiry and
   version/digest details. **Allow and detect** submits `POST D/host-decisions {intentId,allow}` once. No
   earlier switch or second grant for the same files. A detached action without a hint offers explicit
   review of matching pending requests. No guessing or passive start.
3. **Detect.** Observe startup, then rescan that running computer and refresh `GET conversation-targets`.
   Let the person pick Codex or Claude Code and optional project. Validate options and current authority on
   first send. No automatic launch on return. Report actual start failure, preserve the input and offer
   retry after checking the original receipt. No scan identifier in launch authorization.

| Evidence | Visible state and recovery |
| --- | --- |
| Confirmed without handshake, disconnected | Signed in and waiting, or offline. Keep draft. |
| Missing provider/plugin, forbidden, failed read | Keep computer visible. Explain setup, access or retry. |
| Local maximum off | Show `capybara-device services enable` for that connection. Web cannot raise it. |
| Service absent, stopped, waiting for approval | Setup, or review exact open intent. Show refusal and expiry in place. |
| Starting, rotating, blocked | Show phase, bounded refresh and existing recovery action. |
| Scanning, failed or empty scan | Detecting, retry, or installation guidance. |
| Tool detected | Distinguish hidden, outdated, login required, unknown and usable. Show actual options. |

**Core** owns inventory, machine identity, approval and launch validation. Under owner and authority locks
recheck session, `approvals.decide`, owner, active enrollment, epoch, ceiling, extension revision, service,
digest, consent revisions and expiry. Other users, admins acting for others and tokens cannot approve. Reuse
identical open setup intent without extending expiry. Commit both consents, audit and startup outbox entry
atomically. Concurrent decisions refetch the outcome. Stale review explains why and allows rechecking. No
command, private-host or directory grant follows. For a pending first send match the exact conversation and
input at cursor zero. The existing wake runs even on denial. Only a live approval may resume the original
start with the same ID. Never replay uncertain work.

**The local-agents plugin** owns discovery, reason codes and scan freshness. Extend private `setupStatus`
with device, setup state, reason, scan state/time and visible tool readiness. Reuse `selectAgent`, per-owner
setup and scan claims, and `rescan`. Invalidate observations on restart or relogin, including late results,
using the current service start observation and fresh owner inventory. Unknown freshness requires rescan.
Reuse stored observations and existing review rows. No new login protocol, SDK, binding or schema change.
Reuse existing installation checks at actual start. A successful scan can become stale immediately.

## A3. Busy work and delivery

### Native messages

Reuse `ConversationQueue`. A browser busy flag races another send or a finishing run. Add owner/session
`POST C/queue` as the composer's normal native submission path, even when apparently idle. Accept the
message fields, required `clientMessageId` and `intent:auto | supplement` (default auto). Return 202 with
one of `{state:posted,event}`, `{state:queued,item,paused}` or `{state:withdrawn}`. Keep explicit retry,
automation, channel and external delivery separate. No external chat may enter this queue.

1. Reuse message validation and preflight outside the transaction. After any required authority locks, lock
   the conversation first and then affected queue rows for admission, edit, take-back, send-now, resume and
   dispatch. Recheck live org, author, writable root and selection. Check the keyed queue row including
   withdrawn rows and the event idem key before preflight and again under lock, including the direct
   messages path. An identical retry returns its present state. Never turn an edited item into a new send. A
   reused ID cannot replace input. Legacy messages must reject a queued or withdrawn key.
2. Busy means an active queued, running or waiting run including compaction, an unconsumed user event after
   `consumed_seq`, a live queue head or pause. Idle auto uses the regular append. Busy auto calls the shared
   locked insert in that transaction. Limit 20 live items, FIFO by position. Full leaves draft intact.
   Enqueue never skips questions, mutates selection or appends model input. Write the ensure-run outbox
   entry atomically.
3. Add nullable `withdrawn_at`, `prepared jsonb` and item `version` default 1 to `conversation_queue`. Reuse
   content, attachments and files. Store only missing structure and validation facts in prepared. Existing
   rows remain live. Validate legacy references too. Retain keys under the existing unique (conversation,
   client ID) until conversation deletion or erasure. On withdrawal clear payloads and release automation
   accounting. Exclude marked rows from every live list, position, capacity, pause, dispatch, compaction,
   suggestion and wake query. Otherwise a worker could execute a withdrawal. A delayed retry after idle
   finds the marker before either append path. Posted items use the existing event key.
4. `GET C/queue` returns ordered live items, versions, actions and pause reason. Add `?clientMessageId=…` to
   resolve queued, posted, withdrawn or absent for recovery. `PATCH C/queue/:itemId` replaces text and
   tokens with expected version, revalidates and rerenders skill arguments. Keep order, uploads and picks.
   Edit a copy. Original remains runnable until save commits. Cancel or failure retains it. A lost race
   shows the actual result and keeps unsaved edits separate. Never silently resubmit.
5. `DELETE C/queue/:itemId?expectedVersion=…` marks withdrawn. Before sending the request secure a
   recoverable local copy of that version. On success restore it without overwriting current typing. On
   timeout reconcile by the same client ID. Send restored text with a new ID. Repeat deletion is harmless.
   Posted means too late.
6. `POST C/queue/:itemId/send` or fresh supplement requires the observed active run ID and item version
   where applicable. Append immediately only to an eligible native run. Stale, stopping or incompatible runs
   return conflict without removal. Explain ordinary skippable-question behavior. Never approve or
   interrupt. Other items retain order.
7. `ensureRun` dispatches one live head when idle. Recheck author, skill and references. Apply queued
   model/effort with current permissions. Removal, selection events, one user event and the run outbox entry
   commit together. Stop or failure pauses remaining work. Reuse `POST C/queue/resume` and held-tree wakes.
   Preserve existing automation and skill rules. Claim, take-back and send-now have one winner. On lost
   mutation replies read back version and event before retrying. Never create a second event.

### Structured @ references

At enqueue and successful edit use direct-send `resolveExtraFlow`, skill preparation and upload binding.
Save raw text, ordered U+FFFC tokens, prepared blocks keyed to each distinct entity, inline positions, file
IDs, labels, locale, timezone and relevant authority facts. Preserve repeated mentions and adjacent uploads.
Reject invalid new input before insertion. Never cache live credentials. Restrict queue previews to
authorized user input.

At dispatch and send-now check current database facts for each file owner, conversation visibility, project
root and reach, connector and resource grant, credential revision and permitted tools under the same write
fences as revocation. Make no remote read under lock. For revoked or unprovable references replace each
occurrence with a localized **Unavailable** chip and log the English `[reference unavailable]` marker at
that position for the model. Strip related blocks, labels, URIs, paths, file handles, metadata and loaded
tools. Rebuild offsets and rendered skill arguments from sanitized input. Never leak earlier rendered text
via skill records. Send remaining words and valid references in order, even if only markers remain. No pause
or refresh step for stale references. Replay uses the sanitized event.

### Local messages

Keep the existing protocol and SDK. Before sending while busy, use the known driver and target key.

- Claude Code and base ACP drivers show “Queue for the next turn.”
- Personal Codex shows “Try to add this to the current turn, otherwise queue it.” An explicit steer
  refusal can still fall back to ordinary send. Never promise immediate delivery.
- Label an explicit supported interrupt separately. Make no prediction about an unknown driver.

Keep delivery storage unchanged. After submit show only evidence. `external_user_message` proves platform
acceptance. An eligible waiting window exposes `localSendWaits` and remaining time from event creation plus
ten minutes. Cancel only before claim via `POST C/local-sends/:messageId/cancel`. Reconnect rechecks the
original enrollment and authority. Use verified receipts, attributed turns and `external_send_result` for
received, completed, cancelled, expired, unavailable, signed out, archived or uncertain. A claim alone proves no
receipt. Never infer a steer, queue position or start from `interrupt:false`, online status or a live
process. Keep a new offline launch as a draft. Stop stays reachable while typing. Distinguish requested,
unconfirmed and proven stopped using click boundary, enrollment and terminal evidence. A child stop affects
only its tree. Slice two may reuse the item actions only before local dispatch. Keep device-owned input
read-only.

## A4. Find work

**Waiting for you.** `GET me/conversation-actions` returns `{asOf,total,approvals,questions,first}`. Use one
scoped repeatable-read snapshot and database cutoff. Preserve request IDs before the sidebar SQL collapses
categories. Count distinct decisions across all pages and children, independent of inbox, filters and pins.
Deduplicate by native kind and ID, external chat and request ID, or start intent. First is null or a safe
kind, summary, source and authorized destination ordered by expiry (null last), creation and stable ID. No
partial totals.

- Mirror actual decision guards including pending status, expiry, current binding and `approvals.decide`.
  Use `canHandle` for assignment, secure input and role escalation without self-approval. Role-only access
  links to approval detail without chat metadata. Count answerable trigger-person questions once per form.
  Exclude watchers.
- For serving external targets require an open classified request the owner can answer. Check options, live
  tree, turn, placement, enrollment and ceiling for local requests. Include offline requests only when the
  answer can still be accepted. Include actionable conversation-bound first-start reviews. Exclude
  standalone setup, closed requests and already-held answers. Archive only counts if still actionable.
  Recheck at open and submit. Invalidate on scope change, decision and expiry. On failed reads show
  unavailable and retry. Never retarget a stale click.

**Personal pins.** Add one initially empty `sidebar_pins` table keyed by org, account, kind (Bot or
conversation) and object ID, with pin time. `GET me/sidebar-pins` returns all visible pins newest first with
stable ID tie-break. `PUT me/sidebar-pins/:kind/:id {pinned}` uses insert-on-conflict-do-nothing or delete
under the authenticated scope. Serialize on the membership row. Last write wins. Repeating the same state
preserves order. Verify visible ordinary Bot or owned readable root at write and read. Exclude hidden or
archived targets, purge deleted objects and removed members. Refresh across tabs. A shared Bot mutation
would change another person's sidebar. No plugin dependency or migration for counts.

Use server title search with `q` and normal continuation. Query `archived=1` separately. Search visible Bots and permitted
routes separately. Restore via `PATCH C {archived:false}`. Restoring list membership never restores grants
or cancelled work.

## Candidate screen gaps for review

Resolve these discrepancies with the designer before accepting the affected screen.

| Area | Evidence and unresolved presentation |
| --- | --- |
| A1 | The chat titled Direct chat actually selects `limits` under the Bot Xiaoli. No standalone direct reply or new-chat handoff is illustrated. Bot creation, memory promises and Add model depend on permissions or installed capabilities. |
| A2 connection | The timer selects Codex and the home defaults to pay-core. Neither proves intent. A folder toast cannot open a native chooser. Missing states include explicit reselection, device without project, local ceiling, startup failure, empty scan and disabled plugin. The one-button mock omits trusted scope and digest. |
| A2 approval | Fixed options and complete text require matching driver evidence. Never allow from clipped command evidence. Full command availability depends on the separate P10 work. Mobile hides computer and project. Global decision shortcuts risk answering from another control. |
| A2–3 editor | Local text sends cannot carry native files or mentions. Fixed models, efforts and four modes are examples. The disabled local model chip and mode-only update API do not implement live model and effort switching. Keep that capability gap explicit. |
| A3 evidence | Immediate Codex steering is unprovable. Busy or waiting Codex has no live 38% reading. Step totals, diffs, prior approval, Slack counts and duration require actual events. The offline countdown and withdrawal require a live unclaimed wait. |
| A3 controls | Editing splices the queue and targets Xiaoli. Cancel discards text. Stop misses the direct queue example and disappears offline. Require recoverable drafts and honest stop availability. |
| A4 and shared shell | Overview lacks a defined destination. The static eight-result palette includes an unsupported Artifacts page. Restore only shows a toast. The mock counts only Codex and omits pagination and failure states. Browsers can reserve Cmd+N. |

## AGENTS.md rules touched

- Nest providers, explicit injection, exported Zod DTOs, org guards and scoped worker reads. Update Platform
  operations or justified human/UI exclusions. Keep device ceilings intact.
- Immutable numbered migrations with existence guards. Enable and force `org_scope` RLS via
  `rls_admits(org_id)` on new org tables in the same migration. Scope queue by parent.
- Transactional writes and deterministic outbox jobs. Distributed locks outside transactions. No
  replica-local authority. Log all model inputs, classify new drift and run replay fixtures.
- Web uses HTTP, design templates, bilingual messages, `defineQuery` and `useAppMutation`. One app per
  integration file, listed unit and dual-replica container tests, no fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
