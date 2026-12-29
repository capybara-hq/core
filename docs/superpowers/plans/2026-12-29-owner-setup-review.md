# Device owner review during setup

Implements [owner setup review](../specs/2026-12-29-owner-setup-review.md)
for #2410.

1. Test a new setup request and reuse with the original expiry. Carry its
   committed identity through the scoped UI handle. Reject ambiguous or
   late reports, chat and non-owner contexts and plugin-supplied values.
2. Add host-only handling on explicit page actions. Test matching, stale
   decisions, multiple requests, passive navigation, cancellation, focus
   and return after a successful decision. Preserve the normal fallback.
3. Check the response across both boundaries. Review each trust boundary
   independently. Run focused tests and fast verification, then PR checks.
   Compare compact and desktop dialogs with the accepted preview.
4. Verify the released build and deployment separately. With the owner,
   use a real future setup request, cancel once, reopen and approve only
   when appropriate. Verify that no extra setup or chat request ran.
   Do not infer successful service recovery from the dialog.
