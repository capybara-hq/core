# Device Engine pairing implementation plan

Draft for independent review · [#1519](https://github.com/capybara-hq/core/issues/1519) · [Design](../specs/2026-12-12-device-engine-pairing-design.md)

## Scope and prerequisites

Deliver a closed single-host Compose path with multiple kernel replicas. Device-only mode
requires affirmative proof of absent isolation. Paired mode requires fresh online proof of
both actual backends. Unsupported layouts stay closed. No multi-host implementation, public
probe, added plugin grant, provider migration or removal of raw egress in this plan.

- [ ] Review the design first and then this plan. Reconcile [3.1c](2026-12-11-brokered-egress-upgrades.md)
  §6 at `48a65bfc8` with the accepted broker revision. **`4ebe2fdfc` is a local candidate only**.
  Check its named grant, selectors, epoch confirmation, deadlines and transport seam against
  the actual base. Do not assume its files, tests or catalog changes have landed.
- [ ] Record the trust boundary before coding. Identify the installer that proves fresh
  creation, independent anti-rollback anchor, source of exclusive direct sockets, private key
  custody, means of fencing all routes and evidence of completed drain. Require independent
  security sign-off on the concrete protocol and storage. If any proof is unavailable, block
  that mode. An operator checkbox cannot attest backend affinity.
- [ ] Work in dependency order below. Review each trust-boundary change independently.
  Keep all new routes closed until the complete matrix passes. Each step starts with a
  failing fake test and ends with the matching positive and negative controls.

## 1. Model the topology and build the oracle

- [ ] Under `packages/testing` add two socket-level fake Engines and a controllable private
  relay. Assign serials per accepted socket. Record probe, business, close and upgrade events
  separately. Support switching on reconnect or between requests, scripted framing faults,
  paused reads, abrupt loss and deterministic clocks. Use synthetic identity canaries.
- [ ] Model the effective base and overlay from `docker/compose.yaml` and
  `docker/compose.extension-isolation.yaml`, including overrides, mounts, networks, scale
  and all kernel roles. Test a second backend hidden behind a successful first connection.
  Require explicit closure evidence even when every sampled ID looks correct.
- [ ] Capture today's sandbox info denial and isolation projection as regression cases.
  Confirm the existing frontend reuse path fails the same-socket assertion. No real Engine,
  host socket, deployed stack or production credentials in this verification.

## 2. Establish one durable deployment authority

- [ ] In the deployment bootstrap and kernel platform storage define proven-fresh,
  preparing, active, blocked and draining transitions. Use a platform-only generation,
  approved mode, topology digest, public role keys and independent protected installation
  anchor. Keep private keys and comparable keyed commitments in guard-only storage.
- [ ] Provision mutually authenticated listeners and guard-only control sockets automatically
  during trusted creation. Bind one-use enrollment to deployment, host, roles and layout.
  Measure before committing. Require durable acknowledgements from all required guards.
  Serialize competing initializers. Crash-test every persistence boundary and refuse partial,
  missing, restored or conflicting records. Never infer freshness from empty storage.
- [ ] For lost anchors require trusted recovery of the highest issued generation before
  advancing the same domain. Otherwise keep it closed. Permit a new domain only after
  independently proving complete isolation of the old deployment and obtaining explicit
  super admin authorization. Issue independent roots and reject all old proofs and keys.
  Never reconstruct the high-water mark from approval or a restored snapshot.
- [ ] Measure candidates before interactive super admin confirmation. Bind single-use consent
  to a private keyed commitment over the measured role identities, guard keys, topology, mode,
  domain and generation. Under the drain fence, remeasure immediately before conditional
  commit and recheck authority. Invalidate consent on change and require new confirmation.
  Freeze admission, invalidate outstanding reservations, drain streams and workloads, fence
  every old member and collect completion evidence. Use a higher generation on recovery.
  Fail closed on stale approvals, silent members or an interrupted drain.

## 3. Bind the guards to the actual sockets

- [ ] Build the minimal device guard and adapt
  `packages/kernel/src/extensions/isolated/engine-proxy{,-main}.ts`. Inventory every
  ordinary, startup, inventory, cleanup and attach dial. Centralize bounded liveness and
  strict info parsing. Keep each measured direct socket for one operation. Abort on EOF,
  ambiguity, trailing bytes or any need to redial.
- [ ] Implement the private, non-recursive dual measurement exchange. Authenticate
  challenges, compare like-for-like keyed tags, enforce stored assignments and optional
  pins, and endorse the same short-lived reservation. Keep peer health coupled to dispatch
  and active streams. Bound simultaneous challenges without holding a resource the peer
  needs to answer. No positive cache.
- [ ] Place each existing ACL between its guard's authenticated ingress and private return
  listener. Bind a one-use handle to the pending connection and canonical request including
  body. Reject client injection, mutation, replay and pipelining. Strip internal metadata.
  Keep both ACLs restrictive and isolation info projected on every response path.
- [ ] Update `docker/sandbox-proxy/haproxy.cfg`, `docker/extension-engine-proxy/haproxy.cfg`,
  the Compose files and matching `packages/testing/isolation` fixtures together. Remove
  alternate exits, disable redispatch and enforce exclusive mounts and reviewed image
  digests. Extend `tools/checks/src/compose-haproxy.ts` with failing drift fixtures as
  needed. Check rendered effective topology offline.

## 4. Integrate the broker and isolate failures

- [ ] At the accepted `packages/kernel/src/net` broker boundary and isolation transport,
  validate policy before dialing. Authenticate the expected guard on the actual channel,
  verify the required role signatures and challenge fields, then recheck live authorization
  before sending any business bytes. Refuse old proxies and unknown protocol versions.
- [ ] Preserve all reviewed provider selectors, quotas, framing, deadlines and response
  projections. Only the existing validated exec-start upgrade returns a guarded duplex.
  Exercise cancellation, lease loss, grant changes, backpressure and midstream shutdown.
  Sanitize every failure including diagnostics emitted before the kernel parses a response.
- [ ] Verify deployment-wide fencing across api, worker and gateway. Stage trust behind
  closed admission, disable incompatible clients and raw routes, drain, require all roles
  ready at the approved generation, then open. Document the maintenance requirement when
  coexistence cannot be proven. Exercise rollback without accepting a lower floor.

## Fake acceptance matrix

Count kernel business writes, guard forwards and daemon business requests independently.
A preflight policy refusal means **zero dials**. A failed proof means **zero business bytes**
from the kernel. A failure after ready but before dispatch means **zero daemon operations**.
After dispatch assert no duplicate effect and prompt teardown. Use barriers at these exact
boundaries, connection serials and resource counters. Run both directions where applicable.

| Case | Fault or stimulus | Required evidence |
| --- | --- | --- |
| Trusted first run | Fresh base, then separate fresh paired fixture, concurrent replicas | One committed enrollment each, no manual ID, one or two live measurements respectively, restart preserves assignment |
| State loss | Delete either guard store, anchor or database record, restore stale snapshot, erase all, interrupt prepare or commit | No automatic replacement, only exact pending transaction can resume, all others blocked pending authorized recovery |
| Lost anchor | Lose the high-water mark, present matching snapshots and super admin consent, leave one old replica unfenced | Zero activations and business writes. Recovery above a trusted maximum succeeds. With no recoverable maximum only independently proven complete isolation permits a new domain, which rejects every old credential |
| Old snapshot | Restore matching older guard and platform records below a surviving anchor, restart multiple replicas | No generation reset, no enrollment or ready signature, zero business writes until trusted reconciliation above the recorded maximum |
| Candidate replacement | Approve A, substitute B at the same socket after drain but before commit, then replay A's approval | Observe a second measurement, invalidated approval, unchanged active generation and zero dispatch. Only a new confirmation bound to B and matching final measurement can commit once |
| Reconnect | Drop a measured socket before dispatch, reconnect with unchanged daemon and then with changed identity | Old reservation unusable, zero writes on replacement until new nonce and fresh probes on both sides in paired mode. Unchanged pair succeeds once on the new serial. Changed identity stays blocked |
| Version rollback | Reintroduce old proxy, kernel and guard images after activation, replay old ready proof and try the legacy route | Old listener unreachable or fenced, no successful handshake below protocol floor, no business bytes, no reopened 101 and no reduction of generation. Reopening requires verified compatible participants |
| Mode | Omit overlay in paired mode, disable isolation locally, idle tier, guard or daemon unavailable, disagreeing replicas | Never skip comparison, pending work fails, unchanged healthy pair can prove itself again |
| Closed routing | Alternate mounts, TCP fallback, switching relay, second guard, hidden standby, two nodes with crossed roles | Reject unproven graph even if sampled pair differs, allow multiple kernels sharing one proven exit |
| Policy | Missing or expired grant, unconfirmed epoch, isolated device caller, wrong plugin, name, operation, override or quota | Zero dials, unchanged permission and placement decisions |
| Authentication | Old proxy, fake guard, forged owner header, wrong key, missing peer signature, downgrade, reused nonce, wrong channel, role, caller, generation or destination | No business write, discard stale proof across replicas |
| Identity | Same daemon through aliases, equal tags, distinct but swapped identities, stale pin, changed backend on reconnect | Refuse before business even with a matching address or one matching pin |
| Parser | Missing, duplicate, case-conflicting or malformed ID, non-200, oversized or truncated body, conflicting framing, extra bytes, slow probe, close | Bounded failure, no reuse, no raw response escapes |
| Binding | Reconnect after success, socket loss after probe, ACL retry, forged handle, body mutation, concurrent request swap | Successful operation follows its own probe on identical serial, no implicit redial or handle reuse |
| Isolation | Exercise inventory, capacity, lifecycle, cleanup and attach, simultaneous opposite challenges | Every dial measured, owner checks preserved, no recursive deadlock, no unverified cleanup |
| ACL and privacy | Attempt raw or encoded info, injected internal headers, invalid methods, direct return access, reflected errors and diagnostic canaries | Existing denial and projection hold, no ID, tag, token or key in client, logs, traces, metrics, audit or bundles |
| Provider | Approved operation fixtures including pull, create, start, streamed exec, stop and cleanup, malformed 101 and attach attempts | Contract unchanged, only valid exec-start duplex exposed, uncertain effects reconciled without replay |
| Revocation | Disconnect peer, revoke grant, abort or exhaust deadline during probe, after ready, during body or 101 | Cancel pending work, close streams, release all capacity exactly once, fresh proof on next admission |
| Reassignment | Add or remove isolation, replace host, swap roles, rotate keys, stale or non-admin approval, interrupted drain | Only confirmed and fully fenced transition advances generation, no live containers or streams cross roles |
| Mixed versions | Legacy raw route, old kernel or guard, absent replica, surviving 101, rollback and overlapping generations | Prove disjoint union across generations or keep closed, no silent compatibility fallback |

## 5. Verification and handoff

- [ ] Register unit and dual-replica tests in the repository lists. Run focused fake cases
  from the root with `pnpm exec vitest run <path>`. Keep the socket harness independent
  of a real daemon. Use fake replicas for this review. Record any container-dependent
  follow-up separately without claiming it ran.
- [ ] Run `pnpm check:compose-haproxy`, `pnpm check:compose-env`, `pnpm check:agent-docs`
  and `pnpm verify --fast` on the implementation. Review static graph diffs and sanitized
  per-case counts. Include deployment documentation and appropriate changesets.
- [ ] Hand the evidence to an independent security reviewer. Require a separate release
  decision on real deployment provenance and provider lifecycle coverage. No claim of
  default Compose acceptance from the current ACL denial or fake transport alone.

## AGENTS.md rules touched

- **Extensions, plugins, device access and sandboxes** preserve realm, consent, provider
  binding, review, abort and network limits. Publish no proxy port.
- **Multi-replica discipline, migrations and config** require durable platform-only state,
  transactional writes, outbox effects, locks outside transactions and immutable migrations.
- **Platform operations, tests and CI** require interactive security consent, state-driven
  waits, registered suites and negative fixtures for new automated checks.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
