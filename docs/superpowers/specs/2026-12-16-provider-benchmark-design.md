# Model provider transport comparison for #1519

## Decision and boundary

Measure the cost of moving a platform URL from the historical global fetch path to the serving
kernel HTTP pool, separately from the cost of changing the plugin. The maintainer selected Ark,
Bailian and DeepSeek. Anthropic, OpenAI and OpenAI-compatible are explicitly waived. Keep the
OpenAI client library used internally by Ark and DeepSeek. A waiver gives no performance credit.

Use a standalone developer benchmark on one GitHub-hosted Ubuntu 24.04 x64 runner. This is a
manual experiment, outside the core test suite. The workflow stages immutable public sources
in private temporary directories. Core tests use synthetic records only. The regular CI plan,
test plugin allowlist, plugin manifests, package exports and runtime remain unchanged. Do not
load a plugin into a kernel app or start a database. No deployment, release, eligibility,
grant, isolation or capacity decision follows from this comparison.

## Fixed inputs

| Input | Git commit | Role |
| --- | --- | --- |
| core | `1e310cbeaff7990674bf15b445e624b96ddbdfe6` | kernel rc.192, SDK rc.134, testing rc.99 |
| core | `121a7147eb2ed6ba47e7554a3707f7f8d3db96a9` | #2138 pool start accounting only |
| core | `cd02665a6ef5dedfe1f914475a8978f43ef32358` | historical config-url-fetch helper only |
| plugins | `5c55866c3540f90051cd31e5366a2da493738779` | A and B factories |
| plugins | `0b0eb7c94d73924f400e6e09df9131827b4c2e2f` | C factories and all native synthetic routes |

### Cancelled waiter correction

On Darwin the original kernel counted a queued start when Undici dequeued an already
cancelled request. In all four Ark and Bailian B/C controls the extra request entered
the queue behind 32 active responses, then produced neither request headers nor an
upstream receipt. The counter still rose by one at drain. With #2138 applied the same
four controls showed no extra start. These are local correctness observations only.
DeepSeek and Linux still require their own controls.

After #2138 merges, use the same amended kernel in A, B and C. Replace only
`packages/kernel/src/net/pinned-client-pool.ts` before compilation. Verify the base
SHA-256 `e80f7a40f2402f59096bd1c50d2cfd3a52f453aab72374008dcb240cefde7012`
and the replacement SHA-256 `86ab230dc04b2ee552739826767278325e0c2242107bc0319d70108aedb63d3c`.
Keep the original core lock, dependency graph and all other sources fixed. Identify
results as a controlled projection of the base plus the metric fix. Never compare
timings across different kernel projections or attribute them to a released version.

Use Node 24.15.0 and pnpm 10.34.3. Validate object and lock identities. The core and two
plugin lock blob IDs are respectively `34bcd2317f2afba405c46aa221e2bbefaa555813`,
`a712cffaf0660940358b69524a13660ef482f912` and `102931e1a5bf36c882e6d2f7ca810ca849a2f075`.
Use a frozen install without lifecycle scripts. Restore C's external dependencies for the three
providers after confirming matching A/B resolutions including peer contexts. Keep kernel
Undici 8.12.3 separate from OpenAI's 8.12.4. The local Linux projection has 712 selected
snapshots including tool dependencies. Record actual resolved paths, byte hashes and versions
for every runtime input. Fail on drift, missing inputs or fallback to a checkout installation.
Build the SDK, kernel and testing once before compiling the providers. Bind every factory to
that SDK and the separate fixture process to that testing build. The only internal version
substitutions are SDK rc.130 and testing rc.91 for A/B, and testing rc.97 for C, all replaced
by the common core versions. Verify SDK namespace identity in each measured process.

In A redirect only the named configUrlFetch import to the historical helper, rebasing its
ExtensionNet type import to the common SDK. Five Ark references and two DeepSeek references
are in src/index.ts, one Bailian reference is in src/config.ts. Validate the projected source
hashes and reject drift in any other code. B and C use the unmodified current helper. Preserve
global fetch. Never substitute fake Response objects for pooled traffic.

## Execution boundary

Use a fixed, input-free workflow on the reviewed main branch with read-only contents and
checkout credential persistence disabled. No secrets, OIDC, shared caches, mutable remote
scripts or deployment permissions. Fetch pinned public inputs and integrity-checked registry
dependencies before measurement. Run the benchmark without privileges in a new network
namespace with loopback only, empty environment apart from explicit runtime controls and
no access to runner command files, service sockets or checkout credentials. If the runner
cannot enforce the boundary, record the unmet prerequisite and stop. Restrict artifacts to
reviewed sanitized files, including on failure. No raw headers, bodies, keys, environment
dumps, arbitrary exception strings or user paths.

One independent HTTP/1.1 fixture process binds an ephemeral IPv4 loopback port. Preserve the
origin for a provider across comparisons. Use the frozen provider routes with original query,
request shapes, status codes, event names, usage and terminal frames. Respect backpressure.
Use a fresh client process per block. No per-frame IPC. Reset mutable route state and KV
between blocks. Require no open requests or sockets before reset. Bound the phase, record
both exit and output completion, and fail any forced cleanup.

Create one real createExtensionNet per client with a 32 connection cap per origin, connection
reuse, instance cancellation, the real configuration defaults, in-process loopback enabled,
empty allowances, no private endpoint, proxy or dispatcher override. Refuse redirects and
unexpected destinations. Wrap the entire async iteration including cleanup in withOrgScope.
Pass the same org to the factory. Use synthetic authorization only. Read pool wait histograms
locally without exporters. Reconcile each plugin's queued and immediate start counts against
observed HTTP requests. Account separately for work cancelled before dispatch.

## Prerequisites on the same host

- Verify a single native stream and discovery before pressure. Compare normalized delta order,
  completion, exact token counters, EOF and wire body hashes within provider and org. Require
  one generation POST per call. List endpoints independently. Ark keys vary by org. Bailian
  needs both catalog pages, a cold filtered model lookup and a second-argument KV hit on reuse.
  Hold embeddings, images, regional signing and unrelated auxiliary endpoints outside chat.
- In matched A observe no forwarded fetch. In B/C observe one forwarded fetch per request,
  no explicit org or allowance read, correct usage attribution and disjoint socket sets for
  two orgs. Require reuse within each org across four sequential requests. Adjacent requests
  can use different sockets. Test platform discovery independently. Changing the platform
  match must trigger explicit org policy and accounting. Use a helper control where a test
  origin fixes both URLs. Disabling loopback must deny B/C before any receipt.
- For B/C hold 32 responses after first text. Sample the cumulative histogram, offer request
  33, release one and observe the new receipt before releasing the rest. Require one additional
  queued start, positive wait, 33 completions and peak at most 32. Record any earlier queued
  starts. Repeat with a cancelled extra request. Prove queue entry before cancellation. Through
  full pool drain require zero additional starts, outgoing headers, upstream receipts or
  successful completions for the cancelled waiter. A zero queue depth alone is insufficient. Exclude these overload probes from timings. There is no imposed pool cap in A.
- At headers withheld, partial response and iterator return, observe consumer settlement and
  upstream close separately. Count attempts, terminal kind, late work and premature closes.
  Repeat 30 times per case and arm, reporting p50 and p95 from a common monotonic observer
  clock with IPC overhead disclosed. No arbitrary sleeps. Keep long-stream, platform and
  auxiliary deadline evidence separate.

## Measurement and decision

Use one synthetic org, a single text request (Hello), no tools, thinking off, 80 output tokens,
and the same payload and fixture response for a given provider. Use deepseek-flash,
doubao-seed-2-0-lite-260428 and qwen-flash. At concurrency 1, 8 and 32 independently run
ABC, BCA, CAB, CBA, BAC, ACB. Rotate provider order by concurrency. Each block measures
cold discovery separately, primes model lookup, warms 64 requests, then completes 192
measured requests with fixed worker count and immediate replenishment. No adaptive demand.
This gives 1,152 measured completions per arm, provider and concurrency. Use bounded phases
and verify the actual offered counts, overlap, achieved throughput and callback coverage.

Record each admission, first visible text or thinking delta and iterator EOF in client monotonic
time relative to the block, plus logical delta count, outcome and slot. Keep network completion
separate. Exclude setup and warmup. Use nearest-rank p50/p95 for first delta and EOF. Compute
logical deltas per second as the sum of delivered text and thinking events divided by elapsed
time from first admission to final EOF within each block, then the arithmetic mean over six
blocks. Report B minus A and C minus B p95 differences and one minus the ratio of candidate
to reference mean throughput. Report all six paired block contrasts, ranges and a deterministic
paired block bootstrap interval, noting the small number of pairs. Flag added p95 above 10 ms
or loss above 5 percent. Missing, malformed, unequal or failed windows are inconclusive. Keep
all failed attempts. Do not cherry-pick repetitions, pool providers or use a transport flag to
change an isolation budget. Record host, order, tool identities, samples, evidence hashes,
phase outcomes and cleanup even if a comparison cannot be made.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- This standalone experiment introduces no published package or application dependency.
  Leave official plugins outside the core test suite and product source. Keep the kernel,
  SDK, grant, placement and org boundaries intact.
- English documentation and identifiers. Use deterministic test controls and ordinary review
  and CI gates. No production service, credential, benchmark threshold or public API changes.
