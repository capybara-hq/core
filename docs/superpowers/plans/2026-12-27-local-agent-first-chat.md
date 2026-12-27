# First chat on a personal device

Refs #2410. Follow the [discovery design](../specs/2026-12-27-local-agent-discovery.md).
Coordinate with the visual line before touching shared components. The plugin discovery release
can ship independently. Verify against its target list before Web acceptance.

1. Wave 1, visual owner. The maintainer reviewed the proposed home setup shortcut and
   declined it. Retain the existing AgentRow, Composer and location picker at every width.
   Setup and guidance belong to plugin management. File review belongs to device details.
   A new home shortcut needs a separate design decision.
2. Wave 2, Web owner, normal risk. In apps/web/src/components/conversation/NewConversation.tsx
   and useSelection.ts consume conversationTargetsQuery and devicesQuery. Bind choices to the
   selected device, preserve a valid directory, and keep a draft when a choice disappears.
   Use existing scoped discovery. A missing target alone cannot distinguish an absent
   plugin, a hidden tool, a cold service or a failed read. Do not query the plugin setup
   view, infer a startup failure or request machine consent from the home page. Re-read
   scoped targets on return with bounded follow-up for delayed results. Preserve the draft
   and selected location during refresh. Include a capybara changeset for Web changes.
3. Extend apps/web/test/new-conversation-page.test.tsx with a first chat
   without preferences, a hidden tool, no device, a pending device, identical tool names on
   two machines, reverse response order, a lost device, denied authorization and a restored
   draft. Assert the submitted model, effort, mode, directory and device ID. Verify a tool
   switch cannot silently send via a cloud agent. Re-run the conversation capabilities E2E
   with isolated fixtures, verify narrow and wide screens and collect owner confirmation.

Use focused red and green tests, independent reviews, fast verification and current-head CI.
Verify the released Web build and plugin together before recording a live first chat. Keep
manual authorization separate from tool selection and never use the production Mac for fixtures.
