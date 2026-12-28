# Context window readers for local targets

Part of #2410. Follow the [context window design](../specs/2026-12-28-local-context-window.md).
This phase delivers the passive contract and stored event readers together.
No UI or device producer is enabled in this phase. Stay independent of the
visual confirmation and version schedule for #2656 and #2662.

## Wave 1

1. SDK contract owner, high risk. Own packages/plugin-sdk/src/conversation-target.ts,
   its API report, test/conversation-target.test.ts and the SDK changeset.
   Add the optional ended measurement. Rebuild from own numeric fields. Exercise
   a normal pair, zero, overage, unknown keys, malformed/nested values, negative
   or fractional numbers, unsafe integers, missing IDs, failure and historical
   omission. Assert bad optional metadata never breaks valid settlement.
   Preserve forbidden proof handling and envelope limits. Run gen:sdk-api.
2. Web type owner, normal risk. Own apps/web/src/lib/conversations.ts and
   focused type assertions if needed. Mirror the optional shape on the local
   event union. Run the Web parity check after kernel integration. Leave
   ConversationView, the shared Composer and all native usage behavior unchanged.

## Wave 2

Kernel events owner, high risk. Consume the reviewed SDK shape in
packages/kernel/src/conversations/events/external.ts and the explicit
projection in conversations/external/external-conversations.service.ts.
Own the kernel changeset and tests beside test/conversations/external-conversations.test.ts.
Rebuild the nested pair on append and history decode without reconstructing
other metadata. Use the existing owner, transaction and limits. Cover log
round-trip, failed and unbound input, malformed optional fields, unrelated
keys, older entries, duplicate delivery and normal permission closure.
Test cross-owner isolation with the existing integration harness. No new
state or extra query to infer authorization from the reported counts.

## Integration and next gates

Coordinator owns integration and the ledger. Verify parser, kernel and Web
parity together, the API report and changeset, focused single-worker tests,
fast checks, independent whole-branch review and required CI. Verify the
published SDK, versioned host and deployment before enabling transmission.

Follow separately with a Web plan for latest-input selection, ownership,
pagination, late or duplicate terminals, real layout previews and owner sign-off.
A producer plan must cover daemon/drivers/codex.ts, daemon/protocol.ts,
daemon/events.ts, frame limits, resume, outbox replay, the pinned released SDK
and real-device verification. The reader PR alone cannot prove a working meter.
