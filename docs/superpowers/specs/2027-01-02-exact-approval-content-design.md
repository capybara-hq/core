# Keep approval text with its request

[#2410](https://github.com/capybara-hq/core/issues/2410) · P10 · 2027-01-02 ·
[Four-PR plan](../plans/2027-01-02-exact-approval-content.md)

Prevent two mistakes. Capybara must never silently shorten what the tool supplied
and then accept approval. A reply must reach only the unchanged, still-pending
request the person reviewed. Trust installed adapters. The boundary ends when
the driver answers the vendor callback. No claim about subsequent tool behavior.

## Evidence and scope

Checked core `af051c501`, plugins `origin/main` at `22264375d` and Web
`kettu/1-p02-p03-m04` at `2672850ba`. Kernel paths start at `packages/kernel/src`.
Driver paths start at `plugins/local-agents/daemon`. Fixtures illustrate possible
inputs. They do not establish what every installed CLI version sends.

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

At each permission callback, before any summary, freeze the offered options and
build one readable text string. Keep the original command or individually quoted
argv including empty entries, actual cwd when supplied, all paths, replacement
text, flags, supplied patches, network destinations, descriptions and requested
permission changes. Keep raw structured input as readable JSON where necessary
to preserve unfamiliar fields. Label sections unambiguously. Keep original
whitespace, Unicode and line endings. Label launch cwd separately if known.
Never infer a diff from later activity or a working directory from the project.

Add optional `payload.review` to the SDK event and its kernel schema. A new
permission request carries `{text, complete, reason, digest, missing, scopes}`.
`scopes` maps each positive option ID to its actual `once`, `turn` or `session`
effect. Require exact agreement with offered IDs and driver result mappings.
`digest` is lowercase hex SHA-256 of the UTF-8 bytes of that exact saved,
displayed string. Never reserialize an object to verify it. Hash before adding
localized UI annotations. Always check authority separately.
A complete review has nonempty text, `complete: true`, `reason: null`, a valid
digest and an explicit array of missing field names (possibly empty).
A failed capture has `complete: false`, a reason and no approvable text or digest.
Reserve title for a fixed short tool/action summary. Omit duplicate `detail`.
Keep real option IDs, decisions and scope labels. Preserve any longer original
explanation inside the text. Ordinary questions keep their current format.

**Byte limit.** Let `B = byteLength(JSON.stringify(text), "utf8") - 2`, excluding
only the enclosing quotes. Accept `B <= 65,536`. Raw UTF-8 length cannot exceed
B. With an empty text field the rest of the serialized event must also fit
65,536 bytes. Even eight 64-character IDs with two 200-unit labels each use at
most 19,200 bytes for escaped label contents (8 × 2 × 200 × 6). A boundary
fixture with those labels, eight session scopes and a 200-unit title measured
22,808 bytes of overhead, or 88,344 bytes with a full body. Check against 131,072
bytes and keep the existing batch and frame checks. Split batches between events.
Never split one approval. For example, 32,768 LF characters use the full budget.
Reject invalid Unicode before encoding. On overflow send a small `too_large`
request with negative options. Never send a prefix as complete.

## One rule for positive options

Implement `permittedApprovalOptions(review, options)` once in core. Use its result
for the actionable Web view and again under the decision lock. The stored options
remain the source of truth. Apply it to every local allow or allow-session even
when `purpose` is absent. Preserve genuine question choices and existing IM rules.

| Input | Server result and Web explanation |
| --- | --- |
| Any supplied data lost, malformed, clipped, unsupported or over budget | No approval. Show `capture_failed`, `truncated` or `too_large` and suggest rejecting and splitting the request. |
| Missing review, required field absent, `complete !== true`, invalid or mismatching digest | No approval. Explain an old component or changed request. Never infer completeness from length or punctuation. |
| All supplied bytes preserved, but the tool omitted relevant facts | **Proposed product choice.** Name each omission (“This tool did not provide the command”). Permit only an actual one-shot option, without another confirmation. A description alone follows this row, including a command request without command text. |
| All supplied bytes preserved, no relevant omissions | Keep every currently offered scope and show its actual effect. |

Use `missing` only for source omissions applicable to that operation. An edit
without a diff differs from a read that needs none. Include the omission names
and the effective scope descriptions in the saved text as well. An empty request
without even a description cannot qualify. To prohibit source omissions later,
change only the third row in the core function. Web renders the server's allowed
IDs. Never reinterpret a turn or session grant as a single action. Deny and
cancel bypass all content checks. Keep actual negative options usable even on
load failure. If none exists use protocol cancellation or the existing stop
action. A closed request stays closed.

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

A full review adds at most 64 KiB of encoded text to an event. Ten such requests
add 640 KiB, 500 add 31.25 MiB before compression. Unfiltered replay could
exhaust the 4 MiB SSE backlog in about 64 stalled writes. Strip text before
framing and paged serialization, preferably in the query. Budget at most 1 KiB
of extra summary metadata per event. Opening one request costs one existing
HTTP read. The event bus already sends sequence hints. Storage and internal
reads still pay for the larger events.

Reuse the P02/P03/M04 controls in chat and inbox. Expand before allowing when
over 300 code points **or** 10 lines. Preserve visible bidi/zero-width markers,
gesture binding and foreground revalidation. Reset expansion on ID or digest
change. A digest detects substitution. It cannot prove the person read the text.
The inspected `approval-text.tsx` only checks code points. Verify the
line and marker changes on the integrated Web branch before relying on them.

## Decision and delivery

- Allocate a fresh public request ID per callback. `safeId` maps Claude IDs
  `x:y` and `x/y` to the same key. `trackRequest` overwrites the first while
  `external-request:<id>` deduplicates the second event. Identical text also
  gives identical digests. Keep native IDs private and never replace a live key.
  A withdrawn or changed request closes the old occurrence before reissue.
- Web sends `optionId` and digest to the existing answer route. In `answerInTx`
  under the conversation lock, read the saved request, recompute its digest,
  compare the submitted value and check the selected effect against the rule.
  `decideAnswer` locks the open owner decision, checks the current placement,
  machine/epoch, service authority, tree, active dispatched turn and ten-minute
  expiry. Save digest in existing decision JSON. Keep one resolution key, inbox
  update and transactional outbox. A second replica loses with the existing 409.
- `delivery-local.ts` and `local-admission-actions.ts` recheck eligibility and
  claim once. Forward stored digest and absolute expiry via `ConversationTarget.answer`
  and the plugin's answer body. Validate both against the decision at admission.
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
Web size ceiling. Missing command here is internal loss. Keep the existing host,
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
