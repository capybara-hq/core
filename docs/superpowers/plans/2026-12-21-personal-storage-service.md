# Delivery plan for the personal storage service

[Design](../specs/2026-12-21-personal-storage-service-design.md) and
[original P2](2026-12-21-kubernetes-isolation.md). This is a release dependency of #2484.
Integrate after the B1 backend seam is available. Keep the personal launcher in draft while
the released kernel refuses a non-isolated required store. Never test against an existing
personal installation.

## Work and ownership

Each high-risk task has an independent Codex reviewer dispatched by the coordinator.
Write failing fixtures first. No task edits another task's files within a wave.

| Wave | Task | Owner | Depends on | Risk |
| --- | --- | --- | --- | --- |
| 0 | PS0 containment and lifecycle proof | Runtime | B1 | High |
| 1 | PS1 placement, profile agreement and review | Kernel | PS0 | High |
| 1 | PS2 fixed worker and service image | Runtime | PS0 | High |
| 2 | PS3 role adapter, activation and readiness | Kernel | PS1, PS2 | High |
| 2 | PS4 Compose, launcher and release metadata | Deployment | PS1, PS2 | High |
| 3 | PS5 review and status copy | Web | PS1, PS3 | Normal |
| 3 | PS6 integration tests, smoke CI and acceptance | Coordinator | PS3, PS4 | High |

### PS0. Prove the boundary before product changes

Use a disposable Docker Desktop project, no host socket mounts, published ports or real
secrets. Record the harness and results under the integration worktree's
`.superpowers/sdd/k8s-isolation/`. The read-only Unix socket round trip passed. Still prove:

- A trusted supervisor alone owns the connection. Deny the worker new sockets, signalling
  or tracing the supervisor, acquiring its descriptors or starting extra processes. Verify
  Node startup and the pinned storage contract under the same restrictions. No capabilities
  or privileged setup in the provider container.
- Run a persistent trusted PID 1 with one child at a time. Prove exact wait and pipe cleanup
  before acknowledging retirement. Include a stalled worker, lost acknowledgement, stale
  retirement, role restart and supervisor kill. Prove no writable state survives a worker.
  Loss of supervisor proof must require verified slot recreation. Test both architectures.
  Measure registration and cleanup under load. Stop before PS1 if any boundary fails.
- Measure six idle slots, three live deployment lanes and concurrent control restarts on
  the trial resource budget. No unbounded queues or automatic expansion.

### PS1. Bind one storage revision to the personal profile

Own `packages/kernel/src/config/schema.ts`, generated `docs/config.md`, extension
`execution-realm.ts`, `bootstrap-review.ts`, `isolated/tier.ts`, review call sites,
transactional profile and admission leases and any new migration. Export a pure placement predicate and a
consistent profile input for CLI, release and runtime. Test exact pin and source, changed tree,
stale review, previous pin, extra manifest, full-access demand, revocation, unrelated plugins,
mixed-mode replicas, racing cold starts, Redis loss, lease expiry, paused replica recovery and unchanged server hashes. Prove only the new batch
can preseed the matching personal profile. Preserve the general status contract.

### PS2. Build a fixed provider image

Own the new runtime target in `docker/kernel.Dockerfile`, supervisor under
`docker/personal-store/`, worker transport entry in `packages/kernel/src/extensions/isolated/`
and the protocol fixtures. Reuse child-session and framing. Bake only the release-verified
provider tree. Pin the SDK and entry to that release. Test no pre-admission import, malformed
frames, incorrect release, boot nonce replay, resource checks, teardown and bounded diagnostics.
Use testing fixtures for core tests. The official provider runs only in release acceptance.

### PS3. Wire the storage adapter

Own the B1 lane interface extraction, status and review response fields, `extensions/host.ts`, `isolated/backends/personal-store.ts`, `isolated/revision.ts`,
`isolated/lanes.ts` and focused tests. Assert verified status clears on lost readiness. Implement the B1 lifecycle without exposing a third
general backend. Reject unexpected classes, orgs, credentials and attachments. Reuse database
verification, broker validation, grant freshness and `StorageReadiness`. Prove an extra store
cannot displace the required one, wrong pins cannot open, cancellation closes every stream,
unknown cleanup retains capacity and loss invalidates only that generation. Exercise the CLI
and bootstrap start gate including the first install with no existing object blobs.

### PS4. Wire Compose and releases

Own #2484's `docker/personal.sh`, `docker/compose.personal.yaml`, `docker/test/personal-smoke.sh`,
README and release generation under `tools/release`, `docker/bootstrap-preseed.json` and
`.github/workflows/release.yml`. Render only the fixed slot pairs, role-private IPC, SCRAM
configuration and verified digest from the signed post-build release manifest. Introduce a separate, reproducible profile hash. Verify all
resources on create and resume, including partially created volumes. Private state and keys
survive failed starts. Reject stale releases, mixed role images, missing slots, unexpected
mounts, changed command, writable provider roots, extra capabilities and published ports.
Check web loopback, default server Compose unchanged, file-secret ownership, stop ordering,
interrupt cleanup and bounded startup. Include image changesets and both platform builds.

### PS5. Make the boundary visible

Own the isolation card, review page and English and Chinese messages under `apps/web`.
Use the existing general status plus a separate verified indication of personal storage.
Explain that the required store runs separately while approved third-party full access still
reaches deployment data. Never show a healthy general sandbox or personal fallback on broken
isolation. Test all status combinations and use the visual workflow for affected baselines.

### PS6. Integration and live acceptance

Own integration fixtures in `packages/testing`, container test registration, CI plan and
`tools/ci/README.md`. Wire the offline smoke and a real launch test for affected PRs using
locally built images and a synthetic brokered fixture. Require failure before readiness with
the old images, absent or wrong service, wrong pin, revoked grant or wrong S3 endpoint.

1. Two replicas with separate slots must read, write, stream, presign and delete shared data.
   Verify prefix separation, upload size rejection, missing keys, multipart abort, signed GET
   metadata and denial of unsupported calls. Revoke the shared grant mid-transfer and
   assert both replicas cancel and refuse new work. Separately lose one supervisor under a
   valid grant and verify the healthy peer continues. Check no fallback or leaked worker.
2. Start from a fresh temporary home on the local Mac with a distinct project and empty volumes.
   Inventory existing resources. Check rendered and actual mounts, no Docker socket, no service
   credentials, loopback-only web, private files, redacted output and no passwordless PG login.
3. Run the release command with one matching release candidate. Verify setup token rejection,
   browser setup and session refresh, refusal before extension consent, the reviewed model-fake
   echo turn, attachment upload/download and separate device consent without enrolling a laptop.
4. Stop and resume. Verify identity, conversation and file persistence. Try a port conflict,
   missing key, stale generation and failed service on disposable state. Cleanup only resources
   matching the exact project and deployment labels. Record sanitized evidence.
5. Require independent whole-branch review, `pnpm verify --fast`, focused and dual tests,
   `issue-linked`, `ci-ok` and isolation-load. Coordinate image publication only with the
   release train. No production deployment or registry publication as part of the design.
