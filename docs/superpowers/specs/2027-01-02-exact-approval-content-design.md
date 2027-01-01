# Approve the exact operation

Proposal for [#2410](https://github.com/capybara-hq/core/issues/2410), P10, 2027-01-02.
See the [implementation plan](../plans/2027-01-02-exact-approval-content.md).
Both documents await review. All new names, limits and defaults below are proposals.

## Decision and acceptance criterion

Freeze the complete operation when the tool asks. Give each occurrence a fresh identity.
Carry a small description of its completeness through every hop. Fetch the immutable
content privately for review. Require a receipt for that version at the decision API
and compare it again with the operation at the last point that can still refuse it.
A missing byte, field, capability or live binding prevents a positive decision.
Denial and cancellation remain independent of loading the content.

For example, two 6,000-character commands share a prefix and a suffix. One has an
extra pipeline in the middle. They must produce different reviews even if their cards
look identical. Reading the first cannot authorize the second, including after a
device reconnect, tab switch or delayed outbox delivery.

The guarantee covers the invocation and the authority granted. It cannot predict shell
expansion, the future contents of a script, DNS answers or everything a vendor process
does after receiving permission. Show those boundaries. Keep existing sandbox, profile,
delegation, filesystem and network checks. For vendor RPCs the last controllable step
is answering the exact suspended call. Enable positive replies only for a reviewed
driver/version/method whose contract fixes the operation until the answer. A digest
alone cannot make a mutable or opaque vendor action trustworthy.

## What exists today

Checked against core `af051c501`, plugins `origin/main` at `22264375d` and
`kettu/1-p02-p03-m04` at `2672850ba` (P02 starts at `d7041bea0`).
Paths below are relative to `packages/kernel/src` or `plugins/local-agents` unless qualified.

| Boundary | Evidence and consequence |
| --- | --- |
| Native command | `tools/pipeline/review-command.ts` and `tools/approvals/request-command.ts` keep the ordinary command before clipping the event. `conversations/events/permission-review.ts` sets 32,768 UTF-16 units for that review path and 2,000 for display. `tools/approvals/records.ts` strips outside environment and internal subject. Use the actual `outsideExec.command` for escalation. Existing candidate and command hashes cover specific facts. Neither establishes full review of every file operation. |
| Private host | `tools/pipeline/network-blocked.ts` clips `given.command` to 2,000 **before** storage. `tools/approvals/requests.ts` stores empty input. A surrogate pair can leave 1,999 units. `tools/network-asks.ts` offers one private host at a time. The command already ran. Its kept result is resumed, never replayed by this grant. `once` grants access for the run and `always` remembers a host on the device. |
| Driver | `daemon/drivers/process/format.ts` selects the first familiar field, sometimes joins argv, then slices. Claude and ACP can lose everything except a path or a 4,000-unit prefix. Codex also formats summaries. See the matrix below. |
| Mirror | `daemon/events.ts` drops standalone command and cwd from `external_request`. `trimText` **does** add a textual note above 16 KiB, but cannot detect earlier loss. `packages/plugin-sdk/src/conversation-target/external-events.ts` parses selected fields with 64 KiB text, 128 KiB event and 1 MiB batch limits. There is no structured evidence of completeness. |
| Consent | `device-access/host-decisions.ts` checks owner, live placement, enrollment and turn, stores options as scope and a ten-minute expiry. `conversations/external/service/writes.ts` resolves one request and owes delivery. `device-access/local-admission-actions.ts` claims dispatch. The answer action and `daemon/sessions/guards.ts` check the option, without an operation digest. |
| Surfaces | `inbox/inbox.service.ts` lists native `ApprovalView`. `conversations/external/service/mirror.ts` separately cuts title/body for a kernel inbox item linking to chat. P02's `apps/web/src/components/approval-card/review.tsx` refuses private commands of length ≥1,999, including genuine originals. Its 300-code-point expansion and P03/M04 gesture and resume checks cannot establish source completeness. External cards still answer by option. |

## What the person authorizes

Apply this contract to native command, file and network asks, invocations exposed
through generic tool approval (including a string `input.command`), and all local
agent permission requests. Classify by server-owned operation type and effective
answer semantics. Optional `purpose`, translated labels and button order have no
authority. Git is also a grant. The gateway held a push and the command returned.
Show the exact remote, repository, attempted updates and triggering command. Capture
all refs before the filtering and capping in `tools/git-asks.ts`. Refuse an opaque
or partial update list. Label the existing task-wide repository permission and
standing permission explicitly. Settlement itself never retries the push.
Secure input, platform revision consent, service installation, login
and ordinary questions keep their separate protocols. No new prompts for operations
which never ask. Every path that would approve an in-scope ask, including automatic
settlement of that ask, must establish completeness.

| Operation | Required review data and final comparison |
| --- | --- |
| Execute | Tool, executable/interpreter where selected, exact script **or** ordered argv with empty arguments, effective absolute cwd, device/project, sandbox or outside mode, input redirections/stdin and explicit environment overrides, timeout, relevant rules, requested extra rights and any explicit destinations. Resolve defaults once. Distinguish an arbitrary script's unknown future traffic from an omitted requested destination. |
| File | Show every action in order, absolute source and destination, create/overwrite/delete/rename semantics, mode and flags. Write needs the entire new body. Edit needs the exact old/new text, match rules including `replace_all`, or a complete patch with all hunks and metadata. Include supplied diffs and base revision. Generate a lossless diff when authorized base bytes are available. Show full replacement text with “Previous version unavailable” when the operation is an unconditional replacement. Require the base for a base-dependent edit or deletion. Read needs path and range, never the returned bytes. |
| Network | List protocol, host or origin, explicit port or the actual omitted-port semantics, exact action, selected subset, scope, lifetime, device, service and retry effects. Show original spelling and policy canonicalization, including IPv6 and internationalized names. Keep site origin/action, loopback root/port and private Browser service attempt distinct. Preserve policy checks on resolution and use. |
| Grant | Identify separately any proposed directory, host, rule, permission set, scope and expiry. A permission grant must contain the full permission set. It cannot stand in for missing edit or command input. Bind every offered option to its actual effect. Show any reach beyond this action before selection. |

Capture native inputs after validation and final transformations, before formatting,
policy summaries or clipping. Carry an immutable reference to the actual execution
descriptor from dispatch into the blocked-network handler. Show “Already ran” next
to that complete command and cwd, followed by “Allow this host for this run” or
“Remember on this device”. Include exact requested host and port as reported and the
actual breadth of the rule. Keep every reported target associated with the invocation,
distinguishing requested, refused and offered targets. Missing or lossy reports cannot
authorize an inferred host. A separate offer for one host never authorizes the rest.
If a Browser retry changes URL, service, action or input it needs a new review.

Use the native file guard and path lease. Pin the base identity/hash and the expected
result where applicable, validate under the lease, and require a conditional write at
the provider if concurrent outside writers could invalidate that base. A digest-only
file preview is insufficient. When bytes do not yet exist (for example a generated
image), stage the output before asking to write or refuse the outside write and offer
generation into the workspace instead. Do not acquire broader read permission to
manufacture a diff.

## Evidence for the six local tools

These observations include **synthetic fixtures**. Installed CLI behavior still needs
verification. The four ACP adapters share `daemon/drivers/acp/permissions.ts`.
They can inspect the original `session/request_permission` toolCall, rawInput,
locations, content and options when supplied. Today they slice a string command,
summarize rawInput or take text content, and use the host launch cwd. Treat locations,
titles, adjacent activity and launch cwd as hints unless the exact version proves
their semantics. All six need a complete target when network access is requested.

| Tool and evidence | What to freeze before summarizing | If evidence is insufficient |
| --- | --- | --- |
| Claude Code, `daemon/drivers/claude.ts` | `can_use_tool` carries control ID, tool name and input. Capture Bash command, full Write content, Edit replacements, flags, URLs and paths when present. Freeze the same input used as `updatedInput`. Permission suggestions may widen access. | Launch cwd alone cannot establish a mutable shell cwd. Say “Working directory unconfirmed” or “Edit body missing”. Decline or issue a smaller explicit request. Suppress unverified suggestions. |
| Codex, `drivers/codex.ts` and `codex-protocol.ts` | Capture raw command string or legacy `execCommandApproval` argv before `join`, explicit cwd and network context. Legacy `applyPatchApproval` can carry a fileChanges map. Parse every value. Freeze any full permissions object and result map. | Modern file approval may supply only reason and `grantRoot`. Show “Write root only, changes unavailable”. Do not infer a diff from another item. Omitted command/cwd, unknown RPC or turn-wide permission without an exact one-shot effect requires decline or local review. |
| Antigravity CLI (`agy`), `daemon/agents/agy.ts` | Fixture `test/fixtures/bin/agy.mjs` supplies `toolCallId` and `rawInput.command` with proceed-once/cancel. Capture this request's actual input, explicit targets and any structured changes. | No fixture proof of per-call cwd, edit completeness or “always” scope. Identify the missing field, offer rejection or retry with explicit context. |
| GitHub Copilot CLI, `daemon/agents/copilot.ts` | `test/daemon/drivers/copilot.test.ts` exercises option filtering even in allow-all mode. Shared ACP fixtures can be title-only. Accept a verified command, change or destination schema if actually supplied. | Say “Only a description was supplied”. A mode or an allow-once option proves no content. Reject or cancel and retry in the CLI. |
| Qwen Code, `daemon/agents/qwen.ts` | Tests show `kind` and `rawInput.file_path` for reads and edits. A verified path-only whole-file read can be complete. Parse the full body for writes and raw command for execution. | Show “File path only, edit unavailable”. Drop persistent project/user choices and `proceed_once_and_switch_to_default` even if called one-shot. Offer cancel or smaller edit. |
| Kimi Code CLI, `daemon/agents/kimi.ts` | Keep the narrow verified question shape (`rawInput.type` and the entire option set) separate. For permission RPCs require the same full ACP evidence. Preserve the exact option mapping. | Mixed, partial, persistent or plan-switch choices cannot prove a question. Say “Permission details unconfirmed”, offer safe rejection or cancellation. Never promote a plan option to allow. |

For every driver, bind the native control/RPC ID with its type, peer generation and
session. Retain the raw result mapping privately. Never use a sanitized or shortened
vendor ID as the sole key. Issue fresh public random request IDs and opaque option
IDs. Validate uniqueness after mapping. A question is exempt only under a reviewed
non-authorizing method with an all-choice set and a matching final driver check.
Unknown, mixed or missing evidence cannot take the question route. No synthetic
“Deny” that sends an arbitrary option. Use a verified negative response or the
protocol's cancellation, otherwise stop that turn safely. Offer “Handle on computer”
only when a real native prompt is reachable. Otherwise explain how to deny, then
retry locally or split the request. Never replay it silently in a different mode.

## Public contract and identity

Add SDK exports in `packages/plugin-sdk/src`, with strict parsers and cross-runtime
test vectors. Keep the current external event size limits.

| Interface | Proposed change |
| --- | --- |
| `approval-review.ts` | `ReviewBodyV1` is a discriminated union for the operations above. `ReviewManifestV1` carries version, fresh source nonce, operation kind, source generation, completeness, reason codes, and for complete bodies exact UTF-8 byte count and digest. Bind vendor method, version, cwd provenance and option effects in the body. A distinct `ReviewBindingV1` covers the live request identities below. |
| `conversation-target/external-events.ts` | Add optional `external_request.payload.review` and preserve it in `parseExternalEvents`. Optional on the wire only. An advertised complete manifest starts locally as `unverified` in core. Derive a separate public projection with opaque review ID, version, status, reasons, size and expiry. Omit digest, raw content and private identifiers from public events. |
| `device-protocol/types.ts` and hello parser | Add feature `approvalReviewV1` on the current authenticated connection. Require independent support from device-local, device, service build and driver. No inference from a CLI version string or cached device row. |
| `device-provider/provider.ts` and `device-service.ts` | Extend `serviceRequest` options and `ServiceRequestEnvelope` with a kernel-only `reviewRead` header, exclusive with admission and route. Specify a strict read request and reply below. Extend `ServiceAdmission.action` for answer with a versioned review binding, digest, option-effect digest and deadline, mandatory on permission allows. Parse as a unit. Keep plugin answer body limited to its existing IDs. |
| Native execution | Carry validated review evidence on the kernel's execution intent and through the relevant provider operations for exact exec and conditional write. Add strict SDK option types and capability checks wherever a provider must enforce the deadline, descriptor digest or base condition. Unsupported providers cannot silently discard them. |

The manifest has two mutually exclusive forms. The SDK validator enforces the
following shape and limits in addition to static types.

```ts
type ReviewManifestV1 = {
  version: 1
  nonce: string
  sourceGeneration: string
  kind: ReviewBodyV1["kind"]
} & (
  | { complete: true, bytes: number, digest: string }
  | { complete: false, reasons: [ReviewReason, ...ReviewReason[]], knownBytes?: number }
)
```

Bound generation IDs to 128 ASCII identifier characters. Require one to eight
distinct enum reasons on incomplete input, and a positive bounded integer size
and 64 hex digits on complete input. Reject contradictory fields. A missing
manifest becomes a server-authored incomplete status with reason `legacy`.
A read challenge carries the occurrence, nonce, expected generation, digest,
owner and device binding, expiry, offset and requested byte count. A zero-byte
challenge reserved for pre-decision validation returns only current identity and
a freshly computed digest. It can never mint a full-read receipt.

Use a closed schema per method. Include all execution-affecting fields and defaults,
ordered file actions, raw destinations, option IDs and semantics. Reject unknown
action-bearing fields, duplicate JSON keys before ordinary parsing, unsafe numbers,
invalid UTF-8, lone surrogates, NULs unsupported by the executor and ambiguous shapes.
Use UTF-8 RFC 8785 canonical JSON with integers restricted to safe integers. Preserve
array order, original code points, CRLF, quoting and trailing whitespace. Never sort
argv or infer it by splitting a string. Domain-separate SHA-256 over versioned
canonical records, encoded as lowercase hex. Publish shared vectors for body,
option effects and binding. Include a fresh random 128-bit nonce in the body.
A private commitment to the frozen vendor response mapping covers IDs/results which
must stay inside the daemon. Recompute it from the mapping on answer.

`bindingDigest` covers the body digest, offered effects, server review ID, occurrence,
authority and expiry. Core derives and checks these fields from authoritative rows.

- Common fields include org, acting account, conversation and root, tool identity and
  revision, review version, occurrence ID, mode, policy/grant revisions, issue time and
  absolute deadline. For a device include ID, current enrollment (machine, epoch and
  ceiling revision), instance and project/root. Explicitly type non-device operations.
- Native adds run, step, call, attempt, approval ID, spec/candidate hashes where
  applicable, authority revisions and execution intent. Use a fresh occurrence even
  for identical text after supersession. The run and call identify the native turn.
- Local adds service digest, placement ID and generation, work binding, tree, turn,
  public request ID, daemon boot nonce and driver/peer generation. Bind the approved
  plugin activation generation as well as its revision. The daemon issues fresh
  nonces at process and peer start. Core records the service generation from the
  authenticated read, never from the plugin event alone. A logical plugin restart
  fences that activation in shared storage before readmission, including same-version
  restarts. Another replica can serve the same generation. On activation loss
  invalidate its dispatch leases and require the device to fence the previous
  generation through the stop barrier before accepting a replacement. Never
  silently attach a previously queued answer to the new activation.

`incomplete` is sticky for an occurrence. Reasons include `source_truncated`,
`missing_command`, `cwd_unknown`, `change_missing`, `target_missing`, `unknown_scope`,
`unsupported_source`, `legacy`, `over_limit`, `redacted`, `malformed`, `hash_mismatch`,
`source_lost` and `stale_binding`. Keep a bounded set of codes and affected field
names, never exception text. Every lossy hop adds a reason. A parser unable to keep
even safe identity rejects the frame and cancels the source request. A timeout or
partial transfer reports `unavailable` with a reason for that read and issues no
receipt. Retry from the beginning for the same immutable source. Proven loss or
mismatch requires a fresh request. Folding a verified view has no effect on status.

## Storage, transport and privacy

**Budgets.** Admit at most 1,048,576 bytes of canonical body, inclusive, before
transport encoding or compression, and 2,048 bytes of manifest. Use bounded encoding
and count actual bytes. Keep stricter driver, frame, operation and native 32,768-unit
limits. Refuse the whole operation on overflow, including a final byte in the last
file. Preserve known size, affected field, limit and safe recovery instructions.
Never trim a patch to fit. Bound outstanding review bodies to 8 MiB per owner per
device and 64 MiB per org in core, and 8 MiB per live daemon. Reserve declared bytes
under org then owner quota rows in the creation transaction. Release exactly once
on terminal state. An exhausted budget produces `over_limit` with a quota reason.
Limit concurrent full reads per account to two using expiring shared leases.

**Native.** Store a single authoritative review copy in a separate encrypted PG
column/table. Use the kernel keyring with authenticated context covering org, review
ID, occurrence and version. Include key rotation and deletion. Replace duplicate raw
approval inputs/details with typed references and minimal operational metadata for
these kinds. Update all internal consumers, including resume, as one change per kind.
Keep required execution data private and the result/spill lifecycle separate.
Existing model inputs remain governed by the append-only event policy. Do not insert
the review, receipt or additional secrets into model history, repair old logs or
promise erasure of a user's original message.

**Local.** Keep one immutable buffer beside the suspended native request. The daemon
journal, open-request metadata, service event, plugin mirror, outbox and kernel
retain only bounded identity and manifest data. No plugin database of bodies. On
review, core reads the running service through the admitted owner device path with
a fresh challenge, exact binding, expected digest and sequential byte offsets. Use
up to 64 KiB raw per reply, at most 16 chunks, on separate `service.request` calls.
The reply repeats challenge, generation, nonce, offset, total and digest. Require
exact coverage and canonical decoding after concatenation. Check the final hash,
manifest, options and required fields independently in core. Abort on duplicate,
gap, wrong length, oversized encoding, generation change or timeout. Limit the
whole read to 30 seconds and the remaining request lifetime. No transaction is
held over I/O. Recheck authority after the read.

The read header must come through the authenticated device control path. Reject it
from `ctx.deviceAccess.request` bytes, stream, generic plugin RPC, or a different
service. Restrict to the exact live placement and owner. Never ensure, revive or
launch to read. Require current connection identity throughout. Record a bounded
read intent before contacting the provider. No full body in a job, durable relay
queue, trace, diagnostic, cache or access log. Use a bounded transient reply through
the existing gateway and isolation boundaries. Where the transport persists
responses, use encrypted short-lived replies or refuse that path. Validate the
encoded frame budget at each hop. Failure cannot fall back to event text.

**Sensitive data.** Public surfaces use fixed operation labels, size, counts and
state. Treat vendor titles, paths, reasons, option labels, URLs and surrounding
activity as potentially secret. Derive safe labels from reviewed effects. Strip
duplicate raw summaries before journaling or mirroring. Never expose environment
dumps, credentials, secure fields, signing material, cookies or raw vendor envelopes
to the viewer. Show opaque managed credential names and versions if the operation
uses references, bind them privately and recheck the version on use. If a literal
secret, policy restriction or redaction would conceal executable content, refuse
remote approval and recommend a credential reference or local handling. Run the
same policy before upload, persistence and disclosure. Detection is best effort,
so treat even apparently safe text as confidential. No shared caches, analytics,
link previews, automatic clipboard or persistent browser storage.

Only a current authorized interactive decider in the org may fetch content. Device
and local reviews additionally require the acting owner. No admin override, shared
conversation reader, token, model, channel, plugin UI or push preview gets this API.
Preserve existing eligibility for non-device role approvals. Audit access, refusal,
decision, delivery and consumption using IDs, actor, scope class, time, outcome and
reason codes. Never log raw targets, text, unkeyed content hashes or receipt values.

**Lifetime.** Local and private reviews expire at the earlier existing deadline or
ten minutes from issue, including time spent offline. Other native reviews use the
earlier configured expiry or 24 hours. Check database time on every read and write.
After decision close human access immediately. Drop the daemon buffer on reply,
cancellation, expiry or process exit. Delete native ciphertext after consumption,
denial, supersession, invalidation or expiry. A decided but unconsumed operation gets
at most the original deadline. Invalidate receipts in the same transaction. Run an
idempotent worker sweep every minute for abandoned data. Keep opaque tombstones
with the existing parent for deduplication, purge private digests, read intents and
receipt hashes within 24 hours of closure. Normal audit and encrypted backup retention
still apply. No perpetual review link.

## Database and concurrency

Use the next unused SQL migration under `packages/kernel/src/migrations`. Expand
without editing applied files. Add Kysely types and indexes in the same PR.

| Store | Columns and constraints |
| --- | --- |
| `approval_reviews` | UUID, org, decider/owner scope, conversation, exactly one of native approval ID or host decision ID, version, kind, status/reasons, immutable binding and digests, source generation, bytes reserved, created/expires/closed/claimed/consumed times, execution intent ID. Unique per org and parent using partial indexes, org-scoped parent references and checks for status and byte bounds. Index open expiry and generation invalidation. |
| `approval_review_bodies` | One org/review foreign key, wrapped ciphertext and master key ID. Native only. No list joins. Delete with review. |
| `approval_review_reads` | Org/review, attempt UUID, account and session binding, intent state, challenge hash, receipt hash, version, expiry and used time. Unique nonce, expiry index and bounded live attempts. |
| `approval_review_quotas` and `approval_source_generations` | Org-scoped quota counters with nonnegative checks and unique scope keys. Persist active generation per logical service/activation with monotonically increasing fence. Reuse live placement and authority revisions where available. |
| Parent records | Add nullable review reference/evidence to `approvals` and `device_host_decisions`, keeping scope options intact. Save selected effect, binding and consumed attempt with the decision. Preserve `host_request_once` and the existing unique resolution event. Missing review is never proof. |

Use parent-compatible ID types and org-qualified foreign keys backed by unique keys.
Enable and force `org_scope` RLS using `rls_admits(org_id)` in each creating migration.
Use org entry scopes and bounded worker scans. All state changes run in
`@Transactional()`. Preserve existing outer authority locks, then conversation,
live binding and message rows for local work, parent request, review, receipt, quota
and finally native run/resume. Lock multiple rows in stable key order. Check all
stop, closure, claim and cleanup paths against the same order. In particular avoid
locking a request and then waiting on an earlier tree row in `currentTurn`. A sweep
selects candidate IDs first and reacquires in order. No distributed lock inside a
transaction. Queue durable consequences via the same transaction's outbox, with
deterministic BullMQ IDs, and run scheduled cleanup only under WorkerModule.

1. **Issue.** Create native evidence in the request transaction. For local work mirror
   manifest, decision, public event and inbox item together. Same occurrence and
   identical data are idempotent. A conflicting repeat invalidates the original,
   even if event deduplication would skip it. Never replace data under a live ID.
   A lost native callback must emit closure even if no replacement arrives. A new
   unrelated pending question has its own identity and does not close its siblings.
2. **Read.** Validate owner, pending state, source and deadline. Reserve read intent.
   After successful verification, lock and compare again. Issue a random, one-use,
   server-stored receipt bound to the exact account, session, review, occurrence,
   version, digest, offered effects and expiry for at most two minutes. Multiple
   viewers may read. A receipt proves the server prepared a complete response.
   It cannot prove that a person read it.
3. **Decide.** For local approval first challenge the live source for the still-pending
   digest and generation outside the transaction. Verify under lock the same evidence,
   current enrollment, authority, turn, deadline and selected option/scope/target.
   Compare against full stored evidence, never client-supplied text. Atomically
   consume one receipt and transition pending to decided with a guarded update.
   Invalidate the other receipts for this review, append the resolution event,
   audit, resolve the inbox and owe the answer or resume. A losing replica
   returns the existing outcome without
   sending again. Denial still checks ownership, identity and the negative mapping.
   An automatic grant of an ask needs equivalent source verification and existing
   independent policy authority, never a forged human receipt. Block incomplete
   asks in `decidePrivateAskCore` and implicit/bulk settlement too.
4. **Dispatch.** Recheck at outbox claim, admission validation and final use. Native
   resumes rebuild the descriptor from the actual invocation and compare before
   granting reach or starting work. Guard existing `latestForCall` and settled
   approval shortcuts. Atomically claim one execution intent, retaining the same
   command tag/idempotency key on recovery. Grant-only effects are applied under
   the decision lock and valid only for the stated scope. For an execution ask
   that also proposes reusable scope, stage the grant until the execution matches.
   A stale invocation must leave no standing permission. Check any subsequent
   operation under its own policy. Never transfer an old approval to a changed call.
5. **Answer locally.** Carry the approved binding in the trusted admission with the
   selected effect, absolute expiry and existing dispatch generation. Require the
   current enrolled connection and stop barrier. In `answerSession` under the live
   session's exclusive section compare the actual pending descriptor, peer, mapping,
   generation, active turn and deadline immediately before the driver consumes the
   request exactly once. No asynchronous gap after the final check. Fail closed on
   uncertain clock validity. A changed input or result map sends no allow, closes
   as stale and requires a fresh question. Record delivery separately from execution.
6. **Race or restart.** Stop, changed question, expiry, enrollment replacement,
   revoked mode, activation change and daemon/peer exit fence outstanding work.
   Invalidate old receipts and undelivered allows. Bind a new prompt even if the
   vendor reuses its native ID. Publish terminal status to both surfaces. A timeout
   after dispatch means outcome unknown. Only proven non-delivery (including the
   original socket's `answer_not_sent`) permits reclaim while still current. Never
   retry an uncertain side effect. The final atomic handoff is the cutoff for
   revocation. Already started work uses existing stop semantics.

## HTTP and the two review surfaces

Use the existing org prefix. Add `POST /approvals/:id/review` and
`POST /conversations/:id/external-requests/:requestId/review` for authenticated
interactive reads with side effects (read intent and receipt). Accept the expected
review ID/version and occurrence, never arbitrary device addresses or file paths.
Use `@SessionOnly`, current org/action guards, CSRF checks and strict DTOs. Exclude
these routes from Platform operations as private human review. Existing GET, inbox,
SSE and Platform projections carry bounded metadata only. Extend native
`POST /approvals/:id/decision` and external
`POST /conversations/:id/external-requests/:requestId` with
`review: { id, version, bindingDigest, receipt }` on positive decisions. The
selected option or scope and exact host subset remain explicit body fields. Check
the selection against the bound set and record its exact effect. Never accept
review fields from a different kind of request as a downgrade.

Return `Cache-Control: private, no-store` and a strict envelope with identity, status,
expiry, canonical body bytes (base64), digest and receipt last. Limit encoded response
to 1.5 MiB. Validate the entire response, canonical byte count and digest before
rendering an actionable view. No range approval. A failed or cancelled read discards
all parts. Incomplete reviews return reasons and allowed recovery actions only.
Use non-enumerating 404 for ineligible readers, 409 for changed, expired, incomplete
or already answered requests with typed state, 422 for a missing required proof,
429 for busy reads and 503 for temporary source loss. Never echo sensitive inputs.
A client acquiring a receipt can bypass local UI gestures. Server checks independently
prevent approval of incomplete, changed or stale content.

- Start chat and inbox from the same typed status. External inbox items need an
  exact conversation/request/review link instead of a conversation-only jump.
  Show the shared detail in place or open that specific card where policy already
  requires chat. Never silently select the next pending item. Clearing the list,
  deep-linking or restoring a page cannot retain an old proof.
- Read only on opening the relevant card. Retain P02's inline path for a complete
  short operation once the full view has loaded. For more than 300 code points use
  a folded head/tail with an explicit omitted count and “View full request”.
  Require full display of all files, authority and targets before enabling approval.
  No scroll-to-end test. A verified 1,999/2,000-unit private command needs no guess.
- Render inert, selectable, directionally isolated text. Preserve line endings,
  tabs, indentation and trailing spaces. Provide an unambiguous escaped view that
  escapes the escape marker too. Explicitly name code points for zero-width and
  bidi controls, terminal escapes and ambiguous whitespace in every field including
  paths, argv and hosts. Force the escaped view and a warning before approval when
  present. Never run Markdown, HTML, links or terminal controls. Keep optional
  exact copy explicit and warn before copying hidden controls. Announce state
  changes accessibly in English and Chinese.
- Bind P03 gestures and M04 resume checks to occurrence and digest. Cancel stale
  fetches and discard receipts on switch, loss of authority, expiry or background
  restoration. Revalidate before allowing. Preserve focus, compact context, negative
  actions, retry, delivery status and a reason-specific next step on failure.
  “Approved”, “Delivered”, “Execution confirmed” and “Outcome unknown” require
  different evidence. Do not invent a success receipt from a button click.

## Rollout and mixed versions

Deploy additive storage and parsing first. Before any v1 traffic, drain old decision
writers, workers and gateways or block in-scope positive decisions and delivery at
ingress and worker admission throughout the mixed interval. Quiesce previous queues
and fence existing pending grants. A new API cannot protect a request routed to an
old writer. Enable issuance only after all enforcing replicas are ready. Rollback
disables positive decisions first, fences outstanding reviews and drains dispatch.
Leave expanded tables intact. Never downgrade an existing review to summary approval.

| Combination | Required outcome |
| --- | --- |
| New core, old local-agents or old service still running | Missing v1 proof is `legacy`, including very short text. Suppress unsafe labels and raw detail. Permit a verified deny/cancel or stop. Ask for update and a fresh request. |
| New core, old device-local or old device | Missing current feature, provider support, trusted read or final check blocks approval. Existing unrelated operations keep their normal compatibility rules. Reconnect after updating and request again. |
| Old core with new clients, service or device | New UI never offers approval without v1 review. New driver rejects unbound positive answers and never exports full inputs to old summaries. Version-gate installation and avoid emitting actionable new asks to a peer lacking support. An all-old deployment has no P10 guarantee. |
| Old Web, IM, stale job, pending legacy row or partial rollout on new core | No proof means no positive decision, no signed allow, no resume. Direct the person to updated Web. Preserve IM's verified denial only. No repair from historical text. |
| All participants current | Only a verified live occurrence qualifies. Unknown versions, stripped fields or mismatched capability claims fail closed even if a digest is present. |

## Product decisions and recommended answers

1. **What may one click authorize?** Default local tools to a verified one-time
   answer. Hide session, turn-wide and persistent vendor grants until they have
   their own complete scope review. Keep native explicit grant scopes only when
   their entire effect is visible and current. Never label a run grant as one call.
2. **What if evidence is missing?** Block remote approval, explain the missing
   data, keep safe refusal or stop, and offer a smaller request or local handling.
   Do not offer a bypass or automatically switch mode. Gate each vendor shape
   separately after fixture and real-version verification.
3. **May raw secrets be revealed?** No reveal override. Show managed references
   and refuse concealed literal inputs. Accept the cost of retrying with references.
4. **How much content and history?** Start at 1 MiB with the deadlines above.
   Keep local payloads on the computer and allow no offline approval. Keep only
   outcome metadata after settlement. Revisit the cap using reason counts.
5. **How should upgrades affect pending work?** Prefer temporary deny-only behavior
   and fresh prompts over accepting unverifiable existing requests. Explain precisely
   which component needs updating.

## Alternatives declined

- Raising event limits still loses upstream fields and amplifies every list and replay.
- Inferring loss from length or ellipses rejects exact originals and misses silent truncation.
- Signing a summary or relying on a browser checkbox leaves the actual call interchangeable.
- Uploading every local diff into the file library gives review data an unrelated access and retention lifecycle.
- Reconstructing files from later activity or disk state can show a different operation and widen read authority.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- The SDK remains independent. Regenerate the public report and ship the matching
  changeset. Plugins depend on the SDK. Web consumes HTTP and design only.
- Preserve device ownership, reply binding, local ceiling, service isolation, stop
  and revocation rules. Keep secrets out of logs and push. No new model-visible
  review input or mutation of replay history.
- Use org-scoped forced RLS, immutable migrations, transactional outbox, worker-only
  scheduled cleanup and multi-replica tests. Keep Nest guards, DTOs and Platform
  exclusions explicit.
- English docs and code, localized UI, design-owned styles, no fixed test sleeps,
  and checked-in unit/container membership apply throughout implementation.
