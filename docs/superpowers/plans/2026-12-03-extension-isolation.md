# Extension isolation and durable delivery implementation plan

> **Approval gate.** Execute only after the coordinator and maintainer approve the
> [design](../specs/2026-12-03-extension-isolation-design.md) and this plan.

**Goal.** Admit official extensions in process based on verified release identity, isolate
third-party code, and give extensions durable kernel effects that can follow their own commits.

**Architecture.** Keep the existing extension registry and lifecycle. Resolve per-extension
credentials at the host boundary, gate package execution by verified trust tier, and broker
isolated callbacks with a capability-checked protocol. Use a shared SDK contract for the
extension-local commit handoff and the existing kernel outbox for delivery.

## Global constraints

- Base identity work on [tenancy plan §3–5](2026-12-01-db-roles-tenancy.md). #1251 is merged.
  Confirm §3b's resolver, scope-aware pools and migration sessions plus §3c's migration lint
  before taking over schema ownership. Schedule this work against the official policy releases
  in §4 and enforcement in §5.
- Edit applied migrations only by adding later migration files. Allocate migration numbers
  against freshly fetched main. Use the published SDK and plugin toolchain across repositories.
  Update the SDK API report and include the changeset when publishing the durable surface.
- Keep existing job payloads readable with zero new required fields. Carry receipts,
  scheduling and authority in durable records and the RPC envelope. Use stable BullMQ IDs
  without colons. Remove superseded workers after the fenced conversion.
- No new route is required for this design. If one is added, pair its exported schemas with
  the corresponding Platform operation or record a reasoned exclusion. Reuse the existing
  extension status, audit and dead-letter surfaces. Run `pnpm check:platform-ops` and
  `platform-parity.test.ts` for route, schema or Platform operation changes.
- Update AGENTS.md and the applicable skills in the implementing PR when each rule takes
  effect. Keep cross-tenant, migration, and trust-boundary reviews separate from large
  mechanical changes. Each PR runs `pnpm verify --fast` and affected tests. Register new unit
  and container tests in the portfolio. Run cross-replica coverage in the container project.

## 1. Publish official packages from an approved publisher

**Repo and files.** Plugins `.github/workflows/release.yml`, release workflow tests, marketplace
release metadata and release documentation. Core verifier work in Task 2 can proceed against
captured fixture bundles.

- Require protected main review of code and version PRs by two distinct authorized reviewers.
  Require protected environment approval for the publishing job for the exact main SHA.
  The versioning and dry-run jobs get no publish authority. Restrict the npm trusted publisher
  to the official workflow and environment and retire broad publish tokens. Record the
  package-specific enrollment process for new packages.
- Capture successful verification fixtures from the protected workflow. Record repository and
  owner IDs, workflow identity and ref, issuer, npm package identity, subject digest and publish
  attestation. Identify pinned packages that need a republish before enforcement.
- Verify workflow tests forbid alternate refs and token or environment bypasses. Use an
  authorized dry run and a subsequent planned release to confirm the environment approval
  and evidence. Require review of repository and npm settings as well as workflow YAML.

## 2. Verify publisher proof at every admission path

**Repo and files.** Core `packages/kernel/src/packages/provenance.ts`, extension installs and
bootstrap loaders, catalog import/upgrade and package review types, bootstrap checks and tests.

- Introduce an internal verified publisher result bound to package name/version, SHA-512,
  attestation subject, signed workflow identity and policy version. Verify with a maintained
  Sigstore verifier and trusted npm publish identity. Fetch through existing bounded registry
  networking. Keep the existing static review and compare the review digest and trust proof again
  at confirmation. Audit admission by exact revision.
- Identify trusted official sources in kernel-owned policy. Send extra-manifest, local
  declarations and other marketplace code to isolated admission. Reject a failed protected
  official proof before loading SQL or code. Keep code-free org imports at the existing gate.
  Land verification and fixture checks before switching bootstrap and the trusted loader
  to require verified proof.
- Test correct signed fixtures, tampered bytes/envelopes, wrong repository ID, issuer, workflow,
  ref, version, registry publish identity, absent or unreachable proof, and official-name
  impersonation through alternate imports. Confirm the previous verified upgrade stays live
  when permitted. Run bootstrap checks and fresh application startup with every pinned
  artifact after Task 7 updates the pins.

## 3. Transfer extension database identities

**Repo and files.** Core `packages/kernel/src/extensions` identity/host/migration services,
`packages/kernel/src/db`, role and startup verification, Docker deployment bootstrap and
database tests. Use the tenancy plan's deployed prerequisites and operator workflow.

- Implement individually authenticated `ExtensionDbIdentity.resolve(extensionName)` with
  one-shot provisioning and a restricted credential resolver. Update catalog, config-declared,
  journal and downgrade paths. Keep coordination, migration and scoped runtime connections
  distinct. Reserve an operator-owned outbox contract table in each plugin schema and only narrow
  insert and relay grants for the identities that need them.
- Fence and drain installs, sessions and pools across roles before transfer. Transfer schema,
  owned objects and journal after exact ownership verification. Preserve checksum and digest
  rules. Check pgvector and effective PUBLIC privileges and retire the old shared role
  and sessions. Hold RLS activation to tenancy plan §5.
- Container coverage uses real independent logins and an existing shared-owned schema. Prove
  only the selected schema and journal transfer, both other plugin and kernel data are refused,
  expected pgvector usage succeeds, and pooled scopes work under FORCE RLS. Include failed
  migration, unexpected owner, stale sessions, rotation and resource release. Test sanctioned
  privileges separately from trust-tier checks.

## 4. Ship the durable SDK contract and kernel relay

**Repo and files.** Core `packages/plugin-sdk/src/{ctx,inbox,triggers}.ts` and SDK reports.
Core `packages/kernel/src/ctx`, `infra/outbox`, `automations/events`, `inbox`, migration
and admin outbox tests. Land this on the trusted tier before the isolated runner.

- Define the common durable options as `{ idempotencyKey: string, tx?: ExtensionTransaction }`.
  The `tx` overload takes the live local Kysely extension transaction and returns a staged
  receipt. Omitting `tx` commits in a kernel transaction and preserves trigger/inbox result
  types. Implement `ctx.outbox.add` as a tagged union of own registered queue job with an
  optional absolute `runAt`, and inbox resolution by recipient and post key. Define both
  runtime validation and public SDK type coverage. Update existing direct callers in core
  to supply a key and release the SDK without an old-format overload.
- Add bounded effect preparation, kernel-signed handoff envelopes, independent append on
  the caller's local transaction, worker ingestion and the kernel receipt keyed by extension,
  org, kind and idempotency key. Reserve a kernel migration authorization for Task 6,
  bound to the reviewed Collab revision and migration, with no general actor impersonation
  capability. Reuse trigger cause validation, existing delivery services and outbox
  dead-letter/redrive. Derive a stable destination ID from the scoped key. Guard key reuse
  with a canonical payload hash. Make resolution and delayed post order independent.
- Test direct results, rollback, process loss before and after handoff and kernel commits,
  duplicate replica claims and ack loss, forged or cross-scope envelope, missing or revoked
  permission, expired cause at preparation versus delayed delivery, stale inbox actions,
  mismatched key reuse, redrive and two-org RLS. Verify that transient failures leave an
  observable receipt or staged obligation with no age-based loss. Run API generation and
  `pnpm check:sdk-api`. Publish the SDK and any tooling it requires.

## 5. Add the supervised isolated host and its internal RPC

**Repo and files.** Core host, loader, registry and lifecycle under `packages/kernel/src/extensions`,
`ctx/create-ctx.ts` and capability owners, deployment packaging, testing fixtures and container
harness. Depends on Tasks 2 and 3 for admission and Task 4 for durable capability.

- Add supervisor launch, private IPC and mandatory isolation readiness. Run minimal credential
  bootstrap, load the reviewed package only inside the child, compare metadata and register
  typed callback IDs. For org config, scope a lane to one org and generation, with bounded
  concurrency and eviction. Keep setup checks disposable and without an extension DB login.
- Implement the allowlist and broker guard from the design. Protect the private channel,
  handle IDs and admission generation. Pass deadlines, cancellation, typed errors and credit
  for byte streams. Reject client code, unsupported extension points and policy hook
  declarations. Keep the existing trusted dispatcher and provider hot paths. Exercise
  the future model-frame codec only in the benchmark.
- Test that an isolated fixture activates only under supported isolation, sees only its own
  identity and invocation data, and cannot reach raw network, sibling sockets, host mounts
  or credentials. Check stale generation fencing, malformed or oversized message handling,
  org/role spoofing rejection, deadline/EOF cancellation, teardown and broker limits.
  In two-replica tests verify worker/gateway ownership and fail-closed required policy on
  startup, reclassification and revocation. Confirm setup checks have no write path.
- Publish Linux measurements in the implementing PR. Include local control, one and 32
  concurrent requests, cold and warm lanes, p50/p95/p99, bounded queues, stream flow
  control and cancellation. Require the design's unary RPC target before isolated
  rollout. Stream results inform a later provider gate.

## 6. Convert Collab and remove its local delivery machinery

**Repo and files.** Plugins `plugins/collab/src/events/{outbox,emitter}.ts`,
`decisions-queue.ts`, `notices.ts`, `notify.ts`, mutation callers, `store/types.ts`,
migrations and Collab tests. Depends on Task 4 being published and deployed.
Coordinate with tenancy plan §4 so these migrations carry the agreed org policies.

- Pin the released SDK and minimum runtime contract. Stage triggers and assignment,
  handoff and watcher posts with mutation commits, preserving effect keys. Replace
  decision notify and resolve with transaction-bound posts and resolutions keyed by
  decision, generation, recipient and step as appropriate. Keep actual reminder,
  escalation and expiry jobs with their existing payloads and stable IDs. Ensure
  decision re-address/close and concurrent reminder never leave stale actionable posts.
- Add a one-time journaled converter and separate contract migration. Quiesce old
  Collab traffic and consumers, inventory persisted owed rows and supported existing
  jobs, and convert using the signed migration capability. Recover partial notices and
  decisions from existing state, including legacy posted IDs. Require a reconciliation
  report before removing old delivery queues, handlers, sweeps and table. Remove
  `event_outbox`, drain/retry logic, follow-up notify/resolve, `sweepNotices` and their
  obsolete state. Keep applied migrations and the real domain timers.
- Test fresh install and upgrade from a seeded old schema. Seed emitted, pending,
  failed, partially posted, already deduped and parked work. Stop and resume midway
  and repeat after commit to prove no duplicate deliveries. Test rollback produces
  no notice/event, re-address and close race with delivery, and disabled/deleted
  recipients settle visibly. Verify old Collab consumers are fenced before deletion,
  and existing reminder/escalate/expire payloads execute after cutover. Publish Collab
  and update the marketplace through the protected release path.

## 7. Refresh bootstrap pins and enforce

**Repo and files.** Core `packages/kernel/bootstrap.json`, release and deployment instructions,
bootstrap validation and enforcing test profiles. Plugins official release manifest and npm
packages from Tasks 1 and 6 and tenancy §4.

- Refresh pins from published npm tarballs with reviewed SHA-512 and verified provenance.
  Include each required built-in and optional official pin. Collab's marketplace target
  follows its release independently unless a bootstrap pin has been added. Test fresh
  bootstrap, upgrade and refusal on a missing required proof. Re-audit archived or
  config-declared installs before assigning tiers.
- Execute tenancy plan §5 enforcing suite with the final per-extension identities and
  policy packages. Measure the tenancy thresholds and Task 5 latency thresholds.
  Drain older replicas during tier and credential cutover, then verify replacement
  activation and revocation behavior. Run the Collab conversion before retiring its
  queues and contract tables in deployments with existing activity. Require a verified
  release and deployment readiness record before allowing isolated activation.

## Review Focus

- Task 2 verifies the signed publisher and the actual bytes before either code or migrations.
- Tasks 3 and 5 keep provisioning, sibling plugin credentials and kernel secrets outside the child
  and distinguish own-schema RLS from the boundary against malicious extension code.
- Task 4 proves the post-commit handoff survives every crash window and rejects forged scope.
- Task 6 recovers partially posted legacy effects without a duplicate and preserves actual timers.
- Task 7 verifies every pinned artifact, mixed-replica fencing and final RLS enforcement before
  isolated activation.

## AGENTS.md rules touched

- **Extensions** and **Terms** define the new trust tiers, registry admission and RPC surface.
- **Migrations** and **Multi-replica discipline** cover schema ownership, durable handoff and
  worker-only delivery. **Tests** governs new container coverage and portfolio entries.
- **Plugins and the catalog** verifies the official publisher as well as integrity.
- **Model providers** keeps provider registration trusted-only.
- **Platform tool** and **Public API reports** govern any route and the public SDK report.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
