# Owner recovery for multiple enrollments

Deliver the [design](../specs/2026-12-24-enrollment-retirement-design.md) in one product
PR for #1989. Both tasks depend on that contract and can proceed together.

1. Kernel owner (high risk). In devices/retirement.ts and owner-decisions.service.ts,
   select and fence one group. Apply the same selection during sandbox journal
   settlement. Check operation-intents.ts for consistency with uncertainty. Extend
   owner HTTP integration tests to cover multiple enrollments, missing consent,
   journal-only debt, unknown cutover, unsupported input and a stale confirmation.
   Check session and owner enforcement, the audit record, preservation of other work
   and recovery without device deletion or a false stop receipt.
2. Web owner (high risk). In query/owner.ts and OwnerSections.tsx, display the selected
   group and unsupported state with localized messages. Exercise the existing dialog
   in device-approvals.test.tsx. Verify the exact POST, a separately confirmed next
   group, hidden identifiers and no action when recovery is unsupported.

Run the affected integration tests and the fast suite on the combined change. Review
the complete diff independently, including the authority boundary and changesets.
Require green PR checks and explicit maintainer approval before merging product code.
