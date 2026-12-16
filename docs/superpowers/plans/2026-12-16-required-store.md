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
`prepareIsolatedKernel`. Leave the single-kernel API unchanged.

- [ ] Add failing cases for absent or non-isolated storage, relative paths, malformed integrity,
  oversize bytes, wrong package, extension, version or point, altered bytes, reserved names,
  duplicate providers and admission or config collisions. Exercise original callers too.
- [ ] Run `pnpm exec vitest run packages/testing/test/isolation.test.ts packages/testing/test/isolation-replicas.test.ts`.
  Confirm failures concern missing input handling or the wrong packed revision.
- [ ] Read once with a hard cap of min(64 MiB, configured maximum). Compare canonical SHA-512,
  parse with SDK validation, check the expected identities and compute hex SHA-256 and SHA-512.
  Stage the snapshot as the only required workspace entry. Replace the original file after
  preparation and check the staged bytes remain identical. Never derive expectations from parsing.
- [ ] Use mode for every former name branch, including test login registration, admission,
  review and installedRevision. Keep the provider out of the ordinary archive grant loop.
  Require the exact offline review described in the spec before exchanging the hash.
- [ ] Exercise review with the seam omitted and separately with an extra forcing key. Check that
  neither reaches approval or child launch. Remove the offline copy before collection in a fresh
  database and require incomplete review. Test missing workspace bytes at kernel startup separately
  by removing the copy after offline approval but before first ingestion in another fresh database.
  Assert local missing-file failure. Use private test helpers without public failure flags.
- [ ] Rerun the focused cases, typecheck and lint. Commit the contract and preparation together
  with a fail-closed launch guard for supplied mode pending Task 2.

### Task 2. Bind the child to its loaded owner

Modify `src/isolation/replicas.ts`, `src/isolation/replica-ops.ts`, `src/replica-runner.ts` and
`test/isolation-replica-ops.test.ts`. Consume the verified identity from Task 1. Produce an optional
start-message binding with mode, name, version, hex SHA-256 and SHA-512. Keep old IPC callers valid.

- [ ] Write fake-host cases for mismatched manifest and binding, stale digest, declared source,
  wrong election, lost readiness, wrong tier and a replaced instance during a pending call.
  Send malformed argument lists directly to the receiver, including extra arguments and all
  existing fixture-only actions. Assert zero dispatch on precondition failure.
- [ ] Run `pnpm exec vitest run packages/testing/test/isolation-replica-ops.test.ts` and confirm
  the old hard-coded provider or permissive dispatch fails the new assertions.
- [ ] Bind the supplied identity in the start IPC message. Cross-check the one required manifest
  entry against name, version and integrity. Reject an unbound nonstandard required store.
  Call the same local owner check before ready and around each storage action. Compare the
  loaded SHA-256 with the bound digest. Leave PG assertions to Task 3.
- [ ] Allow exactly one argument, `installed`, `write` or `read`, on this storage branch.
  Retain existing named-fixture controls and unrelated operations. Replace Task 1's launch guard
  only when both child validation and dispatch checks are active.
- [ ] Rerun Tasks 1–2, typecheck and lint. Commit the child binding and its regression cases.

### Task 3. Demonstrate the first range read and distinguish failure stages

Modify `test/isolation-storage.container.test.ts` and `isolation/README.md`. Add a root
`.changeset/required-store-archive.md` for `@capybara-hq/testing`. Consume the new dual input and
existing closed storage actions. Produce a named group `supplied required store` in the current
container file and a sanitized evidence summary.

- [ ] Write the success case first. Pack a temporary renamed copy of the existing brokered fixture,
  updating package, plugin metadata and extension identity together. Preserve schema, marked
  secrets and test network declaration. Independently hash original packed bytes. Declare only
  `fake-storage-user`. Add two TLS listeners with distinct test CAs and an empty shared buffer.
- [ ] Run the focused command below on the mandatory profile. Demonstrate sensitivity by supplying
  a deliberately wrong expected digest and observing rejection. Restore the correct expectation.
- [ ] Parameterize `requiredInstall` by expected identity. Join approved generation, package,
  install and blob. Check every field in the spec against independently computed values. Assert
  both PIDs differ, both installed observations and both readiness endpoints pass.
- [ ] Require two or more successful readiness listings per listener. Check A's only PUT completes
  before the first data GET on B. Compare B's 206 result with captured bytes 7–13 of 14.
  Fail on any unexpected request at teardown. In a separate control return a B-only GET error
  and require the read to reject.
- [ ] Fail B's readiness listing alone on a fresh start. Require A's successful probe, B's failed
  probe and the required-store diagnostic for the supplied name. Reject generic timeouts as proof.
  Verify launcher cleanup on partial startup. Close listeners, stack, temporary files and test
  resources in all paths.
- [ ] Run the focused group and then the complete listed storage file on the isolation runner.
  Check the named cases executed in the mandatory workflow. Record skips as missing evidence.
  Existing SeaweedFS cases remain separate. Run `pnpm verify --fast` and obtain isolation CI.
- [ ] Document the optional input, exact evidence and exclusions. Commit tests, documentation
  and the testing changeset. Review the integrated diff against the spec.

```sh
CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 pnpm exec vitest run --project testing-container \
  packages/testing/test/isolation-storage.container.test.ts -t 'supplied required store'
```

## Handoff

Report package identities and digests, exact grant generation, both local owner observations,
ordered sanitized requests and the three distinct refusal stages. Do not infer consumer tool use,
CLI availability or continued A service. Official package and policy verification belongs in
`capybara-hq/plugins`. Recovery and restoration require separate evidence before any release
decision. This task changes no production pin or isolation eligibility.
