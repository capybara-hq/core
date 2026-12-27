# Deliver a location sidebar

Refs #2410. Follow the [accepted layout and location rules](../specs/2026-12-27-location-sidebar.md).
Ship the location flow as one integrated change. Keep this independent of the later
[status work](2026-12-27-conversation-status.md). Reuse existing running and pending indicators
until richer evidence is available. No synthetic counts or process state.

## Wave 1 — contracts and access

1. Kernel read owner, high risk. Start in packages/kernel/src/conversations/
   conversations.service.ts and conversations.controller.ts. Replace groupKeySql, grouping,
   counts, cursor and per-group expansion together. Extract a focused query module to share
   the visible row predicate. Return a typed location, a scoped opaque key, total, creation
   eligibility, row identities and recent native agent IDs. Preserve existing platform filters
   and scope. Extend conversation-groups.http.test.ts and ops-conversations.test.ts. First
   reproduce mixed visibility in one directory. Assert counts, second pages and archive/search
   results for two orgs, two owners, hidden agents, disabled extensions, deleted devices, same
   names on different paths, same path on different devices, device-only and unbound.
   Verify query plans and bound query counts for many rows. Independently review before use.
2. Kernel launch owner after the read contract, high risk. Reuse the location resolver and
   DeviceProjectsService checks in first-message binding for native and external conversations.
   Return only a validated location to the draft. Carry the opaque reference through the initial
   send and revalidate under the acting account. Test a removed device, changed path under the
   same name, forged reference, expired review, revoked access and repeated first-message ID.
   Assert no conversation or device work on refusal. Update operation schemas and parity tests.
   Preserve direct new-chat links. Obtain independent review.

## Wave 2 — presentation

3. Design owner, normal risk. Coordinate with the visual line before edits to
   packages/design/src/shell/sidebar-conversations.tsx, styles/sidebar.css and fixtures.
   Implement the two levels approved on December 27. Put icons on rows, count and plus on
   location headers. Test keyboard, hover, drawer, touch, long press, collapse, long names,
   current row and load-more in sidebar.test.tsx and sidebar-layout.test.ts. Use the visual
   workflow for changed baselines. Keep home controls intact.
4. Web owner after both contracts. Update apps/web/src/lib/conversations.ts, query/shell.ts,
   new-conversation-agent.ts and components/shell/conversations.tsx. Preserve the recent agent
   order when multiple agents share a group. Use the scoped key consistently in More, refresh,
   search and archive. Check all consumers including the compact list and development catalog.
   Extend sidebar-conversations.test.tsx and sidebar-collapse.test.tsx. Simulate reordering,
   transfer of active selection, loss of access to later pages and org switches.
5. Draft owner after first-chat location changes and step 4. Wire the group plus through the
   home route and NewConversation.tsx. Reuse the existing picker and first-send review.
   Extend new-conversation-page.test.tsx. Assert an inherited location across agent types,
   explicit override, disappearance while composing, cancellation retaining the draft and
   exactly one send. Do not invent a directory for an unbound conversation.

## Delivery

Use separate worktrees, red and green focused tests and the shared progress ledger.
Integrate and independently review the complete branch. Run fast verification, Web API
parity, platform operation checks and browser tests with two simulated devices. Check 256 px
desktop sidebar and 320 px touch drawer in both themes. Include the capybara changeset.
After current-head CI and release, verify the same scenarios with an owner-approved location
and record results separately from fixtures. Never move historical conversations for testing.
