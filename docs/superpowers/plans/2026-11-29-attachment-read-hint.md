# Read hint for text attachment references implementation plan

Issue #1147. Design: [Read hint for text attachment references](../specs/2026-11-29-attachment-read-hint-design.md).

1. Run the replay baseline. Extend the large text attachment integration case to assert the
   marker, the Read hint in the actual request, a binary reference without the hint, and zero drift.
2. Add the optional literal to the kernel log's document and file schemas and stamp eligible new
   message file blocks in the shared writer. Render the extra sentence only for a marked text
   block when it becomes a reference.
3. Run the full replay test, the existing unmarked context rendering tests and attachment tests.
   Add the kernel changeset, run fast checks and review the branch.
