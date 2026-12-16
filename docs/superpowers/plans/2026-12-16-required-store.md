# Required Store Archive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove that two isolated processes can elect the exact supplied synthetic required store
and route A's fixed write and B's first range read through separate local listeners.

**Architecture:** Extend the dual harness only. Prepare one verified offline archive, bind the
loaded provider to each child, then compare PG state, both local observations and the wire transcript.

**Tech Stack:** TypeScript, pnpm, Vitest, Node IPC and HTTPS, PostgreSQL, Redis and the existing
Linux isolation profile.

**Spec:** [Required store design](../specs/2026-12-16-required-store-design.md) · #1519 P5.2

## Global Constraints

- All paths below are under `packages/testing/` unless explicitly rooted. Commands run at repo root.
- Use synthetic fixtures only. No real S3, SeaweedFS or downloads in the new case.
- Preserve CLI differing-pin refusal, production pins, SDK, permissions, placement and approval.
- Keep the unit cases database-free and the dual case in the listed container file. No fixed sleeps
  or per-test timeouts. A skipped case supplies no evidence.
- Work after document review in a separate task worktree. These are future steps.

## Review Focus

- Replacing the caller's file after validation must leave the staged bytes unchanged.
- Missing or conflicting mode data must fail before any fixture admission is added.
- A valid isolated owner with the wrong digest must fail before ready or dispatch.
- A canned read result must fail the B-only data error control.
- A rejected start must identify the failing probe and release both processes and listeners.

## Ownership and sequence

The testing owner integrates three serial waves. Review each high-risk task alone with the most
capable reviewer before the next consumes it. Record assignments and results in the implementation
ledger. The coordinator reviews the final test evidence. Keep the public option unusable until
the child checks are integrated. Ship the tasks together.

| Wave | Owner | Risk | Dependency | Review boundary |
| --- | --- | --- | --- | --- |
| 1 | Testing contract owner | High | Approved design | Inputs, immutable snapshot and review |
| 2 | Replica harness owner | High | 1 | IPC identity and local dispatch |
| 3 | Testing evidence owner | Tests and docs | 2 | Independent observations and cleanup |

At baseline `f57e5f408`, #2114 (`d27850835`) and the scale400 plan (`3fa595ba1`) work in
`src/isolation-load/` and their load and scale tests. This plan owns no files there. In particular,
`src/replica-runner.ts` differs from `src/isolation-load/replica-worker.ts`. Leave the workflow,
capacity reports and worker protocol untouched. Recheck paths before implementation. Serialize
use of the isolation Engine and guard port on a shared runner.

### Task 1. Validate and prepare one archive

Modify `src/isolation/replicas.ts`, `src/isolation/kernel.ts`, `test/isolation.test.ts` and
`test/isolation-replicas.test.ts`. Consume the existing isolated storage config and archive parser.
Produce an optional dual-only `requiredStoreArchive` with string fields `file`, `name`,
`packageName`, `version`, `integrity`. Carry an internal mode and immutable identity through
a separate private argument to `prepareIsolatedKernel`. Leave the single-kernel API unchanged.
Use `test/isolation.test.ts` for pure assertions and `test/isolation-replicas.test.ts` for PG
and Redis preparation. Its deliberately unavailable Engine cannot prove an isolated launch.

- [ ] Add failing cases for absent or non-isolated storage, relative paths, malformed integrity,
  oversize bytes, wrong package, extension, version or point, altered bytes, reserved names,
  duplicate providers and admission or config collisions. Distinguish a valid substitute tgz under
  the original SRI from correctly hashed bytes with a wrong expected identity.
- [ ] Pass the same dual object by reference through the single input type. Assert that the single
  entry ignores the supplied path, stages and grants only its original fixture and behaves like
  the corresponding single input. Retain declared-only and generated required-store regressions.
- [ ] Run `pnpm exec vitest run packages/testing/test/isolation.test.ts packages/testing/test/isolation-replicas.test.ts`.
  Confirm failures concern missing input handling or the wrong packed revision.
- [ ] Extract the option only in `startIsolatedDualReplica`. Copy the expected scalar fields and
  selected mode before awaiting I/O. Never read this property in shared preparation. Mutate the
  caller's fields after entry and verify the prepared identity and both child payloads still use
  the original copy (check payloads in Task 2).
- [ ] Read once with a hard cap of min(64 MiB, configured maximum). Compare canonical SHA-512,
  parse with SDK validation, check the expected identities and compute hex SHA-256 and SHA-512.
  Stage the snapshot as the only required workspace entry. Replace the original file after
  preparation and check the staged bytes remain identical. Never derive expectations from parsing.
- [ ] Use mode for every former name branch, including test login registration, admission,
  review and installedRevision. Keep the provider out of the ordinary archive grant loop.
  Require the exact offline review described in the spec before exchanging the hash.
- [ ] Exercise review with the seam omitted and separately with an extra forcing key. Check that
  neither reaches approval or child launch. Remove the offline copy before collection in a fresh
  database with no stored artifact and require incomplete review. Use private test helpers.
- [ ] For a valid supplied archive, keep an interim guard inside the launcher's cleanup scope after
  preparation and before either child is created. Assert zero spawns and cleanup of all allocated
  resources. Rerun the focused cases, typecheck and lint. Commit with this guard until Task 2.

### Task 2. Bind the child to its loaded owner

Modify `src/isolation/replicas.ts`, `src/isolation/replica-ops.ts`, `src/replica-runner.ts` and
`test/isolation-replica-ops.test.ts`. Consume the verified identity from Task 1. Produce an optional
start-message binding with mode, name, version, hex SHA-256 and SHA-512. Keep old IPC callers valid.

- [ ] In pure tests cover missing manifest or binding, ambiguous entries, wrong mode, mismatched
  identity, plugin list or seam, and both legacy shapes. Fake a stale digest, declared source,
  wrong election, lost readiness, wrong tier and replacement during a pending read or write.
- [ ] Call the receiving handler directly with a non-array, missing arguments, an empty array,
  extra arguments, unknown actions and every fixture-only verb. Require zero storage dispatch.
  The public wrapper forwards one action and cannot exercise malformed receiver inputs.
- [ ] Run `pnpm exec vitest run packages/testing/test/isolation-replica-ops.test.ts` and confirm
  the hard-coded provider or permissive dispatch fails the new assertions.
- [ ] Build both payloads from the validated copy. Before `startKernelApp`, inspect the manifest
  independently of any binding. Distinguish no required entry, the named generated fixture and
  a nonstandard required entry. For the last require a supplied binding. Cross-check one required
  workspace entry, name, version, SHA-512, plugin membership and store seam. Reject inconsistent
  shapes before startup. The manifest does not establish SHA-256.
- [ ] After startup, check the elected isolated install and bound SHA-256 inside the runner's
  existing guarded block. On failure close the app and send no IPC ready. On success report only
  ownership at that instant. Listening and callback order remain outside this observation.
- [ ] Require an actual array containing exactly one of `installed`, `write` or `read` in supplied
  mode. Validate before dispatch. Recheck the same instance, elected implementation, digest,
  tier and readiness after body consumption or write completion. Reject a stale read without
  returning bytes. A rejected postcondition does not roll back a completed PUT.
- [ ] Preserve other replica operations and existing named fixture controls. Remove the Task 1
  guard only after both startup checks and dispatch checks are active. Cover the transition.

- [ ] Rerun Tasks 1–2, typecheck and lint. Commit the child binding and its regression cases.

### Task 3. Demonstrate the first range read and distinguish failure stages

Modify `test/isolation-storage.container.test.ts` and `isolation/README.md`. Add a root
`.changeset/required-store-archive.md` for `@capybara-hq/testing`. Consume the new dual input and
existing closed storage actions. Produce a named group `supplied required store` in the current
container file and a sanitized evidence summary.

- [ ] Register cleanup immediately on allocation. Use test-local instrumentation at child spawn
  to capture both process handles and exit events by index, even before a runner is returned.
  Track owned caches, offline directory, database, Redis, stack and listeners. Add no public
  fault-control option. Keep unexpected requests in the transcript even on failing paths.
- [ ] Define four named cases below. Pack a temporary renamed brokered fixture. Set expected
  extension name, package name and version as constants before packing. Keep the schema, marked
  secrets and test network declaration. Hash original packed bytes independently for both digests.
  Never take expectations from parsed metadata, packer digest, revisions map, binding or PG.
  Declare only `fake-storage-user`. Use two local TLS listeners with separate CAs and an initially
  empty shared buffer. Demonstrate rejection of a deliberately wrong SRI before restoring it.
- [ ] **First range read.** Extend `requiredInstall` to join the exact approved generation and PG
  bytes. Assert workspace entry, manifest review, bootstrap install and package, package
  `source_ref` of `bootstrap:<name>@<version>`, `name`, `package_name`, `version`, both independent
  hashes, migration and enabled state, live `operator_cli` grant with empty realms, and local
  source `install`. Require distinct PIDs, both ready owners, registry order and both HTTP 200s.
  Count at least two successful readiness listings per listener without assigning phases. Assert
  A completes the only PUT before the first data GET on B. Compare the 206 body to bytes 7–13
  of the captured 14 bytes.
- [ ] **B rejects the range GET.** After successful startup and A's completed PUT, observe the
  actual range GET fail on B alone. Require the read to reject. A synthetic caller error without
  that request is insufficient.
- [ ] **Missing workspace archive.** Use a different fresh database from Task 1. At a private
  test boundary after successful approval and before either spawn, verify no stored provider
  package or blob exists and remove only the staged tgz. Require the child's workspace
  `bootstrap.missing_file` diagnostic or its specific missing-file text for this store.
  Exclude review rejection, the interim guard, missing profile and timeout.
- [ ] **B fails its readiness probe.** On a fresh start require a successful A listing,
  failed B listing and the required-store startup diagnostic for the supplied name at index 1.
  A generic rejection is insufficient.
- [ ] For each run stop any returned pair in finally, including unexpected success. Observe
  both actual exits, including the successful sibling on partial failure. A settled stop can
  suppress cleanup errors. Await listener closure, release the stack and temporary directories,
  verify owned resources are gone and retain cleanup errors alongside the primary diagnostic.
  Confirm a fresh successful start reacquires the resources after failure. Treat unresolved
  cleanup as failed evidence.
- [ ] Run the focused group and the full listed file on the mandatory isolation runner. The
  filter includes the existing profile guard so an unavailable profile fails. Verify **four
  named passes and zero skips** in the supplied group in each run, including the full workflow.
  The conditional profile guard is outside that count. A green exit alone is insufficient.
  Existing SeaweedFS cases remain separate. Run `pnpm verify --fast` and obtain isolation CI.
- [ ] Document the optional input, exact evidence and exclusions. Commit tests, documentation
  and the testing changeset. Review the integrated diff against the spec.

```sh
CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 pnpm exec vitest run --project testing-container \
  packages/testing/test/isolation-storage.container.test.ts -t 'supplied required store|the isolation profile is required'
```

## Handoff

Report package identities and digests, exact grant generation, both local owner observations,
ordered sanitized requests and the three distinct refusal stages. Do not infer consumer tool use,
CLI availability or continued A service. Official package and policy verification belongs in
`capybara-hq/plugins`. Recovery and restoration require separate evidence before any release
decision. This task changes no production pin or isolation eligibility.
