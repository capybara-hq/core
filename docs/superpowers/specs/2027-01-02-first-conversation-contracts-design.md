# First conversation contracts

Proposed for [#2410](https://github.com/capybara-hq/core/issues/2410), 2027-01-02.
[Implementation plan](../plans/2027-01-02-first-conversation-contracts.md).
The first slice covers personal chat, starting a local tool and returning to work.
The examples describe behavior. Layout still needs review at all three widths.

A fresh composer says **Direct chat** and **No computer**. A person can type immediately,
use an authorized connector, pick a Bot, or connect their computer and choose a detected tool.
Keep the three choices independent where valid.

| Who responds | Where | Stored identity | Busy follow-up |
| --- | --- | --- | --- |
| Direct chat | No computer or a selected device, optionally a project | Native chat with the org's reserved agent | Next turn by default |
| Explicit Bot | Same location choices | Native chat with that Bot | Next turn by default |
| Local tool | Exact personal computer, optionally a project | External conversation with extension and target key | Show the driver's behavior |

A shared Bot separates each person's history, credentials, grants and memory. Mode, effort
and model remain changeable without confirmation. Show the actual effective selection and
when a change takes effect. A switch grants no new device authority. Keep any required
owner decision on the protected operation. Local runtime selection support is a separate
dependency where the current send protocol lacks it. Respect the administrator's per-connector
local-use switch. This slice grants no local connector bridge, delegation or cross-person handoff.

Routes below are relative to `/api/v1/orgs/:orgId` unless absolute. Derive account and org
from the authenticated principal and guard. Deny inaccessible IDs without revealing existence.
All new interactive writes require a user session. Check authorization again at commit.
PostgreSQL owns decisions. Send invalidations after commit and refetch on reconnect and focus.

## 1. Direct chat

**Choose one reserved native agent per org.** It preserves the agent/version foreign keys,
tool policy and replay path. Hiding the most recent Bot would retain its instructions,
memory and grants. A separate runtime would duplicate those controls.

### Creation and isolation

- Add `agents.is_direct boolean NOT NULL DEFAULT false` and a partial unique index on
  `(org_id) WHERE is_direct`. Keep the identity for the org's life. Derive
  `entry: direct | bot | target` for roots from the reserved flag or external kind.
  A descendant uses its root for navigation. Never derive entry from a title, device,
  agent name, visibility or message source.
- Existing agents stay ordinary, including similarly named defaults. Existing chat, eval,
  child and external rows, versions, logs, grants and memory stay intact. No attempt to
  infer intent from old automatic picks. Fresh and existing orgs use the same lazy path.
  Opening a composer creates nothing. On first valid direct send resolve an enabled chat
  model outside the transaction. Under `OrgLock`, recheck live org, actor and `agents.use`,
  reread the reserved row, insert it and version 1 together if absent and audit provisioning.
  A unique conflict rereads the winner. Provisioning can survive a failed send without
  creating an empty conversation. It needs no public create or manage privilege.
- Use the earliest surviving org owner (stable ID tie-break) as the required administrative
  owner, the actual provisioning actor as version creator and a kernel-authored definition.
  No delegated owner authority. Reassign under the existing offboarding lock without
  putting the reserved row in the Bot reassignment list. Fail closed if no owner exists.
  Give it a neutral prompt, no roster of named Bots, imported skills, personal settings,
  saved tool grants or privileged role. Enforce the acting person's effective permissions,
  current org policy and conversation profile at each use. Default to request approval.
- Use normal org visibility **inside authorized conversation reads and execution**. Restrict
  the reserved identity to this path. Filter public lists, search facets, counts, recent
  agent IDs, templates, member/admin APIs and Platform operations. Reject explicit IDs in
  creation, agent settings, version, avatar, owner transfer, deletion, channel, automation,
  assignment and agent-token paths, including direct requests by an admin. Keep a separate
  check for internal resolution after conversation authorization. Do not globally remove it
  from the visibility predicate used by history, runs or child ancestry.
- Never copy another agent's prompt, history, connector exclusions, credentials, model
  selection or automatic grants. For this slice omit long-term memory injection and memory
  tools for direct roots and their children, including late tool lookup. Skip optional
  `context@1` injection for direct chat. Deny the memory extension's tools at both
  listing and invocation. Preserve policy hooks.
  Ordinary shared Bot memory stays keyed by org, Bot and person. Deliberately referencing
  a readable conversation still uses normal mention checks. No plugin SDK change.

### HTTP and navigation

Extend `POST conversations/first-message` to take exactly one of `direct: true`, `agentId`,
or `target`. Both native branches require `permission`, use the same nested `message`
(including `clientMessageId`, files, tokens, model and effort) and the placement contract
below. Keep local launch options separate. A missing or stale explicit pick remains a
visible error. No fallback to another executor. Add a session read
`GET direct-chat` returning `{available, model, reason?, mentionableConnectors}` using
the neutral definition, current member and existing readiness/connector services. Use it
also for the direct composer after creation. Check resources and tools again on send.
A connector shown for setup conveys no permission.

Prefer the person's explicit enabled model. Otherwise use the first enabled chat model
in the template resolver's provider order. Show the resolved choice and submit it.
Store a different choice through normal selection events, never mutate a shared version
on a user's switch. Resolve anew on new chats even if the version's model is unavailable.
A stale explicit choice needs reselection. Keep existing history readable. With no chat
model, distinguish loading, listing failure (retry), org configuration
(`/capabilities/models`) and platform setup (`/admin/capabilities/models`). Members get
the responsible role and a way to retry. Link only where authorized. Keep drafts, history
and local startup reachable. Remove the shell's dependency on having a visible Bot.

Use the existing unique `(org_id, account_id, create_request_id)` and `create_request_hash`.
For new first messages hash the canonical submitted intent including executor, placement,
permission, project binding and full message. Exclude volatile resolved defaults.
After access checks return
the committed conversation and first events on identical retry (200, new 201), even if
models or resources changed. A changed intent with that ID is 409. Never rebuild the first
event or start a second run. First events, selection, conversation and run debt commit together.
Extend this rule to external sends without a location reference. Today
`externalRequestHash` returns null for those without either location proof. Never
reconstruct missing intent from today's defaults. If an old key cannot be matched,
return conflict and offer the authorized existing chat instead of resending.

Expose entry in detail, list, group rows and title results. Give direct chats a public
Direct chat identity with no Bot profile link, internal name or avatar lookup. Keep native
execution distinct from external even where a public agent summary is null. Add
`entry` to `GET conversations` and `GET conversations/groups` filters, before totals,
ranking, lateral row reads and cursor continuation. Use the native direct filter for its
own paged section even after attaching a device. Use disjoint Bot and target filters for
other sections. Preserve the [location](2026-12-27-location-sidebar.md) key, device-only
rows, exact paths and deleted-device history within filters. A location action carries
only its validated location unless an explicit Bot or tool action set the executor.
Keep server title search (`q`), continuation, archive (`archived=1`), unread positions
and normal visibility on all paths. No claim of full-text search.

## 2. No computer

**Persist the choice on the root.** An unbound conversation can currently create a
default device in `forNew` or acquire one later in `forTool`. Omitting an ID cannot
express a refusal.

### Policy and enforcement

Add `conversations.device_policy` with values `auto | none | selected` and default
`auto` for existing creators. Backfill bound roots as selected and leave historically
unbound roots on their previous automatic behavior. Label those accurately. Preserve IM,
automation and eval defaults. Check that none implies a native chat root with null device,
project name and path. Selected requires a device and never falls back on loss. Children
resolve the root through the existing tree. Missing, cyclic or foreign ancestry fails closed.

The first-message composer sends `devicePolicy: none` or `selected`. Require it for direct.
Default an omitted Bot placement with no device on this interactive route to none. An
explicit device implies selected. Local launches require an explicit listed device. Keep
automatic resolution internal to paths that already rely on it. For none reject device,
project, location reference, project binding, device grants, consent scope, project skills
and project-file tokens before any lookup with side effects. Extend
`GET conversation-permission-preview` with a disjoint none variant returning org profiles
and no device scopes. Return effective policy in conversation and permission reads.
Hash it on create. Permission changes cannot change placement.

| Boundary | Required result for none |
| --- | --- |
| Creation, preflight, location validation and tool discovery | Skip default selection and provisioning, owner facts, device probes and sandbox tools. No hidden prefetch of project files. |
| Execution | Refuse before `forTool` resolves a default. Check policy again under the root permission fence in `bind`, qualify the update and verify the stored binding. Never return an uncommitted candidate. |
| Other paths | Block sandbox instances, command/file/browser/port operations, local services, device-backed skills, `ctx.deviceAccess`, Platform calls or plugin actions acting for the run, even with an explicit unrelated device ID or cached grant. |
| Descendants and deferred work | Carry trusted root and originating run through subagents, background tasks, wakes, resumed approvals, retries and outbox jobs. Resolve again at admission. Deny detached device work or creation of an independent device task on this run's behalf if lineage cannot be proved. |
| Allowed | Platform model, library attachments and ordinary authorized remote connectors under current grants. A connector operation requiring a device still fails. |

Share a core guard in listing and execution. Never trust a client or extension to declare
the originating root. A separate interactive owner setup action can register a computer,
but cannot attach it to a run. No new SDK methods or grants.

### Continue under the original message

Offer **Connect and continue** under the latest native user message for a no-computer
chat, including when no device tool was offered. A blocked call returns a structured
`computer_required` refusal tied to that input. Render the action from the saved message
and policy, independent of assistant prose or a collapsed process block. Keep the exact
original text and references in the log. The person may dismiss, cancel, fix a directory,
or connect from here. A ready device alone changes nothing.

Use one owner-only `POST conversations/:id/connect-and-continue` with
`{sourceSeq, expectedLastSeq, expectedRevision, deviceId, project?, projectBinding?,
permission, clientMessageId, text}`. The action shows the exact device, directory and
a short editable follow-up such as “Continue with my request above on this computer.”
Submit it as an ordinary visible user message on explicit continuation. Keep the same
executor and conversation. Never silently rerun the previous tool, replay a side effect,
copy the first message or convert a native chat to Codex. Starting a local tool instead
opens a distinct draft with the person's chosen text and supported references.

1. Preflight the exact usable personal device, owner approval and project. No remote call
   while holding database locks. Require the work to finish or explicitly stop it first.
2. Follow initial permission lock order (device authority before root and conversation).
   In one transaction check owner, live enrollment, policy, binding, revisions and latest
   authored message again. Require a live, unarchived root with no active or unconsumed
   input, paused or queued work, open waits, live descendants, background tasks or unsettled
   stops. Serialize new work registration with this same root fence. A race returns 409
   with a reload action. Cancellation, rejection and stale plans leave policy unchanged.
3. Bind once, publish the permission revision, audit source sequence and activation
   boundary, append the follow-up via the native message path and owe the run together.
   Persist the follow-up sequence as `conversations.device_enabled_from_seq` (nullable,
   null for prior roots). Old work cannot acquire new authority. Check its original root
   trigger sequence against this boundary on every delayed admission, including child
   runs and wakes. A missing origin after this transition denies device access.
4. Use the submission receipt in section 4 with the full continuation intent. Check
   committed retries before stale preconditions. Different choices cannot win a second
   binding. On lost response read back the original result. This slice has no rebind
   to another computer. Show offline, revoked and unavailable separately.

## 3. Connect, allow and detect

**Start from the owner's inventory and join observations by exact identity.** Target
discovery deliberately omits some devices. A join starting from targets loses the very
computers that need setup. Keep sign-in and service permission separate because the
service files become authoritative during setup.

This revises only the entry and return rules in
[discovery](2026-12-27-local-agent-discovery.md),
[owner setup](2026-12-29-owner-setup-review.md) and
[first start](2026-12-29-local-start-approval.md).
Allow deliberate setup from connection success and the new composer, and exact
first-start review inside the conversation. Retain manual device details. No passive
start, approval prompt, permission increase, unsigned upgrade exception or second
per-tool registration.

### Link identity and draft

1. Flush a versioned local draft before leaving the composer. Use same-tab session
   storage keyed by deployment, account, org, conversation or fresh draft ID. Keep text,
   ordered mentions, valid uploaded IDs, executor, model, effort, mode, location and
   return anchor. Keep each draft revision separate from pending sends. Never persist
   raw files, secure inputs, credentials, login codes, consent proofs or launch grants.
   If storage fails retain the mounted composer, warn and offer a separate login tab.
   Do not navigate away and lose text.
2. Use the published `capybara-device login --url <deployment>` flow. Offer code entry
   in the originating tab using the existing link page and terminal comparison. Carry
   a local return ID through that flow, bound to the one active draft attempt. Keep
   server identity confirmation separate from this navigation hint. Ask the local
   ceiling questions before opening the browser for a fresh login, default off. Recheck
   on the actual enrollment. Never reset or raise a recovered or replaced enrollment
   based on an earlier answer. No change to the machine login wire format.
3. For new sign-in use `POST /api/v1/device/confirm`'s exact device and machine IDs
   with the confirmed org and current session. For replacement the response identifies
   the **predecessor**. Add an opaque random `linkId` to that response and a nullable
   unique `device_relogin.link_id` on new proposals. Keep existing decisions untouched.
   Add session-only `GET devices/:id/link-result?linkId=…` joining the exact proposal,
   current owner and active enrollment. Return pending, cancelled, superseded or committed
   with the current successor ID only. Check the predecessor, org, device and current
   owner even after pending account/session columns are cleared. Keep the return ID
   local. Only the tab completing confirmation for its own entered code may associate
   the result with that attempt. Never expose candidate,
   code or hashes. Reuse the confirmation locks, unique code and durable single outcome.
4. Wait for the matching machine's authenticated handshake and current online lease.
   A heartbeat, same name, latest timestamp or new row in a list is insufficient.
   If confirmation happened in another tab or browser without the matching local return
   context, require explicit selection of the confirmed computer in the original composer.
   Never guess, broadcast grants or copy the draft across devices. Expiry, wrong org,
   ambiguous or lost confirmation leaves the draft recoverable and offers a fresh check.
5. Restore only in the same identity scope. Revalidate selections, references, project
   path and capabilities. Mark missing choices and retain text. Preserve later typing on
   remount and on navigation to the created chat. Clear only the acknowledged revision,
   clear sensitive local state on sign-out/account switch, isolate orgs and expire abandoned
   drafts at the end of the tab session. A return never sends. Keep uploaded files visible
   if a text-only target cannot take them and ask the person to remove them or choose a
   compatible executor.

### Read model and ownership

Core lists personal computers from `GET devices` even with no serving local plugin. Use
the owner's binding and provider declarations. Keep offline entries. Omit logged-out and
deleted machines from new choices while retaining their history. Extend owner reads with
the current machine ID, enrollment revision and a verified connection indicator where
missing. Overlay `GET conversation-targets` for launch options and the official
`local-agents` org component's setup data for reasons. Join by org, person, device and
matching enrollment. Discard late responses after changes, reread owner state and require
fresh detection for the current placement. Use independent service and tool states.

| Evidence | Presentation and recovery |
| --- | --- |
| Confirmed without handshake, or offline | Signed in, waiting for this computer, or offline. Keep draft. Retry connection. |
| Disabled provider, missing plugin, denied access or lookup failure | Keep the row. Distinguish administrator setup, permission refusal and unknown status with retry. |
| Machine ceiling off | Explain the local setting and show the supported local command. The web cannot raise it. |
| Online, service absent or stopped | Show setup for this computer. No automatic ensure. |
| Matching open start intent | Awaiting owner permission. Show the single review action, denial and expiry. |
| Claimed setup, starting, rotating or sealed | Show actual phase. Wait for settlement or offer the existing recovery path. |
| Running with detection in flight | Detecting. Refetch automatically with bounded backoff. On timeout show unknown and retry. |
| Scan finished | Distinguish no installation, old version, login needed, hidden by preference, inspection failure and unknown login. Offer install, login, settings or rescan as appropriate. |
| Current usable target | Show actual model, effort and mode choices. Validate again at launch. Unknown evidence cannot be displayed as ready. |

**Core** owns trusted presentation, authorization, matching and invalidation. Use existing
org component query/action transport, bound to the platform local-agents page `agents`.
**Plugins** owns a narrow `setupStatus` response for the selected device. Extend its
current `{state,name?}` with `deviceId`, optional `placementId`, `reason`,
`scan: unknown | detecting | complete | failed`, `checkedAt` and
`tools: [{kind,visible,ready,reason?}]`. Keep tri-state readiness. Use closed reason
codes for the conditions in the table. Reuse inventory, `selectAgent`, setup claim and rescan.
Invalidate stale scans on enrollment or service generation changes. Expose only observations
bound to the current placement, otherwise require rescan. Core verifies placement against
its own reads. No plugin HTML, free-form command, endpoint or returned permission controls
the review. Missing or invalid data means unavailable or unknown. This component payload
and the existing `setup` and `rescan` actions require no new public extension point,
plugin-client export or general SDK method.

### One owner decision

- For same-tab entry offer `login --url <deployment> --no-browser` and the existing
  user-code form. Where the machine ceiling is off, point to
  `capybara-device services enable` for the correct connection. Service permission and
  the separate outside-sandbox command setting have different scopes.
- Opening setup deliberately for **one computer** invokes the existing org-page
  `setup {deviceId}` as the signed-in person. While preparing, show progress. If already
  authorized it can start without another grant. Otherwise use the exact kernel
  `hostReview {deviceId,intentId,service,digest}` and fresh `GET devices/:id/host-decisions`.
  Show one inline platform review with computer, owner, execution account (or “your OS
  account” if unknown), outside-sandbox execution, service, lifetime, switch effect,
  expiry and file version/digest. The only affirmative permission button is **Allow and
  detect**. No preceding switch or subsequent approval of the same files. Opening a
  page, passive refresh or loss of the originating action never invokes setup.
- A detached start may return without a hint. Keep the current page and let the owner
  explicitly inspect and select a pending review for that computer using the same
  trusted list as device details. Never select a request by timing or list position.
  Extend owner-only review reads for conversation-bound starts with the
  verified conversation and first message identity. Reuse the existing pending decision
  for that input. No org setup action masquerading as a conversation action.
- Submit `POST devices/:id/host-decisions {intentId,allow}` with session and
  `approvals.decide`. Require the actual personal owner even for admins. Under owner,
  authority and enrollment locks verify open/unexpired scope, machine and epoch, ceiling,
  service, current approved extension revision, digest, consent revisions and any first
  input binding. CAS the one decision. Write switch, exact service consent, audit and
  startup/rotation outbox atomically. Denial creates no grant. A second decision reads
  the actual outcome or gets stale and refreshes, never an inferred success. No grant
  for arbitrary commands, private networks, directories or other services.
- Reuse the plugin's per-owner start claim, identical live setup intent without extending
  expiry, placement generation and kernel job claim. A committed approval is distinct
  from a running service. Observe the exact ready placement, then rescan that computer
  through the plugin with its detection claim and refresh targets automatically. Stamp
  scans with the daemon's supervisor-supplied placement ID in the private detect response
  and a nullable plugin device-state column. Keep old observations as history only.
  Return the current placement ID on the core owner read. Send the observed ID as
  `expectedPlacementId` for a detected local launch. Compare under the device fence
  with the current ready placement and enrollment before creating the conversation.
  At admission require that same placement or the authorized successor from the
  exact conversation-bound first-start decision for this message and enrollment.
  This comparison cannot authorize a launch or bypass first-start review after an
  update. Drop responses from superseded scans. A changed revision, expiry,
  revoked session, silent handoff invalidation or timeout shows the reason and retry
  in place. Never blindly repeat a decision after a timeout.
- A bound first send stays at cursor zero while its exact decision is pending.
  The existing decision outbox wakes the original start on **either** decision.
  Recheck approval and receipt before dispatch. Denial or expiry reports failure.
  Approval reuses the original message ID. A later service update without such a binding
  can reopen setup in context but cannot replay an arbitrary follow-up. Retain the text
  and check its receipt first. Once dispatched with uncertain outcome, never auto-resend.

## 4. Busy sends and delivery

**Reuse ConversationQueue and make admission a server decision.** A client busy check
races run completion and another tab. A second queue would diverge from pause, skill,
automation and wake handling. Only native chats have editable queued messages in slice one.

### Native HTTP and storage

Extend `POST conversations/:id/messages` for ordinary native input with
`intent: auto | supplement` (default auto). The composer always sends a stable
`clientMessageId`. Require it for queued or explicit supplement submissions.
Preserve the existing event path for idle requests without an ID and reject a busy
request lacking one before effects. Require a session for the new queue and supplement
actions. Keep internal channel, automation and explicit retry semantics separate.
Reject local-only fields for native writes and native-only intent for external writes.

| Operation | Contract |
| --- | --- |
| Submit | 202 with `{state:"posted",event}` or `{state:"queued",item,paused}`. A removed retry returns `{state:"taken_back"}`. Queued acceptance never implies model consumption. |
| Recover | Owner `GET conversations/:id/submissions/:clientMessageId` returns current receipt including posted event sequence, queued item/version or taken back. Absence is inconclusive during a race. Reconcile or retry the identical request with the same ID. |
| List | Existing `GET conversations/:id/queue` returns ordered items, pause, generation and reason. Include version, editable input, safe chips, source and allowed actions. No resolved private blocks in summaries. |
| Edit | `PATCH …/queue/:itemId` with expected version and replacement text plus ordered tokens. Preserve bound uploads, skill and model choices. Revalidate, rerender skill arguments, replace prepared content and increment version atomically. |
| Take back | `DELETE …/queue/:itemId?expectedVersion=…`. Keep an exact local recovery copy before deleting. After confirmed removal restore it to the editor or a separate recovered draft if occupied. Never overwrite later typing. |
| Supplement | `POST …/queue/:itemId/send` with expected version and active run ID, or new input with `intent:supplement` and expected run ID. Only on a still eligible current native run. |
| Refresh paused head | `POST …/queue/:itemId/send {refresh:true,expectedVersion,expectedGeneration}` only for a stale reference on the idle head. Send one refreshed item and resume in order. |
| Resume | Existing `POST …/queue/resume {expectedGeneration}` clears the observed pause and owes dispatch. Match the observed pause generation so an old retry cannot clear a later stop. |

The editor works on a copy. Cancel, validation error, failed save and navigation do
not delete or reorder the original. It remains eligible to run while editing. Display
this fact. On concurrent edit or claim return 409 with a refetch cue, keep unsaved text
separate and show which version ran. Never silently enqueue it again. A take-back cannot
undo a committed event. Resubmitting a recovered draft creates a fresh ID.

- Add `version bigint DEFAULT 1 NOT NULL` and nullable `prepared jsonb` to
  `conversation_queue`, plus `conversations.queue_pause_generation` default zero.
  Advance on each new pause. Extend pause reasons for stale references or invalid picks.
  Keep positions, file columns, schedule, automation and skill markers. Existing items
  retain their meaning. Keep automation edit/removal release accounting and explicit
  conversion to personal input. No implicit conversion on a read or ordinary enqueue.
- Add a small `conversation_submissions` receipt keyed by org, conversation and client
  message ID, with author, canonical initial request hash, optional queue item ID,
  disposition and optional event sequence. Unique item lookup for reconciliation.
  Store no text. Retain with the conversation, including take-back tombstones. Queue
  deletion alone would allow a late POST retry to resurrect withdrawn work. Recheck
  owner on every read. Use existing queue and event idem keys for preexisting rows.
  Create the receipt when modifying such a queued row. Keep offboarding, archive and
  deletion cleanup consistent with removed rows. An inaccessible conversation exposes
  no receipt.

### Ordering and reference checks

1. Resolve duplicate IDs before expensive work and again under the conversation row
   lock. Same intent returns its current receipt, including after edit or dispatch.
   Changed payload or operation conflicts. Perform normal message validation, resource
   reads and skill rendering outside the transaction. Duplicate preflights may repeat
   reads. They cannot issue duplicate model work.
2. Lock conversation first, then affected queue rows. Recheck live owner, membership,
   writable native root, referenced authority and selection revision. All writers,
   including edit and resume, follow this order after any required authority locks.
   Decide busy from active runs (queued, running or waiting, including compaction),
   an unconsumed user event beyond `consumed_seq`, a queue head or pause. Thus two
   simultaneous idle sends cannot both become the next input. Idle auto uses the normal
   event append. Otherwise use the locked part of `ConversationQueue.add` in **this**
   transaction. No nested independent commit. Keep the cap of 20, return queue-full
   with draft intact, append after the last position and preserve FIFO. Enqueue alone
   never skips a question, clears a pause, changes selection or writes a user event.
3. Extend `QueueInput` with the same marker-ordered `MessageToken[]`, timezone and locale.
   Support all five existing @ references (`file`, `projectFile`, `conversation`,
   `connector` and `resource`). Validate U+FFFC marker count, order and limits on
   enqueue and edit. Keep file tokens distinct from adjacent upload IDs.
   Preserve original text, duplicate markers, normalized IDs and safe labels for editing.
   Use `resolveExtraFlow` and the direct message builder. Persist the prepared snapshot
   including rendered text, inline offsets, attachment and block order, project files and
   exact root, conversation refs, connector mentions, upload labels and selection.
   Bind uploads in the enqueue transaction. Reject unsupported skill combinations as for
   direct send. Never store live credentials or approvals. Show when a resource was read.
4. At edit, dispatch and send-now, check author, skill, enabled model and effort,
   attachment ownership, source conversation readability, exact project binding and
   reach, connector eligibility, credential and grant revisions. Compare against the
   snapshot under current authority. Use only transaction-local facts at consumption.
   Where a remote permission cannot be proved from current durable facts, pause and
   offer a refresh of the idle head. On this explicit action run the normal direct-send
   preflight outside the lock, then commit the refreshed head and dispatch together
   only if the version, idle state, authorization and pause generation still match.
   Explain that refresh reads current content. Never fetch
   new contents in a retry, drop an inaccessible mention or publish stale material.
   Keep the head and the rest intact on refusal. Redact inaccessible chips on read.
5. Reuse `RunQueue.ensureRun` and `dispatchQueuedIn`. One idle claim removes the
   head, writes any selection event then one ordinary `user_message` with the same
   idem key, records its posted receipt and owes the run atomically. Replan the
   stored model/effort at dispatch. Apply current permission policy. Preserve exactly
   the direct event format and append-only history. Stop or failure pauses outstanding
   items. Resume and removal retain existing held-tree wake rules.
6. **Add now** deliberately bypasses FIFO for one item. Reuse `sendNow` with the same
   checks, receipt, append and removal transaction. Follow existing message handling
   for skippable questions and tell the person about the skip. Never imply an approval,
   interrupt, or guaranteed consumption before the run finishes. Refuse stale run,
   stopping, compaction or incompatible model changes without removing the item.
   The UI keeps Stop reachable while typing and retains the draft. Child stop affects
   only that subtree. A repeated destructive action reconciles against item/receipt
   and version. One of claim, take-back and send-now can consume an item.

Native queue storage, HTTP and dispatch require no public plugin interface change.

### Local tools in slice one

Keep `external_user_message`, `interrupt`, expected mode revision and the existing delivery
cursor. No native queue endpoint for these rows. Advertise the behavior on the selected
target and current conversation. Recheck the active provider and options when sending.

| Actual path | Text before sending | Evidence afterwards |
| --- | --- | --- |
| Claude Code and current base ACP drivers, busy, ordinary send | Wait for the next turn on this computer | Driver accepted into its queue, then started if observed |
| Personal Codex, busy, ordinary send | Try to add to this turn. Otherwise wait for the next turn | Report steer only on matching turn acknowledgement. Missing prerequisites or explicit refusal can take the base path. Transport ambiguity stays unknown. |
| Explicit interrupt where supported | Interrupt this turn and send next | Report interruption requested separately from confirmed stop and subsequent start. Never substitute for a supplement. |
| Idle, resumed process, unknown capability or changed state | Start or resume where verified, otherwise show unconfirmed behavior and withhold unsupported controls | Use the actual driver outcome. A running process or a false interrupt flag proves no queue position. |

Add a bounded optional busy behavior to target device options and expose it on current
reads. For authoritative feedback add a strictly parsed SDK external event
`external_input` with `{treeId,turnId,action}` where turnId is the admitted message ID
and action is `queued | steered | interrupt_requested | started`. The daemon emits from
the actual branch. A queued input may later start. Mirror only against the correct
owner, org, conversation, placement, tree and dispatched admission. Deduplicate by
message and action, reject impossible transitions and prevent late events regressing
terminal state. This is display evidence only. Never advance delivery, grant permission,
prove a stop or retry from it. The kernel supplies no fabricated outcome for absent
reports. Ship SDK types/parsers, isolation and device consumers before the producing
plugin. Require compatible core and device before emitting the new event.

For an existing eligible local session, show **waiting for this computer** only for
a real waiting `local_send_windows` record, with server deadline (message creation plus
ten minutes). Reconnect rechecks original enrollment and authority. Cancel through
`POST conversations/:id/local-sends/:messageId/cancel` only while unclaimed.
Distinguish cancelled, expired, unavailable, signed out, archived and uncertain from
accepted, running and finished. A claim alone proves no receipt. Reconcile with
`device_host_decisions`, mirrored turns and `external_send_result`. Never auto-duplicate
unknown work. No offline first-start guarantee. Keep that draft. Stop requested,
waiting for stop confirmation and stopped are distinct. Use the original click boundary,
enrollment and exact terminal evidence. A replacement cannot inherit an old stop.

In slice two the same submitted vs queued distinction can cover local chats. Only
pre-dispatch platform-owned items would be editable. A claim must check the preceding
terminal turn, original mode/enrollment and stop fence, then atomically create one
external message and delivery debt with the same client ID. A driver queue, delivery
window or unconfirmed dispatch never becomes an editable item. No local queue table
or speculative scheduler in slice one.

## 5. Two sidebar contracts

### Waiting for you

Use `GET me/conversation-actions` returning `{asOf,total,approvals,questions,first}`.
First is null at zero, otherwise a safe kind, source, request reference, expiry if known
and authorized destination. Sort earliest expiry first (null last), then creation and
stable source/ID. Use one org and session-scoped repeatable-read snapshot with a single
database cutoff. Count distinct **decisions** before grouping or pagination. A question
form counts once. Two approvals in one child count twice. One item mirrored into inbox,
a child, root and group counts once. Use native type and row ID, external conversation
and request ID, or start intent ID. Compute first and totals after all eligibility checks.

- Share decision predicates with the write paths. Native approvals require current
  `approvals.decide`, pending/unexpired status and `canHandle`, including assignment,
  secure input only for its recipient, current role and no role self-approval. Check
  live binding and any required complete review. A role approver may open the approved
  detail surface without access to the chat. Expose no private chat title, prompt,
  command, project or root ID through that path. Questions require the trigger person,
  pending status, unexpired answerable form and no watcher. Use the actual answer guard.
- Require a live serving target and authorized owner for external requests. Exclude
  answered, closed, unsupported and unclassified requests. Check exact option scope,
  tree, turn, placement, enrollment, current ceiling and active authority for local
  decisions. Count an open offline request if the server can still accept an answer.
  Once an answer is held for delivery it no longer needs a decision.
  Count live, conversation-bound first-start reviews the owner can decide as approvals.
  Standalone machine setup stays on Devices. Keep all counts independent of inbox
  dismissal, page filters, location pages, pinned rows and archive visibility. Only
  include an archived item if its decision remains available through an authorized route.
- Factor candidates **before** `nativeActionsSql` and `externalActions` collapse to
  distinct categories. Preserve request IDs internally and batch-check SDK ceilings.
  Aggregate all candidates, with bounded internal batches if necessary. Use reachable
  ancestor and visibility checks for chat links. A broken chain grants no navigation.
  No truncation or partial success. A failed read shows unavailable with retry.
  Invalidate on decisions, timeout, scope and membership changes. Refetch at expiry
  and on focus. Recheck on open and answer, including mobile resume. An answered or
  replaced request cannot transfer a click to the next item.

### Personal pins

Use one `sidebar_pins` table keyed by `(org_id,account_id,kind,object_id)`, kind
`bot | conversation`, with nullable `pinned_at` and monotonic version. Empty for all
existing users. `GET me/sidebar-pins` returns authorized rows ordered by pin time
descending then kind and ID, with cursor continuation. Use the same projection in
ordinary lists for pin state and version. Put pinned rows above their peers within
their section and deduplicate by ID. Preserve ordinary recency, location, counts and
read position. No manual ordering in this slice.

`PUT me/sidebar-pins/:kind/:id {pinned,expectedVersion}` sets a desired state under
a transaction. Validate a visible ordinary Bot or the person's readable root, then
insert version one when the expected version is zero (absent), or compare and
increment the existing version under row lock. Recheck a concurrent insert winner.
Identical desired state is a no-op and retains order. A stale opposite request is 409.
Unpin retains a null timestamp and version to fence delayed writes. Join visibility
before returning rows, totals and cursors. Hide archived pins until restored, purge
on deletion and membership removal, and recheck access after revocation. Never show
a placeholder for inaccessible objects. Refresh on other sessions' invalidations.
Both sidebar changes use existing permissions and require no SDK change. No count
table or shared Bot preference is needed.

## Product decisions for review

The plan uses these recommendations pending product review.

1. **Should fresh direct chats remember earlier direct chats?** Start with no
   cross-chat memory. Users can explicitly reference earlier work. This avoids an
   invisible persistent persona.
2. **What happens to older queued work when a computer is attached?** Require an
   idle boundary and let the person finish or take back queued work first. This keeps
   the previous no-computer promise without silently giving old work new privileges.
3. **What counts as a service approval in the badge?** Include conversation-bound
   first starts. Leave standalone setup on Devices so every badge item relates to
   conversation work.

## AGENTS.md rules touched

- Keep the dependency direction. Core owns enforcement. Plugins use the SDK and
  private component data. Web speaks HTTP, uses design templates, bilingual strings,
  `defineQuery` and `useAppMutation`. Use reviewed layouts and workflow-owned baselines.
- Use Nest providers with explicit injection, exported Zod DTOs, org actions and
  session checks. Update Platform operation schemas or documented exclusions.
  Interactive grants stay human-only. Never expose secrets, credential handles or
  unrestricted device actions to a model.
- Use immutable numbered SQL migrations with existence guards. Each new org table
  gets `org_scope` via `rls_admits(org_id)` with RLS enabled and forced in the same
  migration. Scope every read, worker, claim and hint. Keep extension data separate.
- Use transactional row locks in consistent order. Use existing authority fences and
  outbox with deterministic BullMQ IDs. Acquire distributed locks outside transactions.
  No replica-local decisions, external calls in transactions or timers for durable work.
- Preserve append-only replay. Record every model-visible input and assign a
  `DriftReason` to new visible input. Run zero-drift fixtures before and after request
  changes. Keep owner and sandbox restrictions on every tool path.
- Regenerate the SDK report and add package changesets for public changes. Use fake
  extensions in core, one app per integration file, listed unit and dual-replica
  container tests, deterministic barriers and no fixed sleeps or per-test timeouts.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
