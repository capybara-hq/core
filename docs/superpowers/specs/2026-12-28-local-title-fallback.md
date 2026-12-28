# Fallback titles for local conversations

Part of #2410. The maintainer authorized the title model to use short excerpts
of the first message and first reply on new local conversations lacking a title.
This is the only change to §10a of the local agents design. It does not enable
model access to other external targets, older conversations or later messages.

## Which title wins

Show the existing first-prompt placeholder immediately. Mark eligibility on
creation in the kernel, independently of the displayed title. Existing rows
default to ineligible, including rows with a null or generated title. Do not
backfill or compare strings to infer provenance. A manual rename, even to the
same text, always wins. A verified native title outranks a fallback. Never read
a CLI transcript, derive a name from a permission request or treat arbitrary
tool text as a native title. A native title arriving during generation must
prevent a stale write. Do not introduce a new driver command for this feature.

## Exactly one exchange

Limit eligibility to the owner's new local coding conversation. Bind to its
original device, org, owner and admitted first input. Use deliverySeq 1 text
and the first nonblank completed external_message with assistant role inside
that first exchange. Require its matching successful terminal. Messages do
not carry a turn ID today. Reject ambiguous ordering, concurrent inputs before
the reply, partial or missing history, failed starts and cancellation. Never
borrow a later reply. Do not use an ended state alone as proof of success.
Keep the first exchange boundary immutable across retries and restarts.

Use at most 256 Unicode code points per side, without splitting surrogate pairs.
These are excerpts of visible text and can contain sensitive content. Apply
the deployment's normal title policy and disclosure requirements. Never add
attachments, quoted event records, activities, diagnostics, permission payloads,
private reasoning, directory metadata or model settings. Never log the excerpt
or put it in a job payload. Do not fetch content referenced by the text.

## Delivery and accounting

Use the organization's configured title purpose. Without a permitted model,
keep the placeholder. Local targets have no native agent or run. Never invent
one, inherit another user's chat model or use a local CLI credential. Enforce
request policy, provider availability, budget, cancellation and response hooks.
Keep tools disabled and use the existing title prompt, output limits and cleaner.
Do not include this material in future chat context.

Commit an idempotent job intent with eligible settlement. A separate worker
claims it once, checks current access before dispatch, and writes only if the
title is still eligible under the conversation lock. No model call runs inside
the transaction. Losing a rename race must not lose billable usage. Replayed
events and worker retries cannot double charge or publish a second suggestion.
Record normal title usage separately from local context and account quota.
Publish a title change only for an actual write. Missing inputs, a policy
refusal, timeout or invalid output leave the chat usable and its existing name
intact. Never trigger a fresh suggestion on archive restoration or later turns.

## AGENTS.md rules touched

- Kernel. Preserve org scope, outbox atomicity, deterministic jobs and the
  event-log lock order. No shared in-process state or new HTTP operation.
- Migrations. Preserve all existing rows and applied files. Keep eligibility
  private to the kernel.
- Runtime. Review the two model-visible excerpts against the replay rules.
  No synthetic local run or general chat prompt change.
- Tests. Cover deterministic races and policy boundaries on two replicas.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Completion evidence

The kernel cannot infer success from an ended turn. In particular, interrupted
Codex turns and truncated ACP prompts can end normally from the transport's
perspective. A context sample is optional display data. Neither the next idle
state nor the presence of a message proves which input completed.

For a future bound, successful `external_turn`, reserve the optional payload
`completedReply: { messageIds: string[] }`. Its presence asserts that the
admitted turn succeeded and the IDs cover every fragment of its first completed
visible assistant response, in order. Use the existing terminal's `treeId` and
`turnId`. Carry no text, provider IDs, permissions or extra metadata in the
assertion. Require 1 to 50 distinct external IDs, each within the existing
128-character limit, and keep the event and batch byte limits. A malformed
optional assertion is discarded without changing the terminal or its diagnostic.
Reject ambiguous or repeated IDs. Do not infer boundaries from an ID suffix.

The producer must verify an unambiguous successful result from the exact live
session and provider turn. Capture IDs after splitting and sanitizing the
visible message. Suppress the assertion on an ID collision, missing fragment,
ambiguous grouping, input steering, cancellation, truncation, driver restart,
or an incomplete or conflicting result. Each driver needs positive evidence
and negative controls before emitting. Previously queued or replayed events
must not manufacture the assertion.

At the mirror boundary, check the owner, organization, device, original local
placement, tree and dispatched first input under the conversation lock before
terminal cleanup. The assertion alone grants no access. Match the new terminal
to the committed event sequence including fresh events in the same transaction.
Suppress eligibility on missing or ambiguous linkage, a paused event budget,
a gap, a prior terminal or further input before completion. Replaying an event
must not reopen eligibility. Project only the existing display fields to the
timeline. Do not copy the assertion into Web events or the title job. Persist
only the private identifiers required to verify the selected range again.

Pin the original launch identity on the first dispatch attempt under the
owner's initial person mode. Require both the message decision for that launch
and its matching launch receipt to be accepted, with a confirmed running
binding for that placement and tree. A dispatch timestamp can precede delivery.
Recovery can reuse a message ID on a different tree. Suppress selection on a
rebind or if confirmation arrives after the terminal. Never use a later receipt
to requalify the candidate.

For Codex bind each candidate item and completion to the same confirmed thread
and acknowledged provider turn. Invalidate eligibility before sending a steer,
even if its response is still pending. Check for collisions after both ID
normalizations and fragment suffixing. A missing or foreign item identity
cannot be attributed by whichever turn is currently active.

Process tree ends in the existing order. If the same tree ends in this batch,
or its current authority cannot be established, abandon title selection.
Treat a failed title-specific eligibility check as a negative result. Preserve
the original transaction's authorization checks, terminal settlement and
request closure. Do not swallow database failures.

Retain an explicit in-memory association from each parsed input through tree
processing, filtering and projection to its append index. Use that index in
both the events and freshness arrays from appendInReport. Never zip incoming
events with the filtered list of new writes. Synthetic closures and budget
notices cannot supply evidence. Compare repeated message IDs to the committed
role and exact text, even within a single batch. An identical replay contributes
no new fragment. A conflict, missing association or dropped batch permanently
invalidates a pending candidate in the same transaction, including when no
event was written. Apply these checks to the entire batch before recording
eligibility. A later terminal cannot undo invalidation or authorize a new job.

Select the first reply from the contiguous committed prefix. The first listed
ID must match the first assistant message and all listed fragments must be
adjacent in order. A preceding blank message can be an omitted leading fragment.
Decline that exchange if it is outside the assertion. Never skip leading
whitespace to reach beyond either 256-code-point excerpt. Decline a blank
excerpt. Activities, requests and their answers cannot supply either excerpt.
No other message may complete a short excerpt.
