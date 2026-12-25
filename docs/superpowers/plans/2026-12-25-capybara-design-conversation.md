# Stage 08 C · Conversation and local targets

Apply [section C](../specs/2026-12-25-capybara-design-upgrade-design.md) after B.
Use [shared gates](2026-12-25-capybara-design-foundations.md). Here C means
packages/design/src/conversation, W means apps/web/src/components/conversation, T means
packages/design/test and V means apps/web/test. The Web owner integrates W/ComposerBar.tsx
serially. No local-agent delivery date depends on this plan.

## Sequence and boundaries

1. **C1 · Controlled seam. Design owner, high, review alone.** In C/composer-options.tsx and
   C/composer.tsx define a controlled selection group and usage input per the spec. Keep the
   existing ComposerBox entry. Export from packages/design/src/index.ts only as needed by Web.
   Each selector has selectedId, options, optional disabledReason and onSelect(id) returning
   a promise of applied, cancelled or failed with a localized message on failure. Pass scopeKey
   through pending state. Extend T/composer.test.tsx for missing groups, opaque IDs, stale promise
   completion, cancellation and rejected requests. Verify no plugin SDK or wire dependency.
2. **C2 · Supporting tray. Design owner, normal.** Feed C1 into C/composer-place.tsx,
   C/composer-menu.tsx, C/mode-menu.tsx, C/composer-editor/ and the matching design styles.
   Implement the bounded picker and collapse order. Extend T/composer-place.test.tsx,
   T/composer-menu.test.tsx, T/composer-model-drillin.test.tsx, T/composer-editor.test.tsx and
   T/composer-phone.test.tsx. Assert keyboard traversal, focus return, localized long labels,
   available-height clamping, inline references, IME Enter suppression, stop and attachment access.
   Measure device left inset and editor-to-action gap with a soft keyboard.
3. **C3 · Usage. Design owner, normal.** Adapt C/context-meter.tsx and C/panels.tsx to C1.
   Extend T/context-meter.test.tsx with context only, quota only, both, neither, 0 remaining,
   unknown reset, over-limit usage and unavailable compaction. Assert preview never starts work,
   activation opens details and a pending compact action cannot repeat. Preserve cloud percentage
   semantics. Do not compute account quota from context.
4. **C4 · Web binding. Web owner, normal.** Use apps/web/src/lib/conversation-targets.ts,
   W/useSelection.ts, W/NewConversation.tsx and W/ComposerBar.tsx. Resolve choices per target and
   device from the existing query. Supply C1–C3 with localized labels, default validation, lock
   reasons and available usage. Extend V/composer-menus.test.tsx and V/conversation-page.test.tsx.
   Switch devices with identical mode IDs and different options during a pending request.
   Assert no cross-device defaults, no unsupported selectors, one agent picker and no account
   window for a cloud response without one. Preserve draft tokens and upload identity.
5. **C5 · Local mode transition. Web owner, high, review alone.** Consume the kernel projection
   in W/LocalMode.tsx, W/ConversationView.tsx, W/NewConversation.tsx and W/ComposerBar.tsx.
   Move the separate mode trigger into the common group. Preserve LaunchReview in W/LocalMode.tsx,
   setLocalMode and modeRevision in apps/web/src/lib/conversations.ts.
   Keep the existing session model locked absent explicit support. Extend V/local-mode.test.tsx,
   V/conversation-permissions.test.tsx and apps/web/e2e/conversation-capabilities.spec.ts using
   the matrix below. Remove duplicate triggers only after host parity passes.
6. **C6 · Scene and reading axis. Conversation owner, normal.** Bind C/greeting.tsx,
   C/file-preview.tsx and packages/design/src/templates/conversation-page.tsx to B1 and C2.
   Use project-owned pixel assets. Verify source provenance before shipping. Extend
   apps/web/e2e/new-conversation-page.spec.ts and conversation-send.spec.ts. Check scenery
   departure, token retention and identical history/editor edges with the right panel open,
   closed and resized. At 320/390 px exit session information and return to the reading anchor.
7. **C7 · Process and prose. Conversation owner, normal.** Consume existing events in
   C/tool-group.tsx, tool-row.tsx, process-rail.tsx, process-block.tsx, reply.tsx, bubble.tsx,
   prose.tsx and divider.tsx. Extend T/tool-group.test.tsx and T/tool-row.test.tsx with N/N+1
   steps, 7/8/100 complete lines, streamed partial chunks and archived bodies. Assert 94 hidden
   lines for 100 complete lines, stable group labels, retained expansion during streaming and no
   invented tail. Check real system separators, reply actions, long code and table containment.
8. **C8 · Decisions and recovery. Web owner, high, review alone.** Verify C/hitl.tsx,
   C/working-line.tsx and W/ConversationView.tsx against the current send and approval lifecycle.
   Extend V/conversation-permissions.test.tsx and apps/web/e2e/conversation-send.spec.ts.
   Disconnect after acceptance, reconcile by clientMessageId, then test a true failed send.
   Assert one accepted message, one approval decision, intact scope and no invented log entry.
   With ambiguous delivery keep a recoverable pending state. Record any missing server support
   before changing replay or retry semantics.

## Local mode acceptance matrix

| Situation | Assertion |
| --- | --- |
| New draft | Device defaults must exist in choices. Initial owner review runs before launch when required. |
| Existing session | All five tiers have localized labels. Missing policy or forbidden switch yields no mutation. |
| Device restarting or revision absent | Keep the current state visible, explain the wait and block switching until authoritative data returns. |
| Restart only | Explain restart before submission. Escape or cancel yields zero requests. |
| Review only | Require the owner flow without a restart warning. Refusal leaves state unchanged. |
| Both | Explain both consequences and collect the required review before a single authorized request. |
| Conflict or target changes | Send the expected revision. On 409 cancel stale reads and refetch session and target data. Never auto-retry or apply an old response to the new target. |

Ship with cloud and local evidence. Roll back the Web binding before the design seam. Never
remove the server policy projection, stored conversation events or review requirements.
