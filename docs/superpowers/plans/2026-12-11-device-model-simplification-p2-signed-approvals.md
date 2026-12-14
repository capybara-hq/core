# Device model simplification, phase 2: signed approvals

> **Superseded.** This document records an earlier design. Follow
> [Owner decisions and device grants](../specs/2026-12-13-remove-signing-design.md)
> for implementation and review.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development with
> `ai-native-delivery` (waves below). Steps use checkbox (`- [ ]`) syntax.

**Goal:** A compromised deployment cannot widen what a person's computer does. Every widening
approval on a device with an owner is signed by the person's own key, and the machine checks the
signature. Automatic approvals act only inside a delegation the person signed. The machine's own
consent questions can be answered from another client by a signed statement. Running host services
can have signed statements verified too, with plugin-defined scopes (spec §6.10).

**Architecture:**
- **One verifier.** `verifySignedApproval` lives in the SDK and uses WebCrypto only, so the same
  code runs on the machine, in the kernel's fail-fast check, and later in every `owner` provider.
- **Signing keys.**
  - Passkeys are registered on the device-link page. The kernel verifies a registration with
    `@simplewebauthn/server`, then hands the public keys to the machine with the link result.
  - The machine pins the keys in `keys.json` (trust on first use). A new login or `keys add`
    replaces them (clean slate, ruling 1 below).
- **What the kernel does.** It builds each statement, gives the web a `signingRequest`, stores
  the assertion with the approval, checks it, and sends it either with the operation in
  `OperationRules.approvals` (per-call and conversation statements, private hosts, delegations) or
  as an owed signed operation (`device-signed-ops`: revocations, key add and remove, machine
  consent, project directories).
- **What the machine does.** It verifies each widening part in the program process before any
  dialog, keeps a replay store (spent `call` nonces until expiry; nonces of recorded statements
  until logout), applies owed signed operations in order, and records on-machine revocation times
  so that a statement issued before a revocation is refused.

**Tech Stack:** TypeScript, WebCrypto (`crypto.subtle`), `@simplewebauthn/server` (kernel
registration only), NestJS / Kysely / outbox, Next web (`navigator.credentials`), `capybara-device`,
plugins (`device-local`, `local-agents`), clients (optional app key).

**Spec:** `docs/superpowers/specs/2026-12-06-device-model-simplification-design.md` §5.3, §5.4
(statement with `lifetime`; machine consent, amendment 2026-12-12), §5.5, §6.1, §6.2 (signing,
keys, delegations), §6.3, §6.7, §6.8, §6.9, §6.10, §8 phase 2. Overview constraints apply:
[overview](2026-12-11-device-model-simplification.md). Phase 1 must be merged (it is: migrations
up to `0263` are on `main`).

## Global Constraints (phase 2 specifics)

- **Lifetimes.**
  - `call`: 15 min, used once.
  - `conversation` (directories): 24 h.
  - `device` carried with operations (private hosts): until revoked.
  - **Recorded statements** (`machine-consent`, `machine-consent-remove`, `key-add`,
    `key-remove`, and a project's `directory` with `lifetime: device`): a delivery window,
    `expiresAt` ≤ `issuedAt` + 15 min. The machine applies them once and records the result; the
    nonce stays spent until `logout`.
  - Delegations: at most 24 h for a conversation and 30 days for an automation.
  - Clock skew allowance: 2 min (designer's call). The machine refuses an `issuedAt` more than
    2 min in the future.
- **Replay after revoke.** Any revocation on the computer (`outside-sandbox off|never`,
  `services revoke`, `keys remove`) and any applied signed removal records a revocation time for
  its subject (or key) in `revoked.json`. A statement for that subject issued before that time is
  refused `revoked`. The enrollment time (`login`, `keys add`) is a cutoff for every statement.
- **WebAuthn checks.**
  - Assertions: `rpIdHash` = SHA-256(rpId); `clientDataJSON.type = "webauthn.get"`;
    `clientDataJSON.origin = origin`; `clientDataJSON.challenge` = base64url(statement digest);
    the UV flag set; `signCount` not backwards when non-zero.
  - Algorithms: ES256, RS256 and EdDSA. The app key is ECDSA P-256 over the digest.
  - `origin` is `http.publicUrl`. `rpId` is its host.
- **Canonical JSON** is the SDK's `sortedJson` (`packages/plugin-sdk/src/sorted-json.ts`). No
  floats appear in statements: every number is an integer, and a float throws. The digest is
  SHA-256 of the UTF-8 bytes.
- **Which crossings need a signature**, on a device with an owner and enrolled keys:
  `outside-sandbox`, `private-host`, `directory` (conversation and project), `host-service`
  starts and `host-call`. Asks that do not widen stay unsigned, IM included.
- **The outside-sandbox subject** is `outsideSandboxSubject(args)` =
  SHA-256(`sortedJson({ command, cwd, env })`) over the `DeviceExecArgs` as sent on the wire, with
  `background: true` added for a background start. Any field later added to `DeviceExecArgs` that
  changes what runs joins the subject in the same change.
- **Device without enrolled keys** (an owner device before enrollment, or after `logout`): every
  widening crossing is refused with `signature_unavailable`. The text is "Connect a signing key:
  run capybara-device keys add on the computer." There is no server-trusted fallback. That is what
  phase 2 deletes. The machine-consent questions keep the phase 1 on-machine behaviour.
- **Error codes** (kernel `errors.ts` and the SDK `DeviceAccessErrorCode` in `ctx.ts`, both added
  in Task 1 / Task 3, not Task 8):
  - `approval_signature_invalid`;
  - `signature_unavailable`;
  - `signature_required` (a page-started host start without a signature or delegation);
  - `approval_denied` (the person declined a signing ask);
  - `delegation_required`, used internally when an automatic approval falls back to the person.
- **Machine refusal heads.** The machine refuses a widening part as an ordinary scope denial whose
  message starts with `approval_signature_invalid[<reason>]: ` (reason: a verify reason or
  `missing`), built and read only by the SDK pair `signedApprovalRefusalMessage` /
  `signedApprovalRefusalOf`, modelled on `outsideSandboxConsentMessage` / `outsideSandboxConsentOf`
  (`device-operation.ts` ~:131, ~:149). Every provider relays the message unchanged; the kernel
  reads only the head and writes its own text.
- **Verify reasons** (§6.10): `bad_signature | unknown_key | wrong_device | wrong_service |
  expired | not_yet_valid | replayed | revoked | malformed`.
- **Protocol.** `DEVICE_PROTOCOL_VERSION` 7 → 8 (`device-protocol.ts` ~:45). Every new field goes
  through the strict SDK parsers and `device-local`'s strict relay; `device-local` is released
  before any `@capybara-hq/device` release that speaks 8.
- **Clean slate (ruling 1).** A new `login` or `keys add` replaces the pinned keys and the kernel
  revokes every delegation of the device. `logout` clears `keys.json`, the signed consents, the
  replay store and `revoked.json` on the machine; the kernel revokes the delegations, clears
  `device_machines.pinned_keys`, and refuses signing for the logged-out device.
- **CI coverage.** New SDK files are named `device-*.ts` so that `tools/ci/src/affected.ts`
  `DEVICE_OS_INPUTS` (~:241) runs the machine OS tests on their changes.
- **`device` dependencies.** It may add no dependency beyond `plugin-sdk` and
  `@anthropic-ai/sandbox-runtime`. The verifier is in the SDK, so `check:deps` stays unchanged.

## Decided after planning

- **Project directories are signed (maintainer, 2026-12-11).** From phase 2, adding a project on
  a device with an owner signs a `directory` statement with `lifetime: device`. The statement is
  revoked when the project is removed. Task 5 step 3b is in scope.
- **Machine consent can be answered remotely by a signed statement (maintainer, 2026-12-12).** See
  spec §5.4, "Machine consent from a signed statement". The tasks it touches:
  - **Task 1:** the kinds `machine-consent` and `machine-consent-remove` and their subject shapes.
  - **Task 3:** the kernel builds it from a refused operation (host starts:
    `deviceServiceFilesDigest(spec.files)` and `spec.entry`; outside-sandbox: the consent head of
    the scope denial) and sends it as an owed operation. Audit `device.machine_consent_signed`.
  - **Task 4:** the machine verifies and records it with the key's name and fingerprint, drops the
    queued prompt, and never overrides `never`. Tests:
    - `signed machine consent turns the switch on`;
    - `signed machine consent does not override never`;
    - `machine consent for an old digest does not approve the new one`;
    - `machine consent replayed after off is refused`.
  - **Task 7:** the "Allow on this computer" card, offered only with enrolled keys, with the
    machine dialog's text, residuals included.
  - **Task 13:** live acceptance steps: away from the Mac, answer a first start from the phone or
    the browser; replay a machine consent after `outside-sandbox off`: refused.
- **Re-login is a clean slate (maintainer, 2026-12-12, ruling 1).** Re-login and `keys add`
  re-enrollment replace the pinned keys with the newly enrolled ones, and the kernel revokes all of
  the device's delegations. `logout` likewise: the machine clears `keys.json`, the signed consents,
  and the replay and revoked lists; the kernel revokes the device's delegations and clears
  `pinned_keys`. Tasks 3 and 4.
- **One statement for host services off plus a first start (maintainer, 2026-12-12, ruling 2).**
  When host services are off and a service starts for the first time, one signed `machine-consent`
  with subject `{ switch: "host-services", service, digest, entry }` answers both, mirroring the
  machine's combined dialog. Tasks 1, 3 and 4.
- **Where "Allow on this computer" is offered (maintainer, 2026-12-12, ruling 3).** For every
  refusal reason except `never` (only the machine changes it), `full` (remove an approval first)
  and `unreadable`: that is `not-now`, `timeout`, a queued prompt, `pending`, `changed` (shown as
  "updated"), `declined`, `rate_limited` and `revoked`. `allowed-late` needs no answer (the switch is
  on; the call is retried). Tasks 3, 7 and 11.
- **Plan refresh rulings (coordinator, 2026-12-12).** Recorded so that implementers do not decide
  them alone:
  - Ruling: recorded statements (machine consent, key add and remove, project directories) travel
    as owed signed operations, not in `OperationRules.approvals` — the machine applies them once
    and checks its own record afterwards, which is what lets their nonce stay spent and a
    revocation time refuse older statements — cost if wrong: one more owed op kind to fold back
    into the rules.
  - Ruling: a signed removal of a machine consent is its own kind `machine-consent-remove` (same
    subjects), sent by `DELETE /orgs/:org/devices/:id/machine-consents` — a separate kind keeps an
    allow from ever being read as a removal — cost if wrong: one kind to merge.
  - Ruling: re-enrollment also clears the kernel's stored signatures of the device's remembered
    private hosts and project directories (the machine refuses them by the enrollment cutoff), so
    the next use asks for a new signature instead of failing — cost if wrong: one extra signing
    step per remembered host after a re-login.
  - Ruling: a page-started host start (no conversation) raises a device-scoped signing request,
    shown on the device page; the refusal's `details.signingRequestId` lets the plugin page point
    there — cost if wrong: the card moves.
  - Ruling: `signedBy` in the consent file and `pinned_keys` both carry
    `{ keyId, clientName, fingerprint }` — cost if wrong: a field rename.

## Review Focus

1. **A replayed or reused `call` approval.** A captured outside-sandbox statement is sent again
   within 15 min. The machine refuses it as `replayed`. (Task 4 test `call nonce is spent once`.)
2. **Replay after revoke.** A captured `machine-consent` replayed after `outside-sandbox off`, or a
   `key-add` replayed after `keys remove`, must be refused: the nonce stays spent until logout and
   the revocation time refuses anything issued earlier. (Task 4 tests `machine consent replayed
   after off is refused`, `key-add replayed after key-remove is refused`; Task 13 live step.)
3. **Environment coverage of the outside-sandbox subject.** A signed `{ command, cwd }` must not
   admit the same command with a changed `env` (`PATH`, `LD_PRELOAD`, `NODE_OPTIONS`). (Task 1
   test `subject covers env`; Task 4 test `outside-sandbox with changed env refused`.)
4. **A delegation used outside its roots.** A Full-access delegation with directory root
   `~/src/app` admits `~/src/other`. It must ask the person instead, and the machine must refuse a
   forged admission. (Task 6 test `outside delegation roots becomes a person ask`; Task 4 test
   `delegation roots enforced`.)
5. **An approval from an IM card on an owner device.** The card offers a link to sign and never an
   unsigned allow. (Task 5 test `IM widening ask links to sign`.)
6. **A key removed on another client.** The delegations that key signed stop working on the
   machine at once, and a running command under them is killed. (Task 4 test
   `key removal revokes its delegations`; Task 6 container test.)
7. **A forged approval never reaches a dialog.** Verification runs in `server-ops.ts` before any
   consent dialog, in the program process, never in a spare worker. (Task 4 test `forged approval
   shows no dialog`.)
8. **A host service verifying another service's statement.** The machine answers `wrong_service`.
   (Task 9 test `verify refuses another service's statement`.)

---

## Waves

| Wave | Tasks | Notes |
|---|---|---|
| A | 1, 2 | SDK contract (statements, verifier, protocol 8, refusal heads, error codes) and the migration. Each reviewed alone. |
| B | 3, 4, 8a | Kernel keys, signing routes and the owed-ops job; machine keys and verification; the SDK half of the extension surface (incl. the service event frames). Disjoint packages. |
| C | 5 then 6 (serial), 9 alongside | 5 and 6 share `operation-rules.ts`, `permission-candidate.ts` and `operation-authority.ts`, so 6 starts from 5's commit. 9 is machine-only. 5 and 6 reviewed alone. |
| C2 | 8b | The kernel half of the extension surface; consumes Tasks 3 and 5. |
| D | 7 | Web, after the `SigningPrompt` mockups are approved. |
| E | 10, 11, 12 | Plugins after the core SDK and testing release. `device-local` (10) is released before any `@capybara-hq/device` release. Clients optional. |
| F | 13 | Train, live acceptance, AGENTS.md device-access line. |

---

### Task 1: Signed statements, verifier and protocol 8 (core, SDK + testing)

**Review: independent, alone** (public contract, trust boundary).

**Files:**
- Create: `packages/plugin-sdk/src/device-signed-approval.ts` (statements, canonical form,
  subjects, `delegationAdmits`, refusal heads), `packages/plugin-sdk/src/device-webauthn-verify.ts`
  (assertion and app-key checks). The `device-` prefix keeps them in `DEVICE_OS_INPUTS`.
- Create: `packages/plugin-sdk/test/fixtures/signed-approval-vectors.json` (generated by the test
  helper below; checked in)
- Modify:
  - `packages/plugin-sdk/src/device-rules.ts`: `OperationRules.approvals?: SignedApproval[]`, with
    `OPERATION_RULES_MAX_APPROVALS = 32` and a byte cap checked against the connection's
    `maxFrameBytes` (an operation that would not fit is refused by the kernel before sending).
  - `packages/plugin-sdk/src/device-protocol.ts`: `DEVICE_PROTOCOL_VERSION = 8` (~:45);
    `DeviceHello.keys?: { keyId: string; fingerprint: string }[]` and `keysRevision: { epoch;
    revision }` (~:572, parsed strictly in `helloBody` ~:990); a `DeviceKeysChanged` event
    (`{ type: "keys"; keys; keysRevision }`) and a `DeviceSignatureRefused` event (`{ type:
    "signature.refused"; kind; reason; digest }`) in `DeviceBodies.event`; a new
    `DeviceOperation` `"signed"` whose args are `DeviceSignedOp` and whose result is
    `{ applied: true } | { applied: false; reason }`; `approvals` parsed in the operation rules.
  - `packages/plugin-sdk/src/device-provider.ts`: optional
    `deliverSigned?(device: DeviceRef, op: DeviceSignedOp, signal: AbortSignal):
    Promise<DeviceSignedResult>`; the kernel owes a signed op only to a provider that has it.
  - `packages/plugin-sdk/src/ctx.ts`: `DeviceAccessErrorCode` (~:420) gains
    `approval_signature_invalid`, `signature_unavailable`, `signature_required`,
    `approval_denied`; `DeviceConsentRefusalDetails` gains `signingRequestId?: string`.
  - `packages/plugin-sdk/src/index.ts`, API report, `.changeset/signed-approvals-sdk.md`.
- Create: `packages/testing/src/fake-authenticator.ts` (a software passkey with ES256, RS256 and
  EdDSA, and an app key; exported from `@capybara-hq/testing`; changeset for testing)
- Test (Create): `packages/plugin-sdk/test/signed-approval.test.ts`,
  `packages/plugin-sdk/test/webauthn-verify.test.ts`,
  `packages/plugin-sdk/test/device-protocol-signed.test.ts`

**Interfaces:**
- Produces the types:
  - `type ApprovalKind = "outside-sandbox" | "private-host" | "directory" | "host-service" |
    "host-call" | "machine-consent" | "machine-consent-remove" | "delegation" | "key-add" |
    "key-remove"`.
  - `type Lifetime = "call" | "conversation" | "device"`.
  - `interface SignedStatement { v: 1; origin: string; orgId: string; deviceId: string; kind:
    ApprovalKind; subject: string; lifetime: Lifetime; service?: string; scope?: JsonValue; text?:
    { zh: string; en: string }; conversationId?: string; toolCallId?: string; issuedAt: number;
    expiresAt: number; nonce: string }`. Times are epoch milliseconds. The nonce is 16 random bytes
    in base64url.
  - `type MachineConsentSubject = { switch: "outside-sandbox" } | { switch: "host-services";
    service: string; digest: string; entry: string } | { service: string; digest: string; entry:
    string }`. The statement's `subject` is `sortedJson(subject)`. The combined host-services form
    answers the switch and the first start together (ruling 2).
  - `interface DelegationBody { deviceId: string; kinds: ("outside-sandbox" | "directory" |
    "private-host" | "host-service")[]; directories?: string[]; hosts?: string[]; services?:
    string[]; serviceScopes?: Record<string, JsonValue>; conversationId?: string; taskId?: string;
    notBefore: number; expiresAt: number }`. A delegation's `subject` is `sortedJson(body)`.
  - `type WebAuthnSignature = { type: "webauthn"; credentialId: string; authenticatorData: string;
    clientDataJSON: string; signature: string }`, with base64url fields.
  - `type AppKeySignature = { type: "app"; signature: string }`.
  - `interface SignedApproval { statement: SignedStatement; keyId: string; signature:
    WebAuthnSignature | AppKeySignature }`.
  - `interface PinnedKey { keyId: string; kind: "webauthn" | "app"; alg: -7 | -257 | -8;
    publicKeySpki: string; clientName: string; signCount: number }`.
  - `type DeviceSignedOp = { type: "revocations"; digests: string[] } | { type: "record";
    approval: SignedApproval }` (`record` carries the recorded kinds: `machine-consent`,
    `machine-consent-remove`, `key-add`, `key-remove`, project `directory`).
  - `type SignedAdmissionReason = VerifyReason | "missing"`.
- Produces the functions:
  - `canonicalStatement(s): string`, which throws on floats and on unknown fields.
  - `statementDigest(s): Promise<Uint8Array>`.
  - `outsideSandboxSubject(args: { command: string; cwd?: string; env?: Record<string, string>;
    background?: true }): Promise<string>`.
  - `scopeIssue(scope): string | null`: canonical, at most 4096 bytes, no floats.
  - `keyFingerprint(spki): Promise<string>`: the first 8 bytes of SHA-256, as 4 groups of 4 hex
    characters.
  - `LIFETIME_MS = { call: 900_000, conversation: 86_400_000 }`, `RECORDED_DELIVERY_MS = 900_000`,
    `DELEGATION_MAX_MS = { conversation: 86_400_000, task: 2_592_000_000 }`,
    `CLOCK_SKEW_MS = 120_000`.
  - `verifySignedApproval(a, opts: { keys: PinnedKey[]; origin: string; rpId: string; deviceId:
    string; now: number; expect?: ExpectedSubject; service?: string; seen?: (nonce: string) =>
    boolean; revokedBefore?: (s: SignedStatement) => number | undefined; enrolledAt?: number }):
    Promise<VerifyResult>`.
    - `VerifyResult` is either `{ valid: true; keyId; clientName; newSignCount }` or
      `{ valid: false; reason }`.
    - `ExpectedSubject = { kind; subject?; lifetime? }`.
    - Replay, revocation times and the enrollment cutoff are only injected; callers own the
      stores.
  - `delegationAdmits(body, request: { kind; path?; host?; service? }, now): boolean`. A path must
    lie inside a delegation root after normalization; there is no prefix trick (`/a/b` does not
    cover `/a/bc`).
  - `signedApprovalRefusalMessage(r: { reason: SignedAdmissionReason; kind: ApprovalKind }, text):
    string` and `signedApprovalRefusalOf(e: unknown): { reason; kind } | undefined`, reading only
    a head of the form `approval_signature_invalid[<reason> kind=<kind>]: ` on a scope denial.

- [ ] **Step 1: Write the failing tests.** Every signature is made with `fake-authenticator`.
  - `valid passkey assertion verifies`.
  - Each check is a test that flips one byte or field:
    - `wrong rpIdHash → bad_signature`;
    - `wrong origin → bad_signature`;
    - `UV flag missing → bad_signature`;
    - `signCount backwards → bad_signature`;
    - `challenge of another statement → bad_signature`;
    - `deviceId mismatch → wrong_device`;
    - `expired → expired`;
    - `issuedAt 3 min ahead → not_yet_valid`;
    - `unknown keyId → unknown_key`;
    - `float in scope → malformed`;
    - `recorded kind with expiresAt beyond the delivery window → malformed`;
    - `issued before revokedBefore → revoked`;
    - `issued before enrolledAt → revoked`.
  - `RS256 and EdDSA keys verify`.
  - `app key ECDSA over digest verifies`.
  - `delegationAdmits refuses /a/bc for root /a/b`.
  - `subject covers env`: the same command and cwd with `env.PATH` changed gives another subject.
  - `machine-consent subjects are canonical`: the three shapes round-trip, an extra field throws.
  - `refusal head round-trips and a foreign head is ignored`.
  - `hello with keys parses; unknown key field refused` (strict parser).
  - `signed op and its result parse strictly`.
  - `vectors file round-trips`: the checked-in vectors keep verifying, so a format change shows.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/plugin-sdk/test/signed-approval.test.ts
  packages/plugin-sdk/test/webauthn-verify.test.ts
  packages/plugin-sdk/test/device-protocol-signed.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** ES256 signatures arrive DER-encoded: convert them to raw r‖s for
  WebCrypto. No dependencies.
- [ ] **Step 4: Run** the tests and `pnpm gen:sdk-api`. Expected: PASS. The kernel and
  `packages/device` may fail typecheck on protocol 8 until Tasks 3 and 4 land (integration branch
  only).
- [ ] **Step 5: Commit** `feat(plugin-sdk)!: signed approvals, a WebCrypto verifier and device protocol 8`.

### Task 2: Migration for signing keys, delegations, signed ops and signatures (core, kernel)

**Review: independent** (migration, RLS).

**Files:**
- Create: `packages/kernel/src/migrations/0264_signed_approvals.sql`,
  `packages/kernel/test/migrations/0264.test.ts`
- Modify: `packages/kernel/src/db/kernel-schema.ts`; the erasure map:
  `packages/kernel/src/erasure/org-catalog.ts` (ownership entries and the catalog fingerprint,
  ~:82), `erasure/account-batches.ts`, `erasure/account-residual.ts`, `erasure/device-cleanup.ts`

**Interfaces:**
- `account_signing_keys`:
  - columns `(key_id text pk, org_id uuid not null, account_id uuid not null, kind text check in
    ('webauthn','app'), alg integer not null, public_key_spki text not null, credential_id text
    null, client_name text not null, sign_count bigint not null default 0, created_at, revoked_at)`;
  - index `(account_id) where revoked_at is null`.
- `device_delegations`:
  - columns `(id uuid pk, org_id, device_id references devices on delete cascade, account_id,
    conversation_id uuid null, task_id uuid null, statement jsonb not null, signature jsonb not
    null, expires_at timestamptz not null, revoked_at, revoked_reason text null, created_at)`;
  - check: exactly one of conversation or task.
- `device_signed_ops` (the ordered owed operations of Task 3):
  - columns `(org_id, device_id references devices on delete cascade, seq bigint, kind text check
    in ('revocations','record'), payload jsonb not null, created_at, acked_at null, failed_reason
    text null)`, primary key `(device_id, seq)`.
- `approvals.signature jsonb null`.
- `conversation_device_directories.signature jsonb null` (conversation directories).
- `device_projects.signature jsonb null` (project directories, `lifetime: device`).
- `device_private_hosts.signature` already exists (`0258_device_owner_rules.sql`).
- `device_machines.pinned_keys jsonb null`, mirroring the machine's report:
  `[{ keyId, clientName, fingerprint }]`, and `device_machines.keys_revision jsonb null`
  (`{ epoch, revision }`).
- RLS enabled and forced on the three new tables in this file.
- Erasure: `account_signing_keys` and `device_delegations` are erased with the account
  (`account_id`); `device_delegations` and `device_signed_ops` with the device
  (`device-cleanup.ts`); the org catalog lists all three and its fingerprint is updated after
  re-review of the ownership map.

- [ ] **Step 1: Write the failing tests.**
  - `forced RLS on all three`.
  - `delegation needs exactly one of conversation or task`.
  - `cross-org invisible`.
  - `device delete cascades delegations and signed ops`.
  - Erasure: `account erasure removes signing keys and delegations` (in the existing erasure
    test files under `packages/kernel/test/erasure/`).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Write the SQL.**
- [ ] **Step 4: Run** plus `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): tables for signing keys, delegations, signed ops and signatures`.

### Task 3: Kernel keys, enrollment, signing routes and owed signed ops (core, kernel)

**Review: independent, alone** (trust boundary, multi-replica outbox).

**Files:**
- Create: `packages/kernel/src/signing/signing.module.ts`, `signing/signing-keys.service.ts`,
  `signing/signing-requests.service.ts`, `signing/signing.controller.ts`, `signing/dto.ts`,
  `signing/signed-ops.ts` (the `device-signed-ops` owed job), `signing/machine-consent-signing.ts`
- Modify:
  - `dial-in/auth.service.ts`: the link result carries `keys: PinnedKey[]`, the person's live keys
    chosen on the link page; `logout` (~:469) revokes the device's delegations
    (`revoked_reason: "logout"`), clears `pinned_keys` and `keys_revision`.
  - `dial-in/machines.ts`: `recordConnect` (~:255) stores `pinned_keys` and `keys_revision` from
    the hello, after the consent and before `program_run_id` / `logged_out_at`, in the same
    transaction, and bumps the device authority epoch like `MachineConsents.record`
    (`dial-in/machine-consent.ts` ~:104) when the revision moves. A new enrollment epoch revokes
    every delegation of the device (`revoked_reason: "re-enrolled"`) and clears the stored
    signatures of its private hosts and project directories (ruling 1; plan refresh ruling). The
    `keys` event is handled the same way.
  - `errors.ts`: the new codes.
  - `http/api.module.ts`: import `SigningModule`.
  - `infra/outbox/registry.ts`: the `device-signed-ops` entry.
  - `device-access/host-services.ts`: a `host_consent_missing` refusal whose reason is offerable
    (ruling 3) on a device with enrolled keys calls `MachineConsentSigning.offer` with
    `{ service, digest: deviceServiceFilesDigest(spec.files), entry: spec.entry }` (the switch form
    when the reason came with host services off) and sets `details.signingRequestId`.
    `consentDetailsOf` (~:100) has no digest, so the subject comes from the spec, never the
    refusal.
- Add dependency: `@simplewebauthn/server` to `packages/kernel/package.json`.
- Routes, all `@OrgAction`, human only (`HUMAN_ONLY`), no Platform tool. Signing is a human
  security consent, so the Platform parity exclusion carries that reason.
  - `POST /api/v1/orgs/:org/signing-keys/registration-options` returns WebAuthn creation options,
    `rp.id` = the host of `http.publicUrl`, `userVerification: "required"`.
  - `POST …/signing-keys` verifies the registration and stores the key. It audits
    `device.key_enrolled` with `{ keyId, clientName, fingerprint }`.
  - `GET …/signing-keys`, and `DELETE …/signing-keys/:keyId`. The delete needs a signed
    `key-remove` statement for each device that pinned the key; each is owed as a `record` signed
    op. Audits `device.key_removed` (also when the machine reports a removal through its keys
    revision).
  - `POST …/signing-requests/:id/assertion` accepts a `SignedApproval`. The kernel verifies it
    fail-fast with the SDK verifier against `account_signing_keys` joined with the device's
    `pinned_keys`, updates `sign_count`, and resolves the waiting approval. A logged-out device
    (`devices.logged_out_at` set) or one without pinned keys answers `signature_unavailable`.
  - `GET /api/v1/orgs/:org/devices/:id/signing-requests`: the device-scoped requests (page-started
    host starts, which have no conversation), for the device page.
  - `GET /api/v1/orgs/:org/devices/:id/machine-consents` and
    `DELETE …/machine-consents` with a signed `machine-consent-remove` body: owes a `record` op.
- `SigningRequests.create({ orgId, accountId, deviceId, conversationId?, statement }) → { id,
  statement, challenge, allowCredentials }`. Rows live in Redis with TTL = `expiresAt` (no PG: a
  request is short-lived and is recreated on retry).
- `MachineConsentSigning.offer({ orgId, deviceId, conversationId?, subject, reason, prompt? })`:
  builds the `machine-consent` statement (`lifetime: device`, delivery window), with the text of
  the machine's dialog (residuals included); in a conversation it raises an approval card of kind
  `machine-consent`, otherwise a device-scoped signing request. One live request per (device,
  subject). On assertion it owes a `record` op and audits `device.machine_consent_signed`.
  Consumed by Task 5 (outside-sandbox refusals) and by this task's host-service path.
- `SignedOps.owe(orgId, deviceId, op)`: inserts the next `seq` and one outbox row in the caller's
  transaction. The job (`device-signed-ops-<deviceId>-<seq>`, no `:`) delivers every unacked row up
  to its `seq` in order through `provider.deliverSigned`, marks `acked_at` on `{ applied: true }`,
  and on `{ applied: false, reason }` stores `failed_reason`, audits `device.signature_refused`
  and stops retrying that row. Task 5's revocations use it.

- [ ] **Step 1: Write the failing tests** (Create `packages/kernel/test/signing/signing.http.test.ts`,
  `packages/kernel/test/signing/signed-ops.test.ts`,
  `packages/kernel/test/signing/signed-ops.container.test.ts`, using `fake-authenticator`):
  - `registration stores key and audits`.
  - `assertion with wrong origin is refused approval_signature_invalid and audited
    device.signature_refused`.
  - `assertion for a key the device did not pin is refused`.
  - `sign count stored`.
  - `link result carries chosen keys`.
  - `hello with a new keys revision bumps the epoch` (in `packages/kernel/test/dial-in/machines.test.ts`).
  - `re-enrollment revokes every delegation of the device`.
  - `logout revokes delegations and clears pinned keys`; `signing for a logged-out device is
    signature_unavailable`.
  - `host start refused not-now offers a machine-consent with the files digest and entry`;
    `refused never offers nothing`; `host services off plus first start offers one combined
    statement`.
  - `page-started host start raises a device-scoped signing request`.
  - `signed ops are delivered in seq order and stop at an unacked row`.
  - container: `a signed op owed on replica A is delivered by replica B's job`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Add the container test to `packages/kernel/test/container-tests.json`.
- [ ] **Step 4: Run.** Expected: PASS. Run `pnpm check:platform-ops` to confirm the exclusions are
  listed with their reason.
- [ ] **Step 5: Commit** `feat(kernel): signing keys, enrollment, signing requests and owed signed ops`.

### Task 4: Machine keys and verification (core, `packages/device`)

**Review: independent, alone.**

**Files:**
- Create: `packages/device/src/keys/key-store.ts`, `keys/replay-store.ts`, `keys/revocations.ts`,
  `keys/admit.ts`, `commands/keys.ts`
- Modify:
  - `commands/login.ts`: pin the link result's keys (replacing any pinned set, ruling 1), record
    the enrollment time, and print each `clientName` and fingerprint.
  - `commands/logout.ts`: clear `keys.json`, the signed consents in `consent.json`,
    `replay.json` and `revoked.json`.
  - `server-ops.ts`: verify every widening part before acting and before any consent dialog. A
    forged approval never shows a dialog.
  - `staged-device.ts`: the hello carries `keys` and `keysRevision`; a change sends the `keys`
    event.
  - `staged-session.ts`: handle the `signed` operation (`revocations`, `record`).
  - `consent/consent-store.ts`: `FILE_KEYS` (~:335) gains the optional `signedBy: { keyId,
    clientName, fingerprint }` on each answer; on-machine revocations write the revocation time.
  - `consent/prompts-queue.ts`: drop a queued prompt whose subject matches an applied signed
    consent (`PromptsQueue` ~:64).
  - `consent/texts.ts`, `commands/outside-sandbox.ts`, `commands/prompts.ts`,
    `commands/confirm.ts`: texts for machines with enrolled keys ("you can also allow this from
    Capybara with your key"), and the §5.5 connect consent text: from phase 2 every widening
    approval needs the person's signature. `CONSENT_TEXT_DIGEST` (`texts.ts` ~:179) changes.
  - `command-log.ts`: each operation records the signatures that admitted it (key id, kind,
    digest); every refused signature; every key and consent change with its signer.
  - `args.ts`, `commands/status.ts`: `status` shows the pinned keys and the signed consents.
  - `packages/device/test/os-tests.json`: add `signed-outside-sandbox.test.ts`.
- Test: `packages/device/test/keys.test.ts`, `verify-ops.test.ts`, `revocations.test.ts`,
  `signed-consent.test.ts`, `signed-outside-sandbox.test.ts` (all Create; the last one is an OS
  test on a real sandbox), and `runtime-manifest-pack.test.ts` (extended)

**Interfaces:**
- Consumes: `verifySignedApproval`, `delegationAdmits`, `outsideSandboxSubject`, `PinnedKey`,
  `DeviceSignedOp`, `signedApprovalRefusalMessage` (Task 1).
- Produces:
  - `connections/<deviceId>/keys.json` (0600): `{ version: 1, enrolledAt, revision, keys:
    PinnedKey[] }`.
  - `replay.json`: spent `call` nonces with their `expiresAt`, pruned on write; at most 10 000
    entries, the oldest-expiring dropped first. A full store refuses new `call` statements with
    `replayed` rather than forget a live nonce. Recorded statements' nonces are kept until
    `logout`.
  - `revoked.json`: revoked statement digests with their expiry (a `device`-lifetime entry is kept
    until `logout`), and revocation times per subject and per key.
  - `signed.json`: the recorded project directories (`{ root, digest, keyId, issuedAt }`).
  - Every store is written to a temp file, fsynced and renamed. CLI edits are picked up by the
    program through a poll like `ConsentStore`'s `CONSENT_POLL_MS` (`consent-store.ts` ~:22).
  - Verification runs in the program process, never in an operation worker or a spare.
  - `admitWidening(op, rules, now) → { ok: true } | { ok: false, reason }`. It runs these checks:
    - each `writeRoots` entry beyond the base (the device workspace, which is also free mode's
      root, and temp) needs one of: a `directory` approval (lifetime `conversation`), a recorded
      project directory in `signed.json`, or a delegation admitting it;
    - each `privateHosts` entry needs a `private-host` approval or a delegation;
    - `outsideSandbox` needs an `outside-sandbox` approval whose subject equals
      `outsideSandboxSubject({ command, cwd, env })` of this exec, or a delegation with that kind;
    - a host-service start needs a `host-service` approval (subject = files digest, `service` =
      id) or a delegation listing the service.
  - A refusal answers a scope denial with the `approval_signature_invalid[<reason> kind=<kind>]`
    head, logs to `commands.log`, and sends a `signature.refused` event the kernel audits.
  - A `record` op applies a `machine-consent` (never over `never`; the combined host-services form
    turns the switch on and approves the service), a `machine-consent-remove`, a `key-add`, a
    `key-remove`, or a project directory, after verification with the delivery window.
  - `keys list` (names and fingerprints).
  - `keys add` runs the link flow again without the probe and the consent question, and replaces
    the pinned keys (ruling 1). That is the recovery path when all keys are lost.
  - `keys remove <fingerprint>` unpins locally, records the key's revocation time and revokes the
    delegations that key signed.

- [ ] **Step 1: Write the failing tests.**
  - `call nonce is spent once`.
  - `delegation roots enforced`.
  - `unsigned approved directory refused`.
  - `free-mode home needs no signature`.
  - `outside-sandbox with changed env refused`.
  - `forged approval shows no dialog` (`server-ops.test.ts`).
  - `key removal revokes its delegations`.
  - `key.add signed by a pinned key pins; signed by an unknown key refused`.
  - `key-add replayed after key-remove is refused`.
  - `revoked private host refused at the next exec`.
  - `replay store full refuses rather than forgets`.
  - `login pins keys and prints fingerprints`; `login again replaces the pinned keys`.
  - `logout clears keys, signed consents, replay and revoked lists`.
  - `keys add asks no consent question`.
  - `signed machine consent turns the switch on`.
  - `signed machine consent does not override never`.
  - `machine consent for an old digest does not approve the new one`.
  - `machine consent replayed after off is refused`.
  - `combined host-services consent turns the switch on and approves the service`.
  - `signed consent drops the queued prompt`.
  - `status shows pinned keys and signed consents` (`status.test.ts`).
  - `commands.log records the admitting signatures`.
  - OS test: `signed outside-sandbox runs, forged refused`.
  - `runtime-manifest-pack`: one verification runs from the installed package.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/keys.test.ts
  packages/device/test/verify-ops.test.ts packages/device/test/revocations.test.ts
  packages/device/test/signed-consent.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Changeset for `@capybara-hq/device`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): pinned keys, signature checks, signed consents and revocations on the machine`.

### Task 5: Kernel enforcement: widening crossings carry signatures (core, kernel)

**Review: independent, alone.**

**Files:**
- Create: `packages/kernel/src/sandbox/signature-refusal-text.ts` (fixed English texts for the
  model per refusal reason)
- Modify:
  - `tools/approvals.service.ts`: an approval card for a widening crossing on an owner device
    creates a signing request. Approve resolves only with a verified assertion. Each kind writes
    its signature to its own place: `approvals.signature`, `device_private_hosts.signature`,
    `conversation_device_directories.signature`, `device_projects.signature`.
  - `tools/builtins/sandbox/bash.ts`, `sandbox/operation-intents.ts`, `background/launch.ts`: an
    outside-sandbox call builds its statement subject with `outsideSandboxSubject` from the exec
    args as sent (`{ command, cwd, env }`, `background` for a start).
  - `sandbox/operation-authority.ts`: signed outside-sandbox approvals attach at admission
    (~:241, where `outsideSandbox: true` is set).
  - `sandbox/operation-rules.ts`: `rulesLocked` (~:197) attaches the other `approvals` (directories,
    private hosts) and refuses an operation whose approvals exceed the frame cap.
  - `sandbox/review/permission-candidate.ts`: `approverForCrossing` (~:238). An automatic approval
    of a widening crossing on an owner device without a covering delegation becomes a person's
    ask (`delegation_required`).
  - `tools/builtins/sandbox/common.ts` (`mapSandboxError` ~:571, consent head read ~:620),
    `bash.ts` (~:478), `sandbox/operation-intents.ts` (~:142, the background launch refusal
    recorded as `lost_reason`): read the `signedApprovalRefusalOf` head and use
    `signature-refusal-text.ts`. An outside-sandbox consent refusal with an offerable reason
    (ruling 3) on a device with keys calls `MachineConsentSigning.offer` (Task 3).
  - `sandbox/outside-consent-text.ts` (`outsideSandboxConsentText`) and
    `device-access/host-services.ts` (`hostConsentText` ~:116): on a device with enrolled keys the
    text adds "The user can also allow it from Capybara." These are logged tool results; no
    `DriftReason`.
  - `device-access/host-services.ts`: a host start needs a signed `host-service` approval or a
    delegation. A page action without either answers `signature_required` to the extension, and
    the extension raises its own signing step through `conversation-target` signing (Task 8).
  - Channel cards (`channels/**`, the card spec's approval rendering): on an owner device, a
    widening ask renders a "Sign in Capybara" link to the conversation's approval instead of
    Allow buttons.
  - Revocations (private host, delegation, key removal, project removal) each owe a `revocations`
    signed op through `SignedOps.owe` (Task 3) in the revoking transaction, next to the existing
    kill job.
  - Audit: `device.approval_signed`, `device.signature_refused` (also from the machine's
    `signature.refused` event), `device.private_host_granted` / `device.private_host_revoked`
    with `signed: true`.
- 3b: adding a project on an owner device signs a `directory` statement (`lifetime: device`,
  delivery window) and owes it as a `record` op. Removing the project owes its revocation.
- Test (Create): `packages/kernel/test/tools/signed-approvals.test.ts` (integration),
  `packages/kernel/test/channels/im-sign-link.test.ts`,
  `packages/kernel/test/sandbox/signed-revocations.container.test.ts` (joins
  `container-tests.json`)

- [ ] **Step 1: Write the failing tests.**
  - `approve without assertion is refused on an owner device`.
  - `approved private host stores the signature and the next operation carries it`.
  - `outside-sandbox subject includes env`.
  - `review model approval without delegation becomes a person ask`.
  - `IM widening ask links to sign`.
  - `non-widening IM ask stays answerable`.
  - `device without keys refuses widening with signature_unavailable`.
  - `machine refusal head becomes the fixed text`.
  - `outside-sandbox timeout on a keyed device offers Allow on this computer; never does not`.
  - `project add owes a record op; removal owes its revocation`.
  - container: `revocation on replica A reaches the machine through replica B's job`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Run the zero-drift fixture tests before and after.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel)!: widening approvals on devices with an owner are signed`.

### Task 6: Delegations for Full access, Approve for me and automations (core, kernel)

**Review: independent, alone.** Starts from Task 5's commit (same files).

**Files:**
- Create: `packages/kernel/src/signing/delegations.service.ts` (`Delegations`: create from a
  signed statement, live for a request, revoke)
- Modify:
  - `conversations/permission-profiles.service.ts`: `setLocked` (~:160). Switching to Full access
    or Approve for me on an owner device creates a signing request for a conversation delegation
    (24 h max). The switch applies only after the assertion arrives. No delegation, no switch, and
    the error is `delegation_required`.
  - `automations/automations.service.ts`: enabling an automation bound to an owner device signs a
    task delegation (30 days max). An expired delegation pauses the automation's widening steps:
    they ask in the automation's conversation and notify by inbox and push, as the spec says.
  - `sandbox/review/permission-candidate.ts`: an automatic grant is admitted only when
    `delegationAdmits`.
  - `sandbox/operation-rules.ts`, `sandbox/operation-authority.ts`: attach the delegation.
  - Revoke route `DELETE /orgs/:org/devices/:id/delegations/:delegationId`. It owes the
    revocation (`SignedOps.owe`) and kills the device's commands holding it (all the device's runs
    in phase 2, as in phase 1's private-host revoke).
- Delegation dialog content (kernel-provided `text`, rendered by the web):
  - It lists kinds, roots, hosts, services and the expiry in plain words.
  - It always offers the narrower delegation without `outside-sandbox` first.
  - With `outside-sandbox`: 「开启后，到 {time} 之前，Capybara 可以不经询问在这台电脑的沙箱外运行命令。」 / "While
    this is on, Capybara can run commands outside the sandbox on this computer without asking you,
    until {time}."
- Audit: `device.delegation_signed` / `device.delegation_revoked`.
- Test (Create): `packages/kernel/test/signing/delegations.test.ts`,
  `packages/kernel/test/signing/delegation-revoke.container.test.ts` (joins `container-tests.json`)

- [ ] **Step 1: Write the failing tests.**
  - `full access switch on owner device waits for delegation`.
  - `outside delegation roots becomes a person ask`.
  - `25 h conversation delegation refused`.
  - `automation delegation admits its steps until expiry`.
  - container: `revoke kills running commands holding it`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): signed delegations for automatic approvals`.

### Task 7: Web signing, enrollment, keys, delegations and machine consent UI (core, web + design)

**Files:**
- Create: `apps/web/src/lib/signing.ts` (`createPasskey(options)`,
  `signStatement(request) → SignedApproval` via `navigator.credentials.get`; base64url helpers),
  `packages/design/src/conversation/SigningPrompt.tsx` (one component for every signing step:
  the statement's plain text, the signer state, errors)
- Modify:
  - `apps/web/src/app/(auth)/devices/link/view.tsx`: register or select passkeys, and show their
    fingerprints.
  - `apps/web/src/components/ApprovalCard.tsx`: approve on a widening card runs `signStatement`;
    a `machine-consent` card ("Allow on this computer") shows the machine dialog's text with its
    residuals, only on a device with enrolled keys, for the reasons of ruling 3.
  - `apps/web/src/components/conversation/PermissionPicker.tsx`: the delegation dialog.
  - The automations enable flow (`apps/web/src/components/AutomationForm.tsx`,
    `apps/web/src/app/(app)/automations/**`).
  - `apps/web/src/components/DeviceApprovalsSection.tsx`: enrolled keys with remove (signed),
    active delegations with revoke, signed machine consents with remove (signed
    `machine-consent-remove`), and the device-scoped signing requests (page-started host starts:
    "Allow on this computer").
  - `apps/web/src/app/(app)/devices/[id]/view.tsx`: the Logged out state shows the keys view
    (no keys pinned; "Log in again on the computer to enroll a key").
  - `/dev/ui` catalog entries `signing-prompt-*` (`apps/web/src/dev/catalog/`); i18n.
- Layout: `SigningPrompt` is a new component, so mockups go to the maintainer first
  (expanded → medium → compact), per the layout rule, before the implementation PR.
- Test: `apps/web/test/signing.test.ts` (Create; a fake `navigator.credentials`),
  `approval-card.test.tsx`, `device-link-page.test.tsx`, `permission-picker.test.tsx`,
  `device-approvals.test.tsx`

- [ ] **Step 1: Write the failing tests.**
  - `widening approve signs and posts assertion`.
  - `cancelled passkey prompt leaves the card pending`.
  - `link page registers a passkey and lists fingerprints`.
  - `full access asks for delegation and offers narrower first`.
  - `key remove signs a key-remove statement`.
  - `allow on this computer shows the machine text and signs a machine-consent`.
  - `allow on this computer is not offered for never, full or unreadable`.
  - `device page lists a page-started signing request`.
  - `logged out device shows the keys view`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** (after the mockups are approved).
- [ ] **Step 4: Run.** Expected: PASS. Run `pnpm check:web-ui` and `pnpm check:i18n`.
- [ ] **Step 5: Commit** `feat(web): passkey signing for widening approvals, delegations and machine consent`.

### Task 8a: Extension surface for signatures, SDK half (§6.10) (core, SDK)

**Review: independent** (public contract).

**Files:**
- Modify:
  - `packages/plugin-sdk/src/ctx.ts`:
    - `hostRequest(at, { service, body, timeoutMs, ifRunning?, approvals?: SignedApproval[] })`;
    - `ensureHostService(at, spec, { approvals? })`;
    - new `requestSignature(at: DeviceToolScope, { service, kind: "host-call" | "delegation",
      scope, text, expiresInMs? }): Promise<SignedApproval>`;
    - new `delegations(at, { service }): Promise<SignedApproval[]>`.
    (The error codes are Task 1's.)
  - `packages/plugin-sdk/src/permissions.ts`: the `deviceAccess` block (~:665–708) accepts
    `signingTexts: Record<string, { zh: string; en: string }>`, at most 16 entries and 300
    characters each, with `{field}` placeholders.
  - `packages/plugin-sdk/src/permission-declarations.ts`.
  - `packages/plugin-sdk/src/conversation-target.ts`: `TargetOption.signing?: { scope: JsonValue;
    text: string }`; `start` and `answer` gain `approval?: SignedApproval`.
  - `packages/plugin-sdk/src/device-service.ts`: the event socket becomes two-way. Today
    `parseServiceEventFrame` (~:405) reads only event frames; add the `{ op: "verify", id,
    approval }` request and `{ op: "verified", id, result }` answer frames with strict parsers,
    the request envelope `{ kind: "request", approvals?: SignedApproval[] }`, and
    `HOST_SERVICE_VERIFY_LIMITS` (approval ≤ 16 KiB; 20 verifies per second per service, after
    which the answer is `malformed`).
  - API report, changeset.
- `renderSigningText(template, scope, locale)` (SDK, pure). It escapes values, cuts each value at
  120 characters, joins arrays with 、 or ", ", and treats an unknown field as an error.
- Test (Create): `packages/plugin-sdk/test/permissions-signing-texts.test.ts`,
  `packages/plugin-sdk/test/device-service-verify-frames.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `signingTexts over 16 refused`.
  - `renderSigningText escapes, cuts and refuses unknown fields`.
  - `verify request and answer frames parse strictly`.
  - `request envelope with approvals round-trips`.
- [ ] **Steps 2–5:** run (FAIL), implement, `pnpm gen:sdk-api`, run (PASS), commit
  `feat(plugin-sdk): signature surface for host services`.

### Task 8b: Extension surface for signatures, kernel half (core, kernel)

**Review: independent.** After Tasks 3 and 5.

**Files:**
- Modify:
  - `packages/kernel/src/device-access/device-access.service.ts`: the methods of 8a. They pass
    `approvals` through to the provider unchanged.
  - Create `packages/kernel/src/device-access/signature-asks.ts`: `requestSignature` raises an
    approval of kind `signature` in the conversation and waits in `Waits`; an unknown template
    field throws `invalid_request`. Scope variables `$project` and `$conversationId` are
    substituted before signing.
  - `packages/kernel/src/extensions/permission-view.ts` and `review-hash.ts`: the signing texts are
    rows of the reviewed display, so a changed text changes `reviewHash`.
  - The `conversations/external/**` start and answer paths (`external-conversations.service.ts`,
    `external-calls.ts`): render the option's text, sign, and pass `approval`.
- Test (Create): `packages/kernel/test/device-access/signature-asks.test.ts`,
  `packages/kernel/test/conversations/external-signing.test.ts`,
  `packages/kernel/test/extensions/review-hash-signing-texts.unit.test.ts` (joins
  `unit-tests.json`)

- [ ] **Step 1: Write the failing tests.**
  - `requestSignature raises a signature ask and resolves with the approval`.
  - `declined → approval_denied`.
  - `no keys → signature_unavailable`.
  - `$project substituted`.
  - `answer with signing option passes approval to the target`.
  - `changed signing text changes reviewHash`.
- [ ] **Steps 2–5:** run (FAIL), implement, run (PASS), commit
  `feat(kernel): signatures for host services (plugin scopes, host-call)`.

### Task 9: Machine verify op for host services (core, `packages/device`)

**Review: independent.**

**Files:**
- Modify:
  - `packages/device/src/services/host-events.ts`: the socket is one-way today (it reads frames
    with `parseServiceEventFrame`, ~:561). Add the answer path: a `verify` request frame is
    answered with a `verified` frame on the same connection.
  - `services/supervisor.ts`: the request envelope to a host service carries `approvals`, followed
    by the body.
  - `services/ops.ts`: `service.request` and `service.ensure` carry `approvals`.
- `result` follows spec §6.10. `service` must equal the socket owner's id. A `call` nonce is spent
  here through Task 4's replay store, a revocation refuses, and a delegation answers its
  `serviceScopes[service]` as `scope`.
- `packages/testing`: `fakeHostVerifySocket` for plugin tests (changeset for testing).
- Test: `packages/device/test/host-verify.test.ts` (Create)

- [ ] **Step 1: Write the failing tests.**
  - `verify returns scope for a valid host-call`.
  - `verify refuses another service's statement`.
  - `second verify of a call statement is replayed`.
  - `delegation scope for this service returned`.
  - `approvals reach the service envelope unchanged`.
  - `more than 20 verifies per second answer malformed`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): host services can have signed statements verified`.

### Task 10: `device-local` carries approvals, signed ops and protocol 8 (plugins)

**Review: independent** (strict relay of a trust-boundary protocol).

Baseline: `device-local` 0.1.0-rc.29 already relays the host-consent reason `pending` and keeps an
unknown reason on the wire with generic guidance (`consentFailure`, `src/frames.ts` ~:272). That
stays: `consentFailure` keeps dropping the digest.

**Files:** `plugins/device-local/src/provider.ts` (`rules.approvals` unchanged on the wire;
`ensureService` / `serviceRequest` pass `approvals`; `deliverSigned` sends the `signed` operation
and returns its result), `src/hello.ts` (strict parsing of `keys` and `keysRevision`, protocol 8),
`src/frames.ts` (the `approval_signature_invalid` head passed through unchanged as a scope denial;
the `keys` and `signature.refused` events → `ctx.devices.reportChanged` plus the audit hook).
Tests in `test/provider.test.ts`, `test/hello.test.ts`, `test/services.test.ts`.

- [ ] **Step 1: Write the failing tests.**
  - `approvals forwarded to the machine`.
  - `machine refusal head reaches the kernel unchanged`.
  - `signed op acknowledged only after the machine's answer`.
  - `hello with an unknown keys field refused`.
  - `pending consent refusal still relayed with its prompt rules`.
- [ ] **Steps 2–5:** run (FAIL), implement, run (PASS), commit
  `feat(device-local): forward signed approvals and signed ops (protocol 8)`.
- [ ] **Release** `device-local` before any `@capybara-hq/device` release that speaks protocol 8.

### Task 11: `local-agents` enforces signed modes and answers (plugins)

**Review: independent** (it closes §5.5 inside the daemon).

Baseline: `local-agents` 0.1.0-rc.7 shows a text per consent reason (plugins#510, `src/page.ts`
`consentStep` ~:177). Core #1896 adds `pending` to
`DeviceConsentRefusalReason` and forwards the consent `details` to extensions on
`host_consent_missing`; this task depends on it being merged.

**Files (plugins repo, `plugins/local-agents`):**
- Modify:
  - `src/index.ts`: manifest `signingTexts`.
    - `start-mode`: "Start {agent} in {mode} mode in {root}" / 「在 {root} 以 {mode} 模式启动 {agent}」.
    - `allow-request`: "Allow {agent} to {action}" / 「允许 {agent}：{action}」.
    - `delegate-agents`: "Let Capybara agents start {agent} in {modes} mode in {roots} until
      {expires}. In this mode the session acts with your full power on this computer inside those
      directories." / 「到 {expires} 之前，允许 Capybara 智能体在 {roots} 以 {modes} 模式启动 {agent}。这个模式下，会话在这些目录里拥有你在这台电脑上的全部权限。」
  - `src/target.ts`: the modes that ask nothing (`bypassPermissions`, `full-access`, `yolo`)
    carry `signing: { scope: { modes: [mode], roots: ["$project"], initiators: ["person"] },
    text: "start-mode" }`; an `external_request`'s allow options carry
    `signing: { scope: { requestId, optionId, conversationId: "$conversationId" }, text:
    "allow-request" }`. `start` and `answer` pass `approval` in `hostRequest({ approvals })`.
  - `src/page.ts`: the consent step reads the forwarded `details` (reason incl. `pending`, and
    `signingRequestId`); for the reasons of ruling 3 with a `signingRequestId` it adds "Allow on
    this computer" linking to the device page; `never`, `full` and `unreadable` keep their
    machine-only texts.
  - `daemon/main.ts` (`parseRequest` ~:67): read the envelope approvals.
  - New `daemon/verify.ts`: talks to the event socket.
  - `daemon/sessions.ts`:
    - `startOnce` (~:324): a mode that asks nothing needs a valid `host-call` or delegation whose
      scope lists that mode, the initiator and a root containing the cwd;
    - `answer` (~:420): an allow on a machine with keys needs a valid `host-call` whose scope names
      this request and option;
    - deny needs nothing.
  - A refused start shows "This mode needs your signature" through the existing turn failure path.
- Out of scope: agent and automation initiators (peers, local agents plan 4). Phase 2 provides
  `requestSignature` and delegations with `serviceScopes`, which plan 4 uses.
- Test: `test/daemon/verify.test.ts` (Create), `test/target.test.ts`, `test/page.test.ts`, using
  `fakeHostVerifySocket` from `@capybara-hq/testing` (Task 9).

- [ ] **Step 1: Write the failing tests.**
  - `bypass start without signature refused`.
  - `bypass start with signed host-call for that root runs`.
  - `allow answer unsigned refused on keyed machine`.
  - `deny answer needs no signature`.
  - `signature for another request refused`.
  - `pending refusal with a signing request offers Allow on this computer`.
  - `never refusal offers no remote allow`.
- [ ] **Steps 2–5:** run (FAIL), implement, run (PASS), commit
  `feat(local-agents): signed modes, permission answers and remote consent`.

### Task 12: Mobile app key (clients, optional in this phase)

The spec allows passkeys first. This task ships when the app team takes it, and is not a phase 2
gate.

- Kernel enrollment is deferred to Task 12. There is no kernel producer yet for the `key-add`
  statement signed by an existing passkey (approve on the web), with the app showing its own
  locally computed fingerprint.
- App: generate a P-256 key in the Secure Enclave or Keystore, unlocked by biometrics. Sign
  `statementDigest` for signing requests, which arrive through push and the app's approval view,
  including machine-consent requests.
- Test: the clients repo's own unit tests, plus a kernel test `app key assertion verifies` in
  Task 3's file, already covered by `fake-authenticator`'s app key.

### Task 13: Train, live acceptance, AGENTS.md device-access line

- [ ] Train order:
  1. Core version PR publishing `@capybara-hq/plugin-sdk` and `@capybara-hq/testing`;
     `@capybara-hq/device` stays unreleased (its changeset waits) until step 3.
  2. Plugins: bump the SDK (one pnpm override), Task 10, release `device-local`; then Task 11 and
     the plugins version PR.
  3. Core pin bump (`bootstrap.json`), then the `@capybara-hq/device` release and the images.
  Every machine logs in again (protocol 8), which enrolls a key.
- [ ] AGENTS.md "Device access" line, edited exactly as the spec's "AGENTS.md rules touched" says
  ("Edit after phase 2"). Update the writing-device-providers skill's device-access rule text in
  the same PR. `check:agent-docs-budget` must still pass.
- [ ] Live acceptance (real Mac, real Linux, Safari and Chrome passkeys):
  1. Log in and enroll a passkey; the fingerprints match on the machine and the web.
  2. An outside-sandbox command asks, the passkey prompt signs, and it runs. The same statement
     replayed by hand is refused as `replayed`. The same command with a changed `env` is refused.
  3. Turn on Full access: the delegation dialog offers the narrower option first. Automatic
     approvals work inside it and ask outside it.
  4. Revoke the delegation on the device page: the running command is killed.
  5. A private host is remembered with a signature. Edit `device_private_hosts.signature` in the
     DB: the machine refuses it.
  6. A widening ask from Lark or Slack shows the sign link.
  7. local-agents: a yolo start signs. An unsigned allow, injected through a forged
     `hostRequest`, is refused by the daemon.
  8. Away from the Mac, answer a first host-service start from the phone or the browser ("Allow on
     this computer"); with host services off, one signature turns them on and starts the service.
  9. Replay a machine consent after `capybara-device outside-sandbox off`: refused.
  10. `logout`, then `login` again: old delegations are gone, `status` shows only the new keys.
