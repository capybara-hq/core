# Command stop evidence implementation

See the [decision](../specs/2026-12-31-command-stop-evidence.md).

1. Kernel coordinator, high risk. Extend devices/debt-settlement and a focused
   command evidence helper under the existing transaction. Pin and lock the
   original source, carry exact verified coverage into the stop ledger and
   suppress premature completion. Test grant-debt.container for full, partial,
   missing, mismatched, changed, rolled back and replayed cases. Retain the
   existing current identity path and run provider-local-stop controls.
2. Kernel and Web coordinator, high risk for owner visibility. Extend
   device-access/restart/status and the private local-restart query and
   OwnerRestart section with a read-only blocked state. Verify the two-replica
   HTTP owner route, unrelated users and ordinary eligible controls. Exercise
   the section and its recheck without receipt writes or device contact.
3. Independent review of each authority boundary and the combined diff.
   Run targeted files, fast and PR CI. No deployment, real-device action
   or historical settlement as part of this change.
