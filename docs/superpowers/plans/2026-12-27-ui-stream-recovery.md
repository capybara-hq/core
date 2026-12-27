# Recover plugin live subscriptions

Refs #2410. Apply the shared [design](../specs/2026-12-27-local-agent-live-recovery.md).

1. Wave 1, Web owner, high risk due to client revocation delivery, no dependencies.
   In apps/web/src/lib/ui.ts maintain scoped subscription ownership across transport loss.
   Wire recovery and query invalidation into components/extension-ui/ClientComponentBlock.tsx,
   ExtensionSlot.tsx and components/client-ext/ClientHost.tsx under apps/web/src. Keep the
   public plugin API stable. Include localized status copy if needed and a capybara changeset.
2. Start with failing fake-source and fake-clock cases in apps/web/test/ui-stream.test.tsx,
   plugin-page-frame.test.tsx, chat-panel.test.tsx and client-host.test.tsx as applicable.
   Prove bounded retries, hidden and offline waits, return after exhaustion, one shared source,
   no stale events after teardown, native retry and supersession behavior, explicit terminal
   errors, scoped refetch, cleared warning and recheck plus kill delivery after reconnection.
3. Independent risk review, final branch review, fast verification and current-head CI before
   merge. Release via the core version PR. Verify a browser offline/online cycle on an isolated
   target, then verify live list recovery without reload or repeated writes on the owner's Mac.
   Record outcomes separately from plugin quota acceptance.
