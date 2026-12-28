# Local title fallback delivery

Part of #2410. Follow the [design](../specs/2026-12-28-local-title-fallback.md).
Keep this work independent of sidebar receipts and context telemetry.

## 1. Prove the inputs

Kernel event owner, high risk. Inspect conversations/events/external.ts,
external/external-conversations.service.ts and the plugin driver's terminal
mapping. Build pure selection tests with the real first-start and reply shapes.
Include same-batch reply and terminal, message fragments, multiple visible
replies, steering, queued inputs, duplicate delivery, failure, interruption,
resume and ambiguous attribution. Assert exact bounded strings with astral
characters and sentinel text in every excluded field. Confirm whether success
can be distinguished from cancellation for each producer. For missing evidence
design a bound completion signal and review SDK, kernel and plugin separately
before enabling that producer. Do not guess from the last event.

## 2. Establish eligibility

Storage owner, high risk. Own the next available additive migration,
kernel-schema.ts, external creation, settlement and lifecycle.ts. Use a private
origin marker, default off. Distinguish first-prompt placeholders from accepted
suggestions, tool titles and manual names. Record only identifiers for the
eligible exchange. Check the owner, device and org at creation and settlement.
Owe a deterministic job via the outbox in the qualifying transaction. Test
pre-upgrade rows, duplicate starts, rollback and concurrent manual edits,
including a rename back to the exact initial prompt. Confirm no change to
native or unrelated external conversations. Never amend applied migrations.

## 3. Generate and write conditionally

Title worker owner, high risk. Own conversations/titles.ts and the title job
registration. Reuse title policies, provider routing, budgets, usage handling
and cleanup. Support a real owner scope without a fictitious agent or run.
Check missing mapping, denied request, pre-dispatch archive, access loss,
invalid output, timeout, response-policy handling and provider errors. Confirm
the outgoing request contains only the two authorized excerpts and title
instructions. Verify unchanged replay fixtures before and after. Lock in
event-log order, account even if a rename wins and publish only after commit.

## 4. Integrate

Coordinator. Require independent review of each high-risk wave before its
consumers and a fresh final review. Exercise two workers claiming the same
job and a racing native title, manual edit, archive and deletion. Register
dual tests in the container list. Check that normal sending is independent of
the model's response. Run focused tests, fast checks, CI, migration preflight
and release verification. On an approved test account confirm that a new
conversation gets a useful title, a manual name survives delayed completion,
and history is untouched. Record provider and driver coverage without storing
message text. Require separate review of any new provider-facing disclosure.

## Completion evidence rollout for step 1

1. Prove selection as an isolated pure function over committed ConversationEvent
   records and separate completion evidence. No runtime caller in this wave.
2. Review the optional completedReply contract independently. SDK owner tests
   typed and untyped producers, bounded dense arrays, inherited properties,
   malformed elements, duplicate IDs, extra fields, old terminals and preserved
   context readings. Regenerate the public report and add an SDK changeset.
3. Kernel owner consumes the parsed field privately at appendExternalTx, before
   syncMirroredRequestsAndEvidence. Bind to an admitted message before cleanup.
   Exercise same-batch tree death, revoked authority, synthetic closures, same
   and cross-batch ID conflicts, identical replays, an exhausted budget with
   zero fresh writes, a later valid terminal and transaction rollback. Keep
   event history, streaming payloads and authority unchanged. Integrate with
   step 2 storage before letting the first producer emit.
4. After the SDK and host ship, pin the released artifacts. Pilot Codex with
   a verified thread, acknowledged provider turn and explicit successful result.
   Test out-of-order and duplicate completions, partial fragments, ambiguous
   inputs and canceled turns in a built daemon. Verify other drivers separately.
   Keep worker dispatch gated on steps 2 and 3 of the delivery plan.
