# A supplied required object store in the isolated dual-replica harness

Issue #1519, Phase 5.2. Proposed test contract at `f57e5f408`. A passing run would show that two
kernel processes load the exact supplied synthetic store from a required offline bootstrap entry,
elect it under isolated execution and share data through the host adapter. This document records
no run result.

## Why a second input path is necessary

In `packages/testing`, `src/isolation/kernel.ts` packs one of two named fixtures for storage.
Passing another archive in `extensions` declares it in configuration, which changes provider
selection and skips the required install under test. The existing required case in
`test/isolation-storage.container.test.ts` already supplies the two processes, grant inspection
and separate listeners. Reuse that path with an independently identified archive.

## Input and ownership

Add optional `requiredStoreArchive` only to `IsolatedDualReplicaInput`. Its fields are
`file` (absolute tgz path), `name` (extension), `packageName`, `version` and `integrity`
(canonical SHA-512 SRI). Require the existing `storage: { isolated: true, s3 }` configuration.
The supplied archive replaces internal packing. Reject absent or ambiguous storage mode,
reserved names `fake-object-store` and `isolation-object-store`, duplicate names, a second
provider, and caller overrides of this store's admission or deployment config. Validate before
adding any test exception. Keep existing callers and single-kernel behavior unchanged.

Only `startIsolatedDualReplica` extracts the option. Copy its scalar fields and selected mode
before the first await. Pass that copy as a separate private argument to `prepareIsolatedKernel`.
Never inspect a dual-only property on the shared input. Structural typing allows the same object
to reach the single entry, which must ignore the option and never stage or grant that archive.
Use only the validated copy for both start messages.

Use one bounded byte snapshot, capped at the smaller of 64 MiB and the configured package limit.
Check the caller's SHA-512 before parsing. Use `readExtensionPackage` with the host SDK version.
Match the package and extension identities and version, and require the store point. Compute
SHA-256 from those same bytes for joining the install and loaded instance. Only SHA-512 is a
caller-supplied pin. Copy that snapshot into a private offline directory under
`bootstrapFileName(entry)`. Never reopen the caller's file for review or deployment.

Create exactly one ephemeral required workspace entry with that integrity. A missing match fails
locally under `bootstrap-packages.ts`. No npm download, production manifest or repository fixture
path is needed at runtime. Keep `fake-storage-user` as the only declared archive in the new proof.
It exercises dependency ordering. Give each child its own cache, replica identity and TLS route.
Share a fresh RLS-enforced database with split logins, dedicated Redis and the isolation stack.

## Review and execution

Carry the storage mode explicitly through preparation, test login registration, grant checks and
revision reporting. The verified name selects the existing `objectStoreFixture` test exception.
Preserve the fixture's platform-only fields, two marked credentials and
`storage.isolation.test` network declaration. Keep automatic approval, insecure loopback and
fixture trust off. Leave the provider out of the declared-archive grant loop.

Use `openExtensionCli` only to obtain the existing bootstrap review service. Collect offline with
declared entries excluded. Before exchanging the batch hash require a complete review with exactly
one approvable required entry of origin `manifest`, matching name, version and hex SHA-512,
with a display and no full-access realms. A missing seam or additional forcing key must prevent
approval and child launch. A trusted workspace source and isolated execution are separate decisions.
The recorded `operator_cli` grant identifies the test exchange. It proves no human consent or
availability of storage in the catalog CLI.

Bind the verified name, version and both digests once in the child start message. Keep the
binding optional on the exported `IsolatedReplicaStart`. Before `startKernelApp`, classify the
manifest independently of the binding. Preserve declared-only starts with no required entry
and the ordinary generated isolated fixture. A nonstandard required store needs a supplied
binding. Reject missing manifests for supplied bindings, ambiguous entries, wrong mode or
identity, and disagreement with the verified plugin list or store seam. Require exactly one
required workspace entry matching name, version and SHA-512. The manifest carries no SHA-256.

After `startKernelApp` returns, check the live owner inside the runner's existing guarded block.
On failure close the app and withhold IPC ready. Require isolated tier, source `install`, the
bound SHA-256, local storage readiness and election of that instance's implementation. This
check establishes ownership at IPC ready only. It cannot establish that listening or callbacks
waited for the check. Observe PG separately once after startup.

For supplied storage requests the receiving child requires an actual array containing exactly
one action, either `installed`, `write` or `read`. Reject all other shapes before dispatch.
No configurable method, key, plugin or payload. Check the owner before each action and recheck
the same instance, implementation, election, tier, digest and readiness after consuming the
read body or completing the write. If the check fails, reject without returning the payload.
A completed PUT may already have taken effect. Preserve unrelated operations and the generated
fixture's own controls. Never fall back to it on supplied-mode failure.

## Evidence from one successful run

Pack a renamed temporary copy of the synthetic brokered fixture with `packPluginArchive`.
Give it a distinct package name, extension name and version. Set expected identities in the test
before packing. Independently compute SHA-256 and SHA-512 from the original packed bytes before
calling the harness. Neither the packer's digest nor any parsed or returned metadata supplies
expected values.

1. Join install, package, PG bytes and the exact approved grant generation. Require the expected
   extension name, package row `name`, `package_name` and `version`, installed version, required
   and enabled state, PG storage, matching migration digest, live approved `operator_cli` grant
   for this revision and empty realms. Check each source separately. The workspace entry produces a
   `manifest` review. Both install and package rows must show `bootstrap`, with package
   `source_ref` equal to `bootstrap:<name>@<version>`. The local owner reports `install`.
   Compare both hashes recomputed over PG bytes with the independent test values.
2. Require distinct process IDs. On each child observe the bound owner, registry order with the
   store before the consumer, and HTTP 200 from `/readyz`. Record at least two successful readiness
   listings per listener as in the existing required case. These are observations at inspection.
   The listing count cannot identify the lifecycle phase of each probe.
3. Use two local HTTPS listeners with separate test CAs and the existing hostname mapping. Use
   dummy credentials. Share one initially empty 14-byte slot in the test parent. Never forward.
   Accept only the path-style readiness listing for `deployment/.readiness/` with limit one,
   the fixed PUT and the fixed range GET. Return an explicit nontruncated empty listing.
4. A completes the only PUT of `shared storage` to `deployment/shared`. Capture and hash all 14
   bytes before acknowledging. No prior data GET may appear on either listener. The first data
   GET must reach B's listener after that acknowledgement with `Range: bytes=7-13`. Return the
   captured slice with HTTP 206, `Content-Range: bytes 7-13/14` and `Content-Length: 7`. Compare
   B's result with that slice. In a separate successful startup, complete A's PUT, observe B's
   failed range GET on the wire and require read rejection. A constant client answer must fail.
5. Retain an ordered transcript of listener, method, fixed path, range, status, length and digest.
   Record unexpected requests as test failures even if the client swallows errors. Exclude raw
   headers, signed queries, credentials and bodies. The action calls the resolved provider via
   `host.get`. No consumer tool invocation or signature verification is claimed.

## Failure attribution and limits

Use separate fresh databases for missing bytes before review and after approval. Collection
checks stored artifacts first. In the latter case verify successful approval and no stored
provider before deleting the offline copy. Require a child's workspace missing-file diagnostic.
In a separate run fail only B's readiness listing. Require A's successful listing, B's rejected
listing and the required-store diagnostic for the supplied name at index 1. Timeouts, guard
failures and unavailable profiles cannot establish either startup failure.

The launcher waits for both starts and stops the pair on failure. Observe both child exit events,
including the successful sibling, and verify owned resources disappear. Register teardown at
allocation, stop an unexpected successful pair, await listener closure and retain cleanup errors
alongside the primary failure. Check unexpected requests even on failing paths. Require a fresh
start to reacquire resources. This is cleanup evidence only.

The new cases use no SeaweedFS or real S3. Other cases in the same file still use SeaweedFS.
Include the mandatory profile guard in focused selection. Require each named success and control
to pass with zero skips in the focused run and full workflow. A green exit alone is insufficient.

## Separate gates

- **Official package.** In `capybara-hq/plugins` verify the exact packed candidate, npm provenance,
  SDK compatibility, reviewed placement, real endpoint alias and storage policy enforcement.
  Keep the direct rc.17 baseline separate. Core loads only synthetic fixtures for this work.
- **Recovery.** Separately prove cache loss and restart, surviving-peer availability, lane and
  backend recovery, rotation, withdrawal, stale generation refusal and matched restoration.
  Pair teardown cannot demonstrate survival. Neither gate authorizes a pin change or marking.
- **CLI.** Preserve the installed CLI's built-in version requirement for bootstrap storage and its
  refusal on a differing pin. No recorded reader, override, new trust input or loader change.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Keep changes in the testing package and its changeset. Preserve all production permissions,
  placement rules, grants, SDK contracts and bootstrap pins.
- Use the existing listed container file, deterministic assertions, no fixed sleeps or per-test
  timeouts, and English documentation and test names. Review the design and plan before implementation.
