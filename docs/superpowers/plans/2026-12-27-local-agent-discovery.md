# Automatic personal targets and preferences

Refs #2410. Follow the [discovery design](../specs/2026-12-27-local-agent-discovery.md).
Paths are under plugins/local-agents in capybara-hq/plugins. One integration branch and release.

1. Wave 1, plugin authority owner, high risk. In src/target.ts, src/refresh.ts and a focused
   shared selector, combine PersonalDeviceView, DeviceState and stored preferences into eligible
   devices and effective options. Replace the added-row gate on list and start. Keep the bound
   device, launch policy and recorded retry identity. Use inventory from the existing startup event. Never scan tools or
   initiate service consent from a picker read. Test in test/target.test.ts and test/page.test.ts with no rows, two
   devices, hidden preferences, stale discovery, owner loss, offline, waiting, denied, rotation,
   unknown and negative login, invalid model/effort, duplicate start and a concurrent refresh.
   Assert no cross-device calls or writes on discovery and no extra launch after retry.
2. Wave 2 after selector review, plugin management owner, high risk. In src/page.ts,
   src/page-types.ts, src/store.ts and src/index.ts, project detected agents without requiring
   an added row. Reuse the selector for settings. Persist explicit defaults and visibility under
   owner keys, preserving independent edits. Test in test/page.test.ts and test/kernel.test.ts that a first settings
   change succeeds, a hide survives detection and defaults reset, unauthorized changes fail,
   existing sessions remain available and quota reads stay scoped. Preserve approval retries.
   Exercise setupStatus and setup with two devices. Reject malformed inputs, assert that
   the status query cannot start a service and check that only an explicit setup action
   can request startup on the selected device. Use running-only calls for passive reads.
   Before the client wave, a high-risk launch task owns src/target.ts, src/selection.ts,
   src/refresh.ts, src/page.ts and any required daemon launch checks. In target, page and
   daemon tests, advance past the old freshness interval. Repeated listing, a usage read
   and an existing conversation must issue zero inventory probes. Keep first startup and
   manual scan, verify only the chosen tool on launch, and preserve the same message id
   on retry. Cover removed tools, changed options, owner loss, startup refusal and safe
   recovery. Review independently before consumption.
3. Wave 3 after page shapes and visual confirmation, plugin UI owner, normal risk. In src/client/
   and test/client.test.ts remove the mandatory add path. Keep settings, device setup, visibility,
   refresh, usage age and a direct chat action. Check both locales and narrow and wide layouts.
   Verify a newly detected agent opens the correct device and hidden tools can be restored.
   Replay a delayed quota result and confirm stable order and uninterrupted chat actions
   for ready tools. Check first useful render separately from time to a fresh quota.
   Verify the plugin-only setup view never mounts queries for all devices.
   Include a local-agents patch changeset and check package descriptions and permissions.

For each wave reproduce failures first, run focused tests, lint and typecheck, obtain independent
review and verify the integrated wave. Recheck the final branch, version PR and published integrity.
Verify owner-approved installation and launch on the real service. Keep the evidence distinct
from tests using fake detection. Never clear production preferences to obtain a clean state.
