# Provider transport comparison

Use the [design](../../../docs/superpowers/specs/2026-12-16-provider-benchmark-design.md)
and [plan](../../../docs/superpowers/plans/2026-12-16-provider-benchmark.md) for #1519.
This single-run diagnostic compares Ark, Bailian and DeepSeek against local synthetic
HTTP/1.1 responses. It makes no provider service, release, capacity or isolation claim.
The common core projection includes only the designated pool accounting correction.
Historical helper and factory changes remain separate contrasts.

## Before dispatch

Require a reviewed main revision, the corrected public pool source, green CI, independent
review of the actual workflow and explicit experiment approval. On Node 24.15.0 run
`node --test --test-concurrency=1 tools/dev/provider-benchmark/*.test.mjs` from the
repository root. These tests use synthetic inputs. Check the pinned Linux image and
the unprivileged launch boundary in isolation before dispatch.

Dispatch Provider transport comparison once from main. Do not supply inputs or rerun.
Record the run ID, attempt, full main commit, runner image version, build SHA-256 and
evidence SHA-256 independently from the job and its log. Keep the artifact digest and
the original archive. Do not derive the expected values from the download.

## Evidence and limits

Only staging can fetch dependencies. It uses a pinned Node image and verified pnpm archive,
disables lifecycle scripts and leaves its sources and logs outside the artifact. The fresh
measurement container runs as a non-root user with no capabilities, a read-only build,
no inherited environment or Docker socket, and loopback only. A separate process verifies
the module graph before any timing. Each provider has an independent loopback fixture.
The controller bounds preflight to 120 seconds, measured phases to 60 and other phases
to 30. The overall collector limit is 50 minutes. The host enforces an outer deadline
and records cleanup separately. A forced exit, lost receipt or missing cleanup proof
precludes acceptance.

Each measured block uses a fresh client. Control records include separate abort, close,
drain and pressure observations. A failed window can retain a prefix. Checkpoints
coalesce between event-loop turns. Work after the latest delivered checkpoint can be
lost. The reported checkpoint cost includes the worker's synchronous send call, excluding
asynchronous delivery and parent processing. IPC and process scheduling affect these
measurements. Cancellation latency uses the controller clock. A synthetic success
does not establish performance on regional endpoints or under production traffic.

## Independent replay

Download the exact run's artifact to a fresh directory. Validate the archive digest,
then extract it without links. Require the matching job identity and a clean outcome.
A missing or incomplete export is inconclusive. Compare receipt.txt with the external
record. In a clean checkout of the exact reviewed commit on Linux x64, supply those
independent values and absolute paths to the artifact root (receipt) and its validated subdirectory.

```bash
image=node@sha256:da81deb96d49fc84c9813bc4f16dfdb1d4d7e3671b74cd54fd944428f1444afe
test "$(git rev-parse HEAD)" = "$revision" || exit 2
docker run --rm --network none --cap-drop ALL --security-opt=no-new-privileges \
  --user "$(id -u):$(id -g)" --read-only --pids-limit 160 \
  -v "$PWD/tools/dev/provider-benchmark:/experiment:ro" -v "$validated:/out:ro" -v "$receipt:/receipt:ro" \
  --entrypoint /usr/bin/env "$image" -i /usr/local/bin/node /experiment/run.mjs \
  download "$run_id" "$attempt" "$revision" "$build_sha256" "$image_version" "$seal_sha256"
```

Compare the regenerated summary with the artifact and job outcome. Exit 0 means all
cells passed, 1 means a complete comparison flagged a regression, and 2 means incomplete
or invalid evidence. Exit 3 means replay or boundary verification failed. Other exits are infrastructure failures. Preserve all flags and
invalid cells. Report paired contrasts and the six-block uncertainty separately for
each provider and concurrency. Never promote a partial result to a pass.


## Interrupted attempts

The controller retains a checkpoint after verified preflight and each successful drain.
After a hard collector exit, a separate read-only recovery pass can export the last
committed prefix and its phase history. Work in the interrupted block may be lost.
Recovery always yields exit 2. If no checkpoint survived or it cannot be validated,
keep the external outcome and classify the attempt as inconclusive. No failure path
publishes unverified graph data or client logs. A runner failure before artifact
upload may leave only the GitHub job record. The download command requires the
collector exit and final cleanup record as well as the independently recorded digest.
