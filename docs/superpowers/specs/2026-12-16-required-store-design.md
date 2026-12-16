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

Bind the verified name, version and both digests once in the child start message. Keep the new
field optional on the exported `IsolatedReplicaStart`. Reject a missing or inconsistent binding
for supplied mode. Before sending ready and before each supplied storage action, require the
current instance to be isolated, loaded from `install`, at the bound SHA-256, locally storage-ready
and the elected `object-store@1` implementation. Check the same instance when completing the
action. Reject a changed instance. This is a local check. Observe PG independently once after startup.

The receiving child accepts exactly one storage argument, either `installed`, `write` or `read`.
No configurable method, key, plugin or payload. Reject extra arguments and unknown actions before
dispatch. Preserve the existing named fixture's fault controls on its own path and the harness's
unrelated replica operations. Never fall back to that fixture for a supplied archive.

## Evidence from one successful run

Pack a renamed temporary copy of the synthetic brokered fixture with `packPluginArchive`.
Give it a distinct package name, extension name and version. Set expected identities in the test
before packing. Independently hash the original packed bytes before calling the harness.

1. Join install, package, PG bytes and the exact approved grant generation. Require the expected
   name, package name and version, bootstrap source, required and enabled state, PG storage, matching
   migration digest, independently recomputed hashes, approved live `operator_cli` grant for this
   revision and empty realms. Comparing two fields derived from the harness input is insufficient.
2. Require distinct process IDs. On each child observe the bound owner, registry order with the
   store before the consumer, and HTTP 200 from `/readyz`. Record at least two successful readiness
   listings per listener as in the existing required case. These are observations at inspection.
   They do not establish the timing of every activation or first consumer effect.
3. Use two local HTTPS listeners with separate test CAs and the existing hostname mapping. Use
   dummy credentials. Share one initially empty 14-byte slot in the test parent. Never forward.
   Accept only the path-style readiness listing for `deployment/.readiness/` with limit one,
   the fixed PUT and the fixed range GET. Return an explicit nontruncated empty listing.
4. A completes the only PUT of `shared storage` to `deployment/shared`. Capture and hash all 14
   bytes before acknowledging. No prior data GET may appear on either listener. The first data
   GET must reach B's listener after that acknowledgement with `Range: bytes=7-13`. Return the
   captured slice with HTTP 206, `Content-Range: bytes 7-13/14` and `Content-Length: 7`. Compare
   B's result with that slice. In a separate control fail only B's data GET and require read
   rejection. A constant client answer must fail this control.
5. Retain an ordered transcript of listener, method, fixed path, range, status, length and digest.
   Record unexpected requests as test failures even if the client swallows errors. Exclude raw
   headers, signed queries, credentials and bodies. The action calls the resolved provider via
   `host.get`. No consumer tool invocation or signature verification is claimed.

## Failure attribution and limits

Distinguish input rejection, offline review refusal and kernel startup failure. Test missing bytes
before ingestion against fresh PG. In a separate run fail only B's readiness listing. Require a
successful A probe, a failed B probe and the required-store startup diagnostic naming the supplied
provider. Timeouts and unavailable profiles are inconclusive. The launcher waits for both starts
and stops the pair on failure. Verify child and resource cleanup even on partial startup.

The new case uses no SeaweedFS or real S3. Other cases in the same file still use SeaweedFS.
Require the named case and controls to execute under the mandatory isolation profile. A file-level
pass with skipped cases provides no evidence.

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
