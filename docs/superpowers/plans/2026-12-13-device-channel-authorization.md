# Device channel authorization fixes for #1556

Track the [audit](../specs/2026-12-13-device-channel-authorization-audit.md) by gap ID.
Use the interactive session and explicit intent rules of [#1947](https://github.com/capybara-hq/core/pull/1947).
Its executor lands overlapping service and answer changes first. Preserve ownership and
membership checks in addition to session authentication. Review each diff before marking ready.

1. G2. Compare persisted and proposed acceptance and connector policies under serialization.
   Allow tokens to narrow, remove grants and decline offers. Require a session to widen,
   accept or grant tools. Keep Platform personal confirmations and web handoffs.
2. G1. Require sessions for tool decisions at every scope, questions and external answers.
   Replace IM decisions with review links and reject stale callbacks. Test pending state and
   absence of grants after refused decisions, then complete the same request as its owner.
3. G3. Withhold device authority from token UI queries, actions and inbox calls. Exercise both
   principals with the same plugin and verify the device and account binding survives.
4. G4. Add session-only owner and org-admin machine revocation with audit and disconnect.
   Revoke across the account on password change and global sign-out. Test isolation, replacement,
   repeat revocation and live sockets. Bind code denial to the initiating account (G12).
5. Extend check:platform-ops with a failing fixture first. Require SessionOnly on human-only
   exclusions. Classify public sign-in and mixed narrowing routes explicitly. Document coverage
   and test both directions of parity.
6. G9–G11 and G14. Limit connects before lookup and takeover, bound machine reports and
   queued service and external events across replicas, preserve acknowledgements on retries,
   and require the issuing session at viewer upgrade. Test limits and recovery, wrong sessions
   and ticket replay. Keep these changes separate where transport dependencies require it.

Run the affected tests and pnpm verify --fast for each change. Include package changesets.

## Follow-up boundaries

- G5 needs a credential migration and reconnect protocol with crash recovery.
- G6 needs a pairing UX decision and reliable proxy information.
- G7 and G13 belong with signing removal so the replacement gates and obsolete fields land together.
- G8 needs OS-specific consent and credential storage decisions.
- G15 changes model-visible history and needs a replay design and a product decision on provenance.
- The audit's proposed extra step-up ceremonies need separate UX review. Preserve existing
  step-up requirements throughout.
- G11 follow-up. The daily event budget applies to one conversation. Add a separate daily
  limit on new external conversations per device across replicas. Count successful starts
  once across retries and size the limit against deployments with shared devices. The
  general API rate limit does not bound a device's total daily conversation count.
