# Browser device listing in isolation

Proposed generic `loopbackPorts` host component (`extensions/isolated/loopback-listing.ts`,
with Browser as the motivating caller) for
[#1519, phase 5.1e](../plans/2026-12-04-extension-permission-model.md#phase-5-device-streams-storage-conversation-targets).
The [execution plan](../plans/2026-12-18-isolated-browser-device-listing.md) exercises one
question with synthetic host calls. When may the host return a fresh `loopbackPorts` result
to the invocation that requested it?

[PR #2136](https://github.com/capybara-hq/core/pull/2136) retains `grantLoopbackPort`,
`revokeLoopbackPort` and `loopbackPorts`. [PR #2137](https://github.com/capybara-hq/core/pull/2137)
implements the [17-method inventory and private parsers](2026-12-16-device-access-inventory-design.md).
A valid reference string proves only syntax. A valid expiry string says nothing about current access.

Keep all 17 methods unavailable in isolation. Only tests drive this component. Change no
admission, placement, public interface, permission, broker or child dispatch. Issue or withdraw
no grants, start or refresh no service, mint no viewer ticket and open no network connection.
Direct sandbox loopback, Browser per-tab enforcement, private destinations, site actions and
viewer access remain independent. In `ctx/create-ctx.ts` (1521–1530), issue (`1522`) and
list (`1528`) require the live `deviceAccess.loopbackPorts` permission
(`DEVICE_LOOPBACK_PORTS_KEY`). Preserve owner withdrawal after losing that permission key,
with declaration and backend ownership checks in the separate mutation design.

## Two host sources

Core paths below are relative to `packages/kernel/src` at `4e70a9762`. Browser references
are under `plugins/browser/src` in capybara-hq/plugins at `7f874f8da`.

| Source modeled before serialization | Trusted input | Insufficient evidence |
| --- | --- | --- |
| Ordinary tool invocation (`extensions/isolated/revision.ts` 1934–1940, Browser `browser.ts` 405) | Original host `toolCall` identity, acting account and exact conversation | Scheduling identity at 1440–1444 can use the root and unattended owner. Child fields and the panel's synthetic call at `browser.ts` 490–513 cannot stand in for the caller. |
| HTTP unary handler for a conversation-scoped org embed (`revision.ts` 1849–1868, Browser `routes.ts` 59–67, 231–237) | Private immutable snapshot of the verified exchange, allowed contribution, viewer account, role, expiry and exact conversation before encoding the public caller | Org alone, copied caller, another embed or exchange, platform embed, socket, streaming route, UI action or query, generic person, target or mirror handle |

For each source the synthetic host supplies the remaining verified facts. Bind the source and
entry kind, invocation, lane, role, mode, extension and exact revision, org, actual account,
verified owner, exact conversation, root, selected personal device, declared service and
its extension-qualified identity, and the sole action `loopbackPorts`. Require the acting
account to equal the verified owner of both the exact conversation and its root
(`device-access.service.ts` 1311, 1325) on their own device. Although unattended scheduling at
`revision.ts` 1442 uses `ownerAccountId`, the authorized unattended fixture must still have an
acting account equal to the conversation and root owner (expecting `[]`); a fixture where only
`ownerAccountId` matches and the acting account does not own the conversation and root must be
refused. Refuse absent or inconsistent facts. Never infer a missing device from the first
lookup. A real host would need to establish these facts independently.

Allocate a single opaque reference only after verifying the source, current scope, service
and loopback declarations, live revision and `permissions.deviceAccess.loopbackPorts`.
The private request parser admits only method, reference and service. Match all three to
the original binding in this invocation. Keep credentials, device identity and the private
snapshot out of requests, results and diagnostics. Even identical public fields in a new
invocation confer no right to reuse the reference.

## Invocation lifetime

Both ordinary entries start without a `CodecInvocation`. Creation depends on a method
(`revision.ts` 1393–1437). Register no artificial method. The synthetic host owns one
private object per invocation, with no shared registry. Capture one finite absolute parent
deadline in wall-clock epoch milliseconds from a single injected wall clock. Refuse missing,
invalid or already reached deadlines. Check trusted time from that same injected wall clock
for the parent deadline and every expiry comparison (viewer expiry and per-port expiry) at
every use and delivery; never mix it with `performance.now()` (unlike `parentDeadline` in
`revision.ts` 1391, 1415–1421; any future production source with a monotonic deadline must
convert it explicitly). One manual wall clock drives all deadline and expiry checks in tests.
Neither a new read nor a delayed callback can extend the deadline or the viewer's validity.

| Event | Required transition |
| --- | --- |
| First valid source | Bind once. Reject a second binding without changing the first. |
| Read while idle | Reserve the only read slot synchronously before asynchronous checks. Revalidate the binding and live permission before lookup. Reject overlap immediately without queuing, cancelling or releasing the first read. |
| Read settles while active | Check delivery independently. Release the slot once work settles. A later sequential read repeats all checks and obtains fresh data. A read completing does not complete its parent. |
| Parent succeeds, fails, aborts or expires | Seal synchronously and invalidate the reference before asynchronous disposal. Refuse further use, suppress late success and error, and retain accounting for pending work until actual settlement. Sealing is idempotent. Settlement cannot reopen the entry or transfer its slot. |

A stuck read remains charged even after cancellation. Production use is blocked until bounded
completion, Browser concurrency and broker scheduling have been reviewed separately.

## Lookup and delivery

At `device-access/device-access.service.ts` 892–938, `loopbackKey` (910–938) checks
declarations, resolves the scoped device and returns a `LoopbackGrantKey`. `loopbackPorts`
returns only views, including an empty list for an authorized unattended tree. Its caller
cannot establish which `LoopbackGrantKey` produced those views.

The fake resolver takes the original expected binding privately. On every read it independently
resolves the actual owner, org, exact conversation, root, device and qualified service. Compare
inside the lookup before returning even an unattended empty result. Refuse any mismatch.
Read live per-port grants by org, root, device and qualified service. Never silently follow
a replacement. **Real dispatch requires this comparison inside the backend itself.**

Model change history with separate monotonic counters for binding changes and relevant
permission changes in the fake. Capture them at binding and advance on every replacement
or narrowing, including within a single live grant generation. Restoration cannot rewind
either counter. Ordinary list updates between reads must remain visible. Track changes to
the selected grant rows during lookup separately so withdrawal cannot yield stale views.

Immediately before delivery, independently recheck the active invocation, source validity,
parent deadline, viewer expiry, signal, current scope, declaration, live
`deviceAccess.loopbackPorts` permission (`DEVICE_LOOPBACK_PORTS_KEY`, `create-ctx.ts`
1522/1528), change history and each returned port's expiry against that single injected wall
clock (trusted time, never mixed with `performance.now()`). Discard a stale result as a whole.
Apply the existing strict ordered view and access error validators. Preserve valid wrapper and
backend failures while authorized. Never turn refusal into an empty success, even if Browser
clears a tab's port set on failure. No asynchronous gap may separate the final check and
publication.

Entry and exit equality misses replacement followed by restoration. Before runtime use,
require authoritative change history across replicas or transactional exclusion covering
the relevant interval through delivery. A fake counter, an unchanged generation or two
matching snapshots cannot establish that guarantee in production.

## Refusal evidence

Run both sources with positive controls. Record binding allocations, entry refusals, resolver
calls, lookup mismatches, in-flight discards, deliveries and outstanding work separately.
Use synthetic counters without sensitive values. Count a delivered empty list (`[]`) from an
authorized unattended fixture (acting account equal to the conversation and root owner, tree
marked unattended) as success; a fixture where only `ownerAccountId` matches must be refused.

| Control | Observable outcome |
| --- | --- |
| Invalid source above, changed invocation, lane, role, mode, revision, org, account, owner, conversation, root, device, service, method or entry kind, forged reference, expired deadline, abort or replay after teardown | For every failure known before lookup, zero resolver calls and zero deliveries. Invalid sources allocate nothing. |
| Device replacement before first read, between reads, during lookup and away then back | Reject known changes at entry. For a mismatch first visible inside lookup, record a resolver call and refusal. Discard a result invalidated in flight even after restoration. |
| Repeat those timings with permission narrowing in one generation, including loss then restoration | No stale delivery even if another service remains approved. Also exercise outright revocation, port withdrawal, port expiry, viewer expiry and parent expiry while pending. |
| Changed list between valid sequential reads, including a panel refresh after a simulated mutation (`routes.ts` 240–254) | Two lookups, second list reflects the change. No mutation runs. An authorized unattended fixture (acting account equal to the conversation and root owner, tree marked unattended) delivers `[]`; a fixture where only `ownerAccountId` matches (`revision.ts` 1442 scheduling) without owning the conversation and root (`device-access.service.ts` 1311, 1325) is refused. Backend errors remain distinguishable. |
| Sibling conversations with independent valid calls under one root | Both may read the same root grants. Swapping references fails before lookup. A different root on the same device and service sees only its own seeded ports. |
| Watched wait (`tools.ts` 541, `wait.ts` 214–273, `browser.ts` 385, 456) | `dispatchCall` alone cannot bind. Require a separate review of watcher authority. |
| Unawaited refresh after `streamTicket` (`routes.ts` 163–173) | Start once before retirement and settle late, then try starting after retirement. The first stays charged until settlement and delivers nothing. The second performs no lookup. A real route must await bounded work or arrange a separately authorized operation. |

## Open decisions

T13 placement, completion and leases remain open. This component supplies no Linux isolation,
real Browser dispatch, server ownership, per-tab enforcement or multi-replica revocation proof.
P5.1 and the separate 5.3a decision still require their phase 5 evidence, including 5.1b,
5.1e, provider dial-in and device-access site reports. No fallback to in-process execution.

## AGENTS.md rules touched

- Keep revision grants, org scope, effective config, owner-only device access and independent
  Browser port grants. Preserve transactional obligations for dependent stops.
- Keep the kernel to SDK dependency and fail closed on isolation failure or stale authority.
  Invocation state cannot become shared process authority.
- Use English and listed, deterministic unit tests without an app, database or fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
