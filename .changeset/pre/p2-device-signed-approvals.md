---
"@capybara-hq/device": minor
---

Signed approvals on the machine (device model simplification, phase 2), device protocol 8.

- `login` pins the signing keys chosen on the link page (`keys.json`) and prints their client
  names and fingerprints; a new login or `keys add` replaces them; `logout` clears the keys, the
  signed consents and the replay, revocation and recorded-project lists.
- Every widening part of an operation (a directory beyond the workspace, a private host, running
  outside the sandbox, a host service start) is admitted only by a verified signature, a recorded
  project directory or a delegation, checked in the program before any dialog or worker; a
  refusal is a scope denial with the `approval_signature_invalid[...]` head, a
  `signature.refused` event and a `commands.log` line.
- The `signed` operation: revocations and recorded statements (machine consent, its removal, key
  add and remove, project directories), with replay and revocation-time checks.
- `keys list | add | remove`; `status` shows the pinned keys and signed consents; the consent text
  says every widening approval needs the person's signature (its digest changes).
- Protocol 8: the hello reports the pinned keys and their revision, and a change sends a `keys`
  event. Credentials of protocol 7 ask to log in again.
