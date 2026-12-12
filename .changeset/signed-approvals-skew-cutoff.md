---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
---

Signed statements are bound to the machine's enrollment, exactly.

- `SignedStatement.keysEpoch` (required): the machine's keys epoch (`DeviceKeysRevision.epoch`)
  the statement is for; `verifySignedApproval` takes the current `keysEpoch` and refuses another
  one as `revoked`. The enrollment time no longer carries a clock-skew margin, so a person can sign
  right after a `login` or `keys add`.
- A revocation of a subject or key still refuses what was issued up to `CLOCK_SKEW_MS` after it.
- `SignedAdmissionReason` gains `full` (`SIGNED_ADMISSION_REASONS`): the machine remembers as many
  signed approvals as it can.
- Kernel: `SigningRequests.create` fills in the machine's mirrored keys epoch, and verification
  binds it.
