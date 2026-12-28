# Session command observations inside local-agents

Part of #2410. Follow the [session commands design](../specs/2026-12-28-local-session-commands.md).
This phase delivers the internal evidence layer in capybara-hq/plugins. All paths
below are relative to plugins/local-agents. No UI, network dispatch, command
execution or positive availability is enabled. Record each wave in the integration
ledger. Use isolated protocol fixtures without contacting an owner's tools.

## Wave 1 · Shared parser

Driver contract owner, high risk. Own daemon/drivers/session-commands.ts and
test/daemon/drivers/session-commands.test.ts. Consume unknown ACP and Claude
metadata. Produce normalized inert snapshots scoped to an epoch and session,
with explicit reset and a defensive read. Test unknown, explicit withdrawal,
replacement, stale epoch, unmatched ID, namespace and casing, whitespace,
Unicode controls, multibyte byte limits, duplicate ambiguity, excess entries,
exact aggregate limit and immutable reads. Reject oversized inputs before copying.
A Codex fixture must distinguish reviewed syntax from observed capabilities,
including get, set and clear. It must produce no active mapping.

## Wave 2 · Independent driver owners

- ACP owner, high risk. Own daemon/drivers/acp.ts and dedicated tests under
  test/daemon/drivers/acp-commands.test.ts. Feed the wave 1 catalog from
  session/update using availableCommands, description and input.hint.
  Exercise each of the four descriptors independently with fake peers. Cover
  before-open staging, post-open idle updates, active prompts, failed resume,
  mode or option changes, wrong IDs and late updates after close. Assert no
  extra prompt, process or emitted transcript event.
- Claude owner, high risk. Own daemon/drivers/claude.ts and dedicated tests under
  test/daemon/drivers/claude-commands.test.ts. Feed the catalog from verified
  system init slash_commands. Test names without hints, malformed replacements,
  scope reset, stale process callbacks, a changed session ID and probe isolation.
  Check the existing control requests and permission decisions are unchanged.

## Wave 3 · Integration

Coordinator owns the plugin changeset and evidence matrix. Reconcile the
read-only accessor and lifecycle with daemon/sessions and driver ownership.
If a shared interface or lifecycle edit is needed, assign it separately for
high-risk review before integration. Run the focused daemon suites including
startup, resume, approval and stop with one worker, fast verification, independent
whole-branch review and the required PR checks. Coordinate the plugin release
window. Compare built files to the published artifact. Any changed host files
require owner review through the existing device path. No production acceptance
claim follows from protocol fixtures.

Keep SDK transport, server authorization, Composer design, command invocation
and six live-driver checks open under #2410. Each needs its own plan before
implementation. Do not defer those gates by enabling an unreviewed fallback.
