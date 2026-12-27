# Local agent quota freshness

Refs #2410. Apply the [design](../specs/2026-12-27-local-agent-live-recovery.md) independently
of the Web release.

1. Wave 1, official plugins owner, normal risk, no dependencies. Under plugins/local-agents
   consume the existing UsageView and query status in src/client/state.ts and page.tsx.
   Produce shared current, historical and unavailable states for cards.tsx and detail.tsx.
   Localize via copy.ts and include a plugin changeset. Keep the server and probe unchanged.
2. Start red in the client tests under test/ with a controlled clock. Assert exact ten and
   thirty minute boundaries and one millisecond later, reset equality, mixed windows, zero,
   invalid data, unsupported reports, offline and failed queries with retained data, device
   changes, idle expiry and recovery to fresh. Check both languages and list/detail agreement.
3. Independent review, final branch review, fast verification and CI on the plugins PR.
   Validate the refreshed version PR package list and release integrity. After owner update
   and any required approval, compare the Mac Codex display to the actual reading time and
   verify an unsupported provider has no invented meter. Record unobserved cases explicitly.
