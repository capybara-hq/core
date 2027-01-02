# Keep approval text with its request

[#2410](https://github.com/capybara-hq/core/issues/2410) · P10 · 2027-01-02 ·
[Four-PR plan](../plans/2027-01-02-exact-approval-content.md)

Prevent approval of silently shortened content and delivery to a different,
changed or stale request. Trust installed adapters. The guarantee ends when
the driver answers the vendor callback.

## Evidence and scope

Core baseline `7ad0e8c44` includes [#3067](https://github.com/capybara-hq/core/pull/3067).
Kernel paths start at `packages/kernel/src`. Driver paths start at
`plugins/local-agents/daemon` (plugins `origin/main` at `22264375d`).
Fixtures illustrate possible inputs, with no guarantee across CLI versions.

- `drivers/process/format.ts` selects the first familiar field and slices it.
  Claude calls `summarize(input, 4000)`. ACP also slices command and fallback
  content at 4,000 UTF-16 units. A file path can displace the whole edit.
- `events.ts` builds `external_request` without the driver's command or cwd.
  Its 16 KiB `trimText` adds a textual notice only for **its own** truncation.
  SDK `conversation-target/external-events.ts` and kernel `projectExternal`
  explicitly rebuild payloads. Both must preserve the review fields.
- Ordinary native command detail is saved before `request-command.ts` clips the
  display event. Outside execution uses `outsideExec.command`. Leave both alone.
  Only the private command case below needs a native change.

## One saved string

Before summarizing, freeze the options and build one readable string from
the command or quoted argv (including empty entries), supplied cwd, all paths,
replacements, flags, patches, destinations, descriptions and permission changes.
Preserve unfamiliar fields as readable JSON. Keep whitespace, Unicode and line
endings. Label launch cwd separately. Never infer a diff or execution cwd.

## SDK contract

Follow [#3073](https://github.com/capybara-hq/core/pull/3073). A new local
permission request carries its own `payload.review` of type `ExternalReview`.
Reject an inherited property. Absence indicates an unknown legacy capture.
Require all six fields. Omit duplicate `detail`. Leave questions unchanged.

- `missing` lists up to seven distinct keys matching `^[a-z][a-z0-9_]{0,31}$`. The SDK
  exports `EXTERNAL_REVIEW_KNOWN_MISSING` (`command`, `cwd`, `target`, `diff`,
  `scope`). Accept future keys and show a generic explanation naming the key.
  Limit the JSON-encoded review excluding `text` to 1 KiB. With eight maximal
  session options, seven maximal keys cost 991 bytes and eight cost 1,026.
  Report `too_large` on overflow. Never silently drop a key.
- `scopes` maps exactly the positive IDs to their actual effects. An `allow`
  can mean `once` or `turn`. An `allow-session` means `session`. Write missing
  facts and real effects into `text` before computing `externalReviewDigest(text)`,
  lowercase SHA-256 hex over only the exact UTF-8 text before UI annotations.
- `complete: true` requires visible text, `reason: null` and a matching `digest`.
  Reject whitespace, controls and default-ignorable characters alone.
- `complete: false` requires `text: null`, `digest: null`, empty `scopes` and an
  `ExternalReviewFailure` reason. Offer only actual deny/cancel options because
  older core drops `review`. Every request needs at least one option.

`externalReviewTextBytes(text)` counts JSON-escaped UTF-8 bytes excluding the
two enclosing quotes. Reject invalid Unicode. Accept up to 65,536 bytes.
The remainder of the event must separately fit 65,536 bytes. Enforce the full
131,072-byte ceiling. Batch by encoded size and count, splitting only between
events. On overflow report `too_large` without a partial body.

## Maintainer decision of 2027-01-02

Implement `permittedApprovalOptions(review, options)` once in core. Use its result
for the actionable Web view and again under the decision lock. The stored options
remain the source of truth. Apply it to every local allow or allow-session even
when `purpose` is absent. Preserve genuine question choices and existing IM rules.

| Input | Server result and Web explanation |
| --- | --- |
| Any supplied data lost, malformed, clipped, unsupported or over budget | No approval. Show `capture_failed`, `truncated` or `too_large` and suggest rejecting and splitting the request. |
| Missing review, required field absent, `complete !== true`, invalid or mismatching digest | No approval. Explain an old component or changed request. Never infer completeness from length or punctuation. |
| All supplied bytes preserved, but the tool omitted relevant facts | Name every omission. Offer only a genuine “Allow once” without another confirmation. A description alone follows this rule, including a command request without command text. |
| All supplied bytes preserved, no relevant omissions | Keep every currently offered scope and show its actual effect. |

Use `missing` only for relevant source omissions. A read may need no diff.
With omissions, never offer a turn, session or persistent grant. If no real
one-shot option exists, offer only denial or cancellation. Web renders only the
server's allowed IDs. Keep negative actions available even when loading fails.

If no usable option remains, the plugin sends no `external_request`. Cancel
through the protocol if supported. Otherwise wait for the user to stop the
conversation. In both cases emit `external_notice` immediately with only
`noticeId` and `code: "approval_unavailable"`. Include no tool name, arguments
or other parameters. Show a localized explanation in the conversation.
A closed request stays closed.

## Six callback paths

| Tool | Preserve when supplied | Missing data and actual options |
| --- | --- | --- |
| Claude Code | `drivers/claude.ts`, `can_use_tool` input, Bash, Write content, Edit replacements, URL, suggestions. The reply uses `updatedInput`. | Launch cwd alone leaves execution cwd unknown. Allow once, deny, or apply the supplied suggestions to this session when eligible. |
| Codex | `drivers/codex-protocol.ts`, command/cwd, legacy argv before joining, every `fileChanges` value before taking keys, requested permissions and network context. | Modern file asks can give only `grantRoot` and reason. Label missing changes. Keep accept/session, decline/abort as offered. `grant-turn` grants the turn despite its `allow` tag. It is never a one-shot fallback. |
| Antigravity | `agents/agy.ts` and `test/fixtures/bin/agy.mjs` show ACP command, call ID and once/cancel. | Show missing cwd or change data. No verified always scope. |
| GitHub Copilot CLI | `agents/copilot.ts` and driver tests cover ACP permissions even in allow-all mode. Keep raw input and content. | Title-only prompts are possible in shared fixtures. Label description-only and keep offered once/reject. |
| Qwen Code | `agents/qwen.ts` and tests show `kind` and `rawInput.file_path`. Preserve full edits when present. | A path can describe a whole-file read. For an edit flag missing changes. Keep existing filtering of mode switches and persistent options. |
| Kimi Code CLI | `agents/kimi.ts` validates the entire question option set. Capture ACP input, locations and content for permissions. | Keep verified questions separate. Preserve filtering of plan switches and persistent choices. Explain a missing command or diff. |

All four ACP tools pass through `drivers/acp/permissions.ts`. Keep their exact
native option mappings. None of the six drivers exposes a desktop handoff for
the same pending callback. Claude uses permission prompts over stdio, Codex uses
app-server stdio and the other four use daemon-owned ACP peers. Local service
startup consent is separate. For oversized requests offer rejection/cancellation,
then a smaller request or a new manual task on the computer. Never promise that
the outstanding prompt can be approved there.

## Visibility, size and Web behavior

`conversations/service/read.ts` checks external ownership and a serving target.
`conversations/access.ts` and `runtime/stream.ts` check the owner, active account,
membership and target for SSE. `evals/trajectory.service.ts` excludes external
conversations even for admins. No other member gets ordinary local history.
However `requireUser` also admits the owner's PAT and `platform/ops/conversations.ops.ts`
reads events as the actor. These paths would expose a newly added body.

Keep text in the existing event. Default to a summary projection on both history
directions, Platform reads, SSE and reconnects. On opening a specific request,
reuse `GET …/events?after=<seq-1>&limit=1` in the signed-in owner's session.
Return text only for that exact pending request after checking owner/device and
decision eligibility. Verify seq, conversation, request ID and digest in Web.
Keep this exception at the HTTP boundary, outside shared Platform reads. Use
`no-store`. Pass seq and request identity through the external inbox link.
Replace `mirror.ts`'s copy of `detail` into the inbox with a safe summary and
status. Keep bodies out of lists, push, telemetry, error logs and audit.
Show authorized content verbatim without secret detection or redaction.
Secure input stays separate. The device transcript, pending outbox and PG event
retain the body under their existing retention rules. This increases exposure
to anyone with storage access. Do not duplicate it in decision rows.

Ten full reviews add 640 KiB and 500 add 31.25 MiB before compression.
About 64 stalled writes could exhaust the 4 MiB SSE backlog. Strip text
before framing and paging, preferably in SQL. Opening one request costs one
HTTP read. The bus sends sequence hints. Storage still pays for larger events.

Main's `packages/design/src/conversation/hitl/approval-text.tsx` gates approval
above 300 code points or 10 lines. `previewOf` counts CRLF as one break and
`reviewActions` replaces positive buttons until expansion. Reuse these controls,
`visibleCommand` markers for bidi and zero-width controls, P03 gesture binding
and M04 foreground checks. Reset expansion on ID or digest change.

## Decision and delivery

- Allocate a fresh public request ID per callback. `safeId` maps Claude IDs
  `x:y` and `x/y` to the same key. `trackRequest` overwrites the first while
  `external-request:<id>` deduplicates the second event. Identical text also
  gives identical digests. Keep native IDs private and never replace a live key.
  A withdrawn or changed request closes the old occurrence before reissue.
- Web sends `optionId` and digest to the existing answer route. In `answerInTx`
  under the conversation lock, read the saved request, recompute its digest,
  compare the submitted digest and derive the effect from saved options only.
  Reject client-supplied content, omissions, scope claims and labels.
  `decideAnswer` locks the open owner decision, checks the current placement,
  machine/epoch, service authority, tree, active dispatched turn and ten-minute
  expiry. Save digest in existing decision JSON. Keep one resolution key, inbox
  update and transactional outbox. A second replica loses with the existing 409.
- `delivery-local.ts` and `local-admission-actions.ts` recheck eligibility and
  claim once. Send `digest` and `expiresAt` (Unix ms) via `ConversationTarget.answer`
  and the plugin answer body. Verify both against the decision at admission.
  Leave `ServiceAdmission` and device wire unchanged. Keep the device stop barrier,
  dispatch generation and `answer_not_sent` semantics. No retry on uncertain delivery.
- Under `sessions/dispatch.ts`'s exclusive section check active turn and pending
  option as today. Immediately before replying require the original live callback,
  request ID, unchanged frozen input and option mapping, matching digest and
  unexpired deadline. Close on replacement, withdrawal or mismatch. Restart loses
  live callbacks. Persisted `openRequests` cannot recreate them. A recorded
  decision alone never proves delivery.

## Private network command only

`tools/pipeline/network-blocked.ts` clips at 2,000 UTF-16 units before storage.
The result may be 1,999 near a surrogate pair. `requests.ts` saves empty input.
Remove that clip. Store the full original command in `approvals.detail`
with the same completeness, reason and digest over the command. Apply the same
Web size ceiling. Missing command here is internal loss. Keep host,
port, device and scope checks. The command already ran. `once` grants access for
this run and `always` remembers the host on the device. Neither reruns it.
Use the existing single-approval GET for the owner session. Strip command and
description from list, inbox, channel and non-owner projections. Compare the
submitted digest to the stored and recomputed value before any grant write
in the existing decision transaction. Incomplete rows cannot auto-approve either.
Remove the Web length guess. Legacy rows remain deniable. No schema migration.

**Follow-up only.** Submit two `Write` calls with different contents to the same
outside path under an ask policy. `review-permission.ts` builds a path/scope
detail and P02's `approvalSubject` shows the path for both. The card cannot
distinguish their bytes. Review file consent separately. Leave Git and sandbox
execution binding unchanged.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Preserve owner and reply checks, org scope, transactional outbox and append-only
  history. No new model input. SDK report and changeset accompany public changes.
  Use design components, English and Chinese UI resources and dual-replica tests.
