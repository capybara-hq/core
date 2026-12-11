# Device model simplification, phase 2: signed approvals

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development with
> `ai-native-delivery` (waves below). Steps use checkbox (`- [ ]`) syntax.

**Goal:** A compromised deployment cannot widen what a person's computer does. Every widening
approval on a device with an owner is signed by the person's own key, and the machine checks the
signature. Automatic approvals act only inside a delegation the person signed. Running host
services can have signed statements verified too, with plugin-defined scopes (spec §6.10).

**Architecture:**
- **One verifier.** `verifySignedApproval` lives in the SDK and uses WebCrypto only, so the same
  code runs on the machine, in the kernel's fail-fast check, and later in every `owner` provider.
- **Signing keys.**
  - Passkeys are registered on the device-link page. The kernel verifies a registration with
    `@simplewebauthn/server`, then hands the public keys to the machine with the link result.
  - The machine pins the keys in `keys.json` (trust on first use).
- **What the kernel does.** It builds each statement, gives the web a `signingRequest`, stores
  the assertion with the approval, checks it, and sends it with the operation in
  `OperationRules.approvals`.
- **What the machine does.** It verifies each widening part, keeps a replay cache for `call`
  statements, and applies revocations, which the kernel sends as owed operations.

**Tech Stack:** TypeScript, WebCrypto (`crypto.subtle`), `@simplewebauthn/server` (kernel
registration only), NestJS / Kysely / outbox, Next web (`navigator.credentials`), `capybara-device`,
plugins (`device-local`, `local-agents`), clients (optional app key).

**Spec:** `docs/superpowers/specs/2026-12-06-device-model-simplification-design.md` §5.3, §5.4
(statement with `lifetime`), §5.5, §6.1, §6.2 (signing, keys, delegations), §6.3, §6.7, §6.8,
§6.9, §6.10, §8 phase 2. Overview constraints apply: [overview](2026-12-11-device-model-simplification.md).
Phase 1 must be merged.

## Global Constraints (phase 2 specifics)

- **Lifetimes.**
  - `call`: 15 min, used once.
  - `conversation` (directories): 24 h.
  - `device` (private hosts): until revoked.
  - Delegations: at most 24 h for a conversation and 30 days for an automation.
  - Clock skew allowance: 2 min (designer's call). The machine refuses an `issuedAt` more than
    2 min in the future.
- **WebAuthn checks.**
  - Assertions: `rpIdHash` = SHA-256(rpId); `clientDataJSON.type = "webauthn.get"`;
    `clientDataJSON.origin = origin`; `clientDataJSON.challenge` = base64url(statement digest);
    the UV flag set; `signCount` not backwards when non-zero.
  - Algorithms: ES256, RS256 and EdDSA. The app key is ECDSA P-256 over the digest.
  - `origin` is `http.publicUrl`. `rpId` is its host.
- **Canonical JSON** is the SDK's `sortedJson`. No floats appear in statements: every number is an
  integer, and a float throws. The digest is SHA-256 of the UTF-8 bytes.
- **Which crossings need a signature**, on a device with an owner and enrolled keys:
  `outside-sandbox`, `private-host`, `directory`, `host-service` starts and `host-call`. Asks that
  do not widen stay unsigned, IM included.
- **Device without enrolled keys** (an owner device before enrollment): every widening crossing is
  refused with `signature_unavailable`. The text is "Connect a signing key: run capybara-device
  keys add on the computer." There is no server-trusted fallback. That is what phase 2 deletes.
- **Error codes** (kernel `errors.ts` and the SDK `DeviceAccessErrorCode`):
  - `approval_signature_invalid`;
  - `signature_unavailable`;
  - `delegation_required`, used internally when an automatic approval falls back to the person.
- **Verify reasons** (§6.10): `bad_signature | unknown_key | wrong_device | wrong_service |
  expired | not_yet_valid | replayed | revoked | malformed`.
- **`device` dependencies.** It may add no dependency beyond `plugin-sdk` and
  `@anthropic-ai/sandbox-runtime`. The verifier is in the SDK, so `check:deps` stays unchanged.

## Decided after planning

- **Project directories are signed (maintainer, 2026-12-11).** From phase 2, adding a project on
  a device with an owner signs a `directory` statement with `lifetime: device`. The statement is
  revoked when the project is removed. Task 5 step 3b is in scope.
- **Machine consent can be answered remotely by a signed statement (maintainer, 2026-12-12).** See
  spec §5.4, "Machine consent from a signed statement". The tasks it touches:
  - **Task 1:** the kind `machine-consent` and its subject shapes.
  - **Task 3:** the kernel builds it from a refused operation's `details.prompt` and sends it as an
    owed operation. Audit `device.machine_consent_signed`.
  - **Task 4:** the machine verifies and records it with the key's name and fingerprint, drops the
    queued prompt, and never overrides `never`. Tests:
    - `signed machine consent turns the switch on`;
    - `signed machine consent does not override never`;
    - `machine consent for an old digest does not approve the new one`.
  - **Task 7:** the "Allow on this computer" card, offered only with enrolled keys, with the
    machine dialog's text.
  - **Task 13:** a live acceptance step: away from the Mac, answer a first start from the phone or
    the browser.

## Review Focus

1. **A replayed or reused `call` approval.** A captured outside-sandbox statement is sent again
   within 15 min. The machine refuses it as `replayed`. (Task 4 test `call nonce is spent once`.)
2. **A delegation used outside its roots.** A Full-access delegation with directory root
   `~/src/app` admits `~/src/other`. It must ask the person instead, and the machine must refuse a
   forged admission. (Task 6 test `outside delegation roots becomes a person ask`; Task 4 test
   `delegation roots enforced`.)
3. **An approval from an IM card on an owner device.** The card offers a link to sign and never an
   unsigned allow. (Task 5 test `IM widening ask links to sign`.)
4. **A key removed on another client.** The delegations that key signed stop working on the
   machine at once, and a running command under them is killed. (Task 4 test
   `key removal revokes its delegations`; Task 6 container test.)
5. **A host service verifying another service's statement.** The machine answers `wrong_service`.
   (Task 9 test `verify refuses another service's statement`.)

---

## Waves

| Wave | Tasks | Notes |
|---|---|---|
| A | 1, 2 | SDK verifier and the migration. Reviewed alone. |
| B | 3, 4, 8 | Kernel keys and signing routes, machine keys and verification, the extension surface (SDK side). Disjoint packages. |
| C | 5, 6, 9 | Kernel enforcement and delegations; machine verify op. 5 and 6 are reviewed alone. |
| D | 7 | Web. |
| E | 10, 11, 12 | Plugins after the core train; clients optional. |
| F | 13 | Train, live acceptance, AGENTS.md device-access line. |

---

### Task 1: Signed statements and `verifySignedApproval` (core, SDK)

**Review: independent, alone.**

**Files:**
- Create: `packages/plugin-sdk/src/signed-approval.ts`, `packages/plugin-sdk/src/webauthn-verify.ts`
- Create: `packages/plugin-sdk/test/fixtures/signed-approval-vectors.json` (generated by the test
  helper below; checked in)
- Modify: `packages/plugin-sdk/src/device-rules.ts` (`OperationRules.approvals?:
  SignedApproval[]`), `index.ts`, API report, `.changeset/signed-approvals-sdk.md`
- Test: `packages/plugin-sdk/test/signed-approval.test.ts`, `packages/plugin-sdk/test/webauthn-verify.test.ts`
- Create: `packages/testing/src/fake-authenticator.ts` (a software passkey and app key for tests,
  exported from `@capybara-hq/testing`; changeset for testing)

**Interfaces:**
- Produces the types:
  - `type ApprovalKind = "outside-sandbox" | "private-host" | "directory" | "host-service" |
    "host-call" | "delegation" | "key-add" | "key-remove"`.
  - `type Lifetime = "call" | "conversation" | "device"`.
  - `interface SignedStatement { v: 1; origin: string; orgId: string; deviceId: string; kind:
    ApprovalKind; subject: string; lifetime: Lifetime; service?: string; scope?: JsonValue; text?:
    { zh: string; en: string }; conversationId?: string; toolCallId?: string; issuedAt: number;
    expiresAt: number; nonce: string }`. Times are epoch milliseconds. The nonce is 16 random bytes
    in base64url.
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
- Produces the functions:
  - `canonicalStatement(s): string`, which throws on floats and on unknown fields.
  - `statementDigest(s): Promise<Uint8Array>`.
  - `scopeIssue(scope): string | null`: canonical, at most 4096 bytes, no floats.
  - `keyFingerprint(spki): Promise<string>`: the first 8 bytes of SHA-256, as 4 groups of 4 hex
    characters.
  - `LIFETIME_MS = { call: 900_000, conversation: 86_400_000 }`,
    `DELEGATION_MAX_MS = { conversation: 86_400_000, task: 2_592_000_000 }`, `CLOCK_SKEW_MS = 120_000`.
  - `verifySignedApproval(a, opts: { keys: PinnedKey[]; origin: string; rpId: string; deviceId:
    string; now: number; expect?: ExpectedSubject; service?: string }): Promise<VerifyResult>`.
    - `VerifyResult` is either `{ valid: true; keyId; clientName; newSignCount }` or
      `{ valid: false; reason }`.
    - `ExpectedSubject = { kind; subject?; lifetime? }`.
    - It checks the replay cache only through an injected `seen(nonce): boolean`, which callers
      own.
  - `delegationAdmits(body, request: { kind; path?; host?; service? }, now): boolean`. A path must
    lie inside a delegation root after normalization; there is no prefix trick (`/a/b` does not
    cover `/a/bc`).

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
    - `float in scope → malformed`.
  - `RS256 and EdDSA keys verify`.
  - `app key ECDSA over digest verifies`.
  - `delegationAdmits refuses /a/bc for root /a/b`.
  - `vectors file round-trips`: the checked-in vectors keep verifying, so a format change shows.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/plugin-sdk/test/signed-approval.test.ts
  packages/plugin-sdk/test/webauthn-verify.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** ES256 signatures arrive DER-encoded: convert them to raw r‖s for
  WebCrypto. No dependencies.
- [ ] **Step 4: Run** the tests and `pnpm gen:sdk-api`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugin-sdk): signed approvals and a WebCrypto verifier`.

### Task 2: Migration for signing keys, delegations and approval signatures (core, kernel)

**Review: independent** (migration, RLS).

**Files:** `packages/kernel/src/migrations/0261_signed_approvals.sql`, `db/kernel-schema.ts`, test
`packages/kernel/test/migrations/0261.test.ts`

**Interfaces:**
- `account_signing_keys`:
  - columns `(key_id text pk, org_id uuid not null, account_id uuid not null, kind text check in
    ('webauthn','app'), alg integer not null, public_key_spki text not null, credential_id text
    null, client_name text not null, sign_count bigint not null default 0, created_at, revoked_at)`;
  - index `(account_id) where revoked_at is null`.
- `device_delegations`:
  - columns `(id uuid pk, org_id, device_id references devices on delete cascade, account_id,
    conversation_id uuid null, task_id uuid null, statement jsonb not null, signature jsonb not
    null, expires_at timestamptz not null, revoked_at, created_at)`;
  - check: exactly one of conversation or task.
- `approvals.signature jsonb null`.
- `device_private_hosts.signature` already exists (phase 1).
- `device_machines.pinned_keys jsonb null`, mirroring the machine's report:
  `[{ keyId, fingerprint }]`.
- RLS forced on both new tables in this file.

- [ ] **Step 1: Write the failing tests.**
  - `forced RLS on both`.
  - `delegation needs exactly one of conversation or task`.
  - `cross-org invisible`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Write the SQL.**
- [ ] **Step 4: Run** plus `pnpm check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel): tables for signing keys, delegations and approval signatures`.

### Task 3: Kernel keys, enrollment and signing routes (core, kernel)

**Review: independent.**

**Files:**
- Create: `packages/kernel/src/signing/signing.module.ts`, `signing/signing-keys.service.ts`,
  `signing/signing-requests.service.ts`, `signing/signing.controller.ts`, `signing/dto.ts`
- Modify:
  - `dial-in/auth.service.ts`: the link result carries `keys: PinnedKey[]`, the person's live keys
    chosen on the link page.
  - `dial-in/machines.ts`: `recordConnect` stores `pinned_keys` from the hello.
  - `errors.ts`: the new codes.
  - `roles/api.module.ts`.
- Add dependency: `@simplewebauthn/server` to `packages/kernel/package.json`.
- Routes, all `@OrgAction`, human only (`HUMAN_ONLY`), no Platform tool. Signing is a human
  security consent, so the Platform parity exclusion carries that reason.
  - `POST /api/v1/orgs/:org/signing-keys/registration-options` returns WebAuthn creation options,
    `rp.id` = the host of `http.publicUrl`, `userVerification: "required"`.
  - `POST …/signing-keys` verifies the registration and stores the key. It audits
    `device.key_enrolled` with `{ keyId, clientName, fingerprint }`.
  - `GET …/signing-keys`, and `DELETE …/signing-keys/:keyId`. The delete needs a signed
    `key-remove` statement for each device that pinned the key; the kernel relays it (Task 5).
  - `POST …/signing-requests/:id/assertion` accepts a `SignedApproval`. The kernel verifies it
    fail-fast with the SDK verifier against `account_signing_keys` joined with the device's
    `pinned_keys`, updates `sign_count`, and resolves the waiting approval.
- `SigningRequests.create({ orgId, accountId, deviceId, statement }) → { id, statement, challenge,
  allowCredentials }`. Rows live in Redis with TTL = `expiresAt` (no PG: a request is short-lived
  and is recreated on retry).

- [ ] **Step 1: Write the failing tests** (`packages/kernel/test/signing/signing.http.test.ts`, using
  `fake-authenticator`):
  - `registration stores key and audits`.
  - `assertion with wrong origin is refused approval_signature_invalid and audited
    device.signature_refused`.
  - `assertion for a key the device did not pin is refused`.
  - `sign count stored`.
  - `link result carries chosen keys`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS. Run `pnpm check:platform-ops` to confirm the exclusions are
  listed with their reason.
- [ ] **Step 5: Commit** `feat(kernel): signing keys, enrollment and signing requests`.

### Task 4: Machine keys and verification (core, `packages/device`)

**Review: independent, alone.**

**Files:**
- Create: `packages/device/src/keys/key-store.ts`, `keys/replay-cache.ts`, `keys/revocations.ts`,
  `commands/keys.ts`
- Modify:
  - `commands/login.ts`: pin the link result's keys and print each `clientName` and fingerprint.
  - `server-ops.ts`: verify every widening part before acting.
  - `staged-device.ts`: the hello carries `keys: [{ keyId, fingerprint }]`.
  - `staged-session.ts`: handle the `revocations` and `key.add` / `key.remove` ops.
  - `args.ts`, `commands/status.ts`.
- Test: `packages/device/test/keys.test.ts`, `verify-ops.test.ts`, `revocations.test.ts`

**Interfaces:**
- Consumes: `verifySignedApproval`, `delegationAdmits`, `PinnedKey` (Task 1).
- Produces:
  - `connections/<deviceId>/keys.json` (0600): `{ version: 1, keys: PinnedKey[] }`.
  - `replay.json`: spent `call` nonces with their `expiresAt`, pruned on write; at most 10 000
    entries, the oldest-expiring dropped first. A full cache refuses new `call` statements with
    `replayed` rather than forget a live nonce.
  - `revoked.json`: revoked statement digests with their expiry. A `device`-lifetime entry is kept
    until `logout`.
  - `admitWidening(op, rules, now) → { ok: true } | { ok: false, reason }`. It runs these checks:
    - each `writeRoots` entry beyond the base (the device workspace, which is also free mode's
      root, and temp) needs one of: a `directory` approval (lifetime `conversation`), a project's
      `directory` approval (lifetime `device`, Task 5 step 3b), or a delegation admitting it;
    - each `privateHosts` entry needs a `private-host` approval or a delegation;
    - `outsideSandbox` needs an `outside-sandbox` approval whose subject equals
      `sha256(sortedJson({ command, cwd }))`, or a delegation with that kind;
    - a host-service start needs a `host-service` approval (subject = files digest, `service` =
      id) or a delegation listing the service.
  - A refusal answers `approval_signature_invalid { reason }`, logs to `commands.log`, and sends a
    `signature.refused` event the kernel audits.
  - `keys list` (names and fingerprints).
  - `keys add` runs the link flow again and pins the result. That is the recovery path when all
    keys are lost.
  - `keys remove <fingerprint>` unpins locally and revokes the delegations that key signed.
  - Op `key.add` / `key.remove` carries a statement signed by an already pinned key. It is
    verified, then applied.
  - Op `revocations { digests[] }` is acknowledged after the write.

- [ ] **Step 1: Write the failing tests.**
  - `call nonce is spent once`.
  - `delegation roots enforced`.
  - `unsigned approved directory refused`.
  - `free-mode home needs no signature`.
  - `key removal revokes its delegations`.
  - `key.add signed by a pinned key pins; signed by an unknown key refused`.
  - `revoked private host refused at the next exec`.
  - `replay cache full refuses rather than forgets`.
  - `login pins keys and prints fingerprints`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/keys.test.ts
  packages/device/test/verify-ops.test.ts packages/device/test/revocations.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): pinned keys, signature checks and revocations on the machine`.

### Task 5: Kernel enforcement: widening crossings carry signatures (core, kernel)

**Review: independent, alone.**

**Files:**
- Modify:
  - `tools/approvals.service.ts`: an approval card for a widening crossing on an owner device
    creates a signing request. Approve resolves only with a verified assertion. Each kind writes
    its signature to its own place: `approvals.signature`, `device_private_hosts.signature`,
    `conversation_device_directories` via a new `signature jsonb` column in `0261`.
  - `sandbox/operation-rules.ts`: `forOperation` attaches `approvals` (the signed statements
    covering each widening part) and the delegation (Task 6).
  - `tools/pipeline.ts`: an outside-sandbox call builds its statement subject from
    `{ command, cwd }`.
  - `sandbox/review/permission-candidate.ts`: `approverForCrossing` :246. An automatic approval
    of a widening crossing on an owner device without a covering delegation becomes a person's
    ask (`delegation_required`).
  - `device-access/host-services.ts`: a host start needs a signed `host-service` approval or a
    delegation. A page action without either answers `signature_required` to the extension, and
    the extension raises its own signing step through `conversation-target` signing (Task 8).
  - Channel cards (`channels/**`, the card spec's approval rendering): on an owner device, a
    widening ask renders a "Sign in Capybara" link to the conversation's approval instead of
    Allow buttons.
  - Revocations (private host, delegation, key removal) each owe a `device-revocations` outbox
    job in the revoking transaction. The machine acknowledges; the job retries until then.
  - Audit: `device.approval_signed`, `device.signature_refused` (also from the machine's
    `signature.refused` event), `device.private_host_granted` / `device.private_host_revoked`
    with `signed: true`.
- 3b: adding a project on an owner device signs a `directory`
  statement (`lifetime: device`). Removing the project owes its revocation.
- Test: `packages/kernel/test/tools/signed-approvals.test.ts` (integration),
  `test/channels/im-sign-link.test.ts`, `test/sandbox/signed-revocations.container.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `approve without assertion is refused on an owner device`.
  - `approved private host stores the signature and the next operation carries it`.
  - `review model approval without delegation becomes a person ask`.
  - `IM widening ask links to sign`.
  - `non-widening IM ask stays answerable`.
  - `device without keys refuses widening with signature_unavailable`.
  - container: `revocation on replica A reaches the machine through replica B's job`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(kernel)!: widening approvals on devices with an owner are signed`.

### Task 6: Delegations for Full access, Approve for me and automations (core, kernel)

**Review: independent, alone.**

**Files:**
- Create: `packages/kernel/src/signing/delegations.service.ts` (`Delegations`: create from a
  signed statement, live for a request, revoke)
- Modify:
  - `conversations/permission-profiles.service.ts`: `setLocked` :197. Switching to Full access or
    Approve for me on an owner device creates a signing request for a conversation delegation (24 h
    max). The switch applies only after the assertion arrives. No delegation, no switch, and the
    error is `delegation_required`.
  - `automations/automations.service.ts`: enabling an automation bound to an owner device signs a
    task delegation (30 days max). An expired delegation pauses the automation's widening steps:
    they ask in the automation's conversation and notify by inbox and push, as the spec says.
  - `sandbox/review/permission-candidate.ts`: an automatic grant is admitted only when
    `delegationAdmits`.
  - `sandbox/operation-rules.ts`: attach the delegation.
  - Revoke route `DELETE /orgs/:org/devices/:id/delegations/:delegationId`. It owes the
    revocation and kills the device's commands holding it (all the device's runs in phase 2, as in
    phase 1's private-host revoke).
- Delegation dialog content (kernel-provided `text`, rendered by the web):
  - It lists kinds, roots, hosts, services and the expiry in plain words.
  - It always offers the narrower delegation without `outside-sandbox` first.
  - With `outside-sandbox`: 「开启后，到 {time} 之前，Capybara 可以不经询问在这台电脑的沙箱外运行命令。」 / "While
    this is on, Capybara can run commands outside the sandbox on this computer without asking you,
    until {time}."
- Audit: `device.delegation_signed` / `device.delegation_revoked`.
- Test: `packages/kernel/test/signing/delegations.test.ts`,
  `test/signing/delegation-revoke.container.test.ts`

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

### Task 7: Web signing, enrollment, keys and delegations UI (core, web + design)

**Files:**
- Create: `apps/web/src/lib/signing.ts` (`createPasskey(options)`,
  `signStatement(request) → SignedApproval` via `navigator.credentials.get`; base64url helpers),
  `packages/design/src/conversation/SigningPrompt.tsx` (one component for every signing step:
  the statement's plain text, the signer state, errors)
- Modify:
  - `apps/web/src/app/(auth)/devices/link/view.tsx`: register or select passkeys, and show their
    fingerprints.
  - `apps/web/src/components/ApprovalCard.tsx`: approve on a widening card runs `signStatement`.
  - `apps/web/src/components/conversation/PermissionPicker.tsx`: the delegation dialog.
  - The automations enable flow (`apps/web/src/app/(app)/automations/**`).
  - `apps/web/src/components/DeviceApprovalsSection.tsx`: enrolled keys with remove (signed), and
    active delegations with revoke.
  - `/dev/ui` catalog entries `signing-prompt-*`; i18n.
- Layout: `SigningPrompt` is a new component, so mockups go to the maintainer first
  (expanded → medium → compact), per the layout rule, before the implementation PR.
- Test: `apps/web/test/signing.test.ts` (a fake `navigator.credentials`), `approval-card.test.tsx`,
  `device-link-page.test.tsx`, `permission-picker.test.tsx`, `device-approvals.test.tsx`

- [ ] **Step 1: Write the failing tests.**
  - `widening approve signs and posts assertion`.
  - `cancelled passkey prompt leaves the card pending`.
  - `link page registers a passkey and lists fingerprints`.
  - `full access asks for delegation and offers narrower first`.
  - `key remove signs a key-remove statement`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** (after the mockups are approved).
- [ ] **Step 4: Run.** Expected: PASS. Run `pnpm check:web-ui` and `pnpm check:i18n`.
- [ ] **Step 5: Commit** `feat(web): passkey signing for widening approvals and delegations`.

### Task 8: Extension surface for signatures (§6.10) (core, SDK + kernel)

**Review: independent.**

**Files:**
- Modify:
  - `packages/plugin-sdk/src/ctx.ts`:
    - `hostRequest(at, { service, body, timeoutMs, ifRunning?, approvals?: SignedApproval[] })`;
    - `ensureHostService(at, spec, { approvals? })`;
    - new `requestSignature(at: DeviceToolScope, { service, kind: "host-call" | "delegation",
      scope, text, expiresInMs? }): Promise<SignedApproval>`;
    - new `delegations(at, { service }): Promise<SignedApproval[]>`;
    - error codes `signature_unavailable`, `approval_denied`.
  - `packages/plugin-sdk/src/permissions.ts`: :659–671 accepts `deviceAccess.signingTexts: Record<string,
    { zh: string; en: string }>`, at most 16 entries and 300 characters each, with `{field}`
    placeholders.
  - `packages/plugin-sdk/src/permission-declarations.ts`.
  - `packages/plugin-sdk/src/conversation-target.ts`: `TargetOption.signing?: { scope: JsonValue;
    text: string }`; `start` and `answer` gain `approval?: SignedApproval`.
  - `packages/kernel/src/device-access/device-access.service.ts`: the methods above. They pass
    `approvals` through to the provider unchanged.
  - `packages/kernel/src/device-access/signature-asks.ts` (new): `requestSignature` raises an
    approval of kind `signature` in the conversation and waits in `Waits`.
  - `packages/kernel/src/extensions/permission-view.ts` and `review-hash.ts`: the signing texts are
    rows of the reviewed display, so a changed text changes `reviewHash`.
  - The `conversations/external/**` start and answer paths: render the option's text, sign, and
    pass `approval`.
- Text rendering: `renderSigningText(template, scope, locale)`. It escapes values, cuts each value
  at 120 characters, joins arrays with 、 or ", ", and treats an unknown field as an error at
  render time, so `requestSignature` throws `invalid_request`. Scope variables `$project` and
  `$conversationId` are substituted before signing.
- Test: `packages/plugin-sdk/test/permissions-signing-texts.test.ts`,
  `packages/kernel/test/device-access/signature-asks.test.ts`,
  `packages/kernel/test/conversations/external-signing.test.ts`,
  `packages/kernel/test/extensions/review-hash-signing-texts.unit.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `signingTexts over 16 refused`.
  - `requestSignature raises a signature ask and resolves with the approval`.
  - `declined → approval_denied`.
  - `no keys → signature_unavailable`.
  - `$project substituted`.
  - `answer with signing option passes approval to the target`.
  - `changed signing text changes reviewHash`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Run `pnpm gen:sdk-api`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: signatures for host services (verify, plugin scopes, host-call)`.

### Task 9: Machine verify op for host services (core, `packages/device`)

**Review: independent.**

**Files:**
- Modify:
  - `packages/device/src/services/host-events.ts`: the event socket accepts
    `{ op: "verify", id, approval }` and answers `{ op: "verified", id, result }`.
  - `services/supervisor.ts`: the request envelope to a host service becomes
    `{ kind: "request", approvals?: SignedApproval[] }` followed by the body.
  - `services/ops.ts`: `service.request` and `service.ensure` carry `approvals`.
  - `packages/plugin-sdk/src/device-service.ts`: document the verify frames and the envelope;
    `HOST_SERVICE_VERIFY_LIMITS` (approval ≤ 16 KiB; 20 verifies per second per service, after
    which the answer is `malformed`).
- `result` follows spec §6.10. `service` must equal the socket owner's id. A `call` nonce is spent
  here, a revocation refuses, and a delegation answers its `serviceScopes[service]` as `scope`.
- Test: `packages/device/test/host-verify.test.ts`

- [ ] **Step 1: Write the failing tests.**
  - `verify returns scope for a valid host-call`.
  - `verify refuses another service's statement`.
  - `second verify of a call statement is replayed`.
  - `delegation scope for this service returned`.
  - `approvals reach the service envelope unchanged`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): host services can have signed statements verified`.

### Task 10: `device-local` carries approvals and revocations (plugins)

**Files:** `plugins/device-local/src/provider.ts` (`rules.approvals` unchanged on the wire;
`ensureService` / `serviceRequest` pass `approvals`), `src/frames.ts`
(`approval_signature_invalid` → the SDK error with its reason), `src/hello.ts` (pinned key report,
`signature.refused` event → `ctx.devices.reportChanged` plus the audit hook), revocation and key
ops forwarded. Test updates in `test/provider.test.ts`, `test/services.test.ts`.

- [ ] **Step 1: Write the failing tests.**
  - `approvals forwarded to the machine`.
  - `machine refusal maps to approval_signature_invalid with reason`.
  - `revocations op acknowledged only after the machine's ack`.
- [ ] **Steps 2–5:** run (FAIL), implement, run (PASS), commit
  `feat(device-local): forward signed approvals and revocations`.

### Task 11: `local-agents` enforces signed modes and answers (plugins)

**Review: independent** (it closes §5.5 inside the daemon).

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
  - `daemon/main.ts` (`parseRequest` :67, `handle` :161): read the envelope approvals.
  - New `daemon/verify.ts`: talks to the event socket.
  - `daemon/sessions.ts`:
    - `startOnce` :324: a mode that asks nothing needs a valid `host-call` or delegation whose
      scope lists that mode, the initiator and a root containing the cwd;
    - `answer` :420: an allow on a machine with keys needs a valid `host-call` whose scope names
      this request and option;
    - deny needs nothing.
  - The page gains no new steps. A refused start shows "This mode needs your signature" through
    the existing turn failure path.
- Out of scope: agent and automation initiators (peers, local agents plan 4). Phase 2 provides
  `requestSignature` and delegations with `serviceScopes`, which plan 4 uses.
- Test: `test/daemon-verify.test.ts`, `test/target-signing.test.ts`, using the device's fake
  verify socket from `@capybara-hq/testing` (add `fakeHostVerifySocket` in Task 9's testing
  change).

- [ ] **Step 1: Write the failing tests.**
  - `bypass start without signature refused`.
  - `bypass start with signed host-call for that root runs`.
  - `allow answer unsigned refused on keyed machine`.
  - `deny answer needs no signature`.
  - `signature for another request refused`.
- [ ] **Steps 2–5:** run (FAIL), implement, run (PASS), commit
  `feat(local-agents): signed modes and permission answers`.

### Task 12: Mobile app key (clients, optional in this phase)

The spec allows passkeys first. This task ships when the app team takes it, and is not a phase 2
gate.

- Kernel side, already in Task 3's design: `kind: "app"` keys are enrolled by a `key-add`
  statement signed by an existing passkey (approve on the web), with the app showing its own
  locally computed fingerprint.
- App: generate a P-256 key in the Secure Enclave or Keystore, unlocked by biometrics. Sign
  `statementDigest` for signing requests, which arrive through push and the app's approval view.
- Test: the clients repo's own unit tests, plus a kernel test `app key assertion verifies` in
  Task 3's file, already covered by `fake-authenticator`'s app key.

### Task 13: Train, live acceptance, AGENTS.md device-access line

- [ ] Core version PR, then the plugins bump (Tasks 10–11), the plugins version PR, and the core
  pin bump. Every machine runs `capybara-device keys add`, or logs in again, to enroll.
- [ ] AGENTS.md "Device access" line, edited exactly as the spec's "AGENTS.md rules touched" says
  ("Edit after phase 2"). Update the writing-device-providers skill's device-access rule text in
  the same PR. `check:agent-docs-budget` must still pass.
- [ ] Live acceptance (real Mac, real Linux, Safari and Chrome passkeys):
  1. Log in and enroll a passkey; the fingerprints match on the machine and the web.
  2. An outside-sandbox command asks, the passkey prompt signs, and it runs. The same statement
     replayed by hand is refused as `replayed`.
  3. Turn on Full access: the delegation dialog offers the narrower option first. Automatic
     approvals work inside it and ask outside it.
  4. Revoke the delegation on the device page: the running command is killed.
  5. A private host is remembered with a signature. Edit `device_private_hosts.signature` in the
     DB: the machine refuses it.
  6. A widening ask from Lark or Slack shows the sign link.
  7. local-agents: a yolo start signs. An unsigned allow, injected through a forged
     `hostRequest`, is refused by the daemon.
