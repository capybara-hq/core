# Template connector recovery

Issue #815 follows the org plugin pages redesign. The connector that survives an endpoint edit
while disabled must get a tool list after it is enabled. A template switch should persist when
the template's provider is temporarily unavailable.

## Tool list after re-enable

Record when a template connector's endpoint last changed, including edits by the org and
endpoint changes applied by an upgrade. Keep the timestamp of the last successful tool list
for drift review and reporting. For connectors created before the new endpoint timestamp was
recorded, use the row's last update before re-enable as a conservative upper bound.

On a disabled-to-active transition, enqueue a tool list when the endpoint is newer than the
last list, and the connector is ready and uses no member credential. Cover the org PATCH,
platform status update, and reuse when a plugin is switched back on. If an org request both
edits the endpoint and re-enables the connector, the endpoint edit owes the listing once.
The outbox commit matches the status change. The existing worker keeps its endpoint compare
and drift review checks.

## Unavailable connector kind during a switch

An org admin's template switch commits and owes the existing template connector ensure job
when the provider is absent or disabled. Validate the template and surface other failures
through the existing errors. The queued ensure and the cursor-based sweep check availability and the switch under the org
lock. The sweep retries eligible templates when a connector kind becomes available after the
queued ensure ends. Both only create missing connectors the org has never had.
The explicit Create connector action remains available for a previously deleted connector.
This retains the deliberate deletion rule for reinstall and ensure.

## AGENTS.md rules touched

- Connector lifecycle writes and the owed outbox work share a transaction under the org lock.
- The additive migration keeps existing tool-list timestamps and rows readable.
- Connector endpoint and tool drift checks remain on their existing paths.
- Kernel tests cover the status transitions and the org-scope switch.
