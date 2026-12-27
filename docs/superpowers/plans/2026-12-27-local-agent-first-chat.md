# First chat on a personal device

Refs #2410. Follow the [discovery design](../specs/2026-12-27-local-agent-discovery.md).
Coordinate with the visual line before touching shared components. The plugin discovery release
can ship independently. Verify against its target list before Web acceptance.

1. Wave 1, visual owner, normal risk. Use the existing shared Composer and device picker.
   Review the cold-device setup entry, readiness hints and return flow at each size class with
   the maintainer. Name any required packages/design files and tests in the ledger before work.
   Reuse existing components wherever possible. Do not introduce a second agent picker.
2. Wave 2, Web owner, normal risk. In apps/web/src/components/conversation/NewConversation.tsx
   and useSelection.ts consume conversationTargetsQuery and devicesQuery. Bind choices to the
   selected device, preserve a valid directory, and keep a draft when a choice disappears.
   Use existing scoped discovery and authorized setup entry points. A missing target alone
   cannot distinguish an absent plugin, a hidden tool, a cold service or a failed read.
   Do not infer an installation failure, offer unauthorized routes or start a service from a
   render. If the existing reads cannot identify the required action, record the missing data
   and review the contract separately before introducing any field. On return from setup
   re-read the scoped targets without repeating the setup action. Include both locales and
   a capybara changeset.
3. Extend apps/web/test/new-conversation-page.test.tsx with a first chat
   without preferences, a hidden tool, no device, a pending device, identical tool names on
   two machines, reverse response order, a lost device, denied authorization and a restored
   draft. Assert the submitted model, effort, mode, directory and device ID. Verify a tool
   switch cannot silently send via a cloud agent. Re-run the conversation capabilities E2E
   with isolated fixtures, verify narrow and wide screens and collect owner confirmation.

Use focused red and green tests, independent reviews, fast verification and current-head CI.
Verify the released Web build and plugin together before recording a live first chat. Keep
manual authorization separate from tool selection and never use the production Mac for fixtures.
