---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/testing": minor
---

Signed approvals (device model simplification, phase 2), the SDK foundation.

- Signed statements (`SignedStatement`, `ApprovalKind`, `Lifetime`), their canonical form and
  digest (`canonicalStatement`, `statementDigest`, `statementDigestId`), the subjects
  (`outsideSandboxSubject`, `hostCallSubject`, `machineConsentSubject`, `signingKeySubject`,
  `delegationSubject` and their parsers), `scopeIssue`, `keyFingerprint`, delegations
  (`DelegationBody`, `delegationAdmits`) and the lifetimes (`LIFETIME_MS`,
  `RECORDED_DELIVERY_MS`, `DELEGATION_MAX_MS`, `CLOCK_SKEW_MS`).
- `verifySignedApproval`: a WebCrypto verifier of WebAuthn assertions (ES256, RS256, EdDSA) and
  mobile app key signatures against pinned keys, with injected replay, revocation and enrollment
  checks. Every call names a binding (`VerifyBinding`: `expect`, `service` or `recorded`);
  `verifyWebAuthnAssertion` checks one assertion and `signingKeyIssue` a key to pin.
- The machine's refusal head: `signedApprovalRefusalMessage` / `signedApprovalRefusalOf`.
- Device protocol 8 (breaking for machines and providers of protocol 7): the hello carries the
  pinned `keys` and a required `keysRevision`; new `keys` and `signature.refused` events; a new
  `signed` operation (`DeviceSignedOp`, `DeviceSignedResult`); `OperationRules.approvals` (at most
  `OPERATION_RULES_MAX_APPROVALS`, sized by `operationRulesApprovalsFit`).
- `DeviceProvider.deliverSigned`; `DeviceAccessErrorCode` gains `approval_signature_invalid`,
  `signature_unavailable`, `signature_required` and `approval_denied`;
  `DeviceConsentRefusalDetails.signingRequestId`.
- `@capybara-hq/testing`: `createFakePasskey` and `createFakeAppKey`, software signing keys for
  tests.
