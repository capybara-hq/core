# Device access routes and listing in the isolated child (5.1e PR 3)

For #1519, 2026-12-19. A supplement to the
[wiring design](2026-12-19-isolated-device-access-wiring-design.md) (#2253), written after PR 2
(#2257, #2261). It settles what PR 3 needs before any code: the listing prerequisites, the route
scope, the panel refresh budget and the errors that cross the broker. Everything stays behind the
isolation test seam until 5.3a, and the wiring design's rules all still apply.

A survey of the code at #2261 found that PR 3 as planned rests on parts that do not exist:

- `DeviceAccessService.loopbackPorts` compares no expected key.
- No grant or binding change history exists in PG.
- A route invocation carries no caller and no deadline.
- The viewer binding reaches the backend only through AsyncLocalStorage, which broker dispatch does
  not run in.
- Viewer methods throw errors that are not `DeviceAccessError`.
- Browser's grant and revoke refresh can take longer than the route budget.

The sections below settle each one.

## Listing prerequisites (PR 3a)

The listing design ("Lookup and delivery") requires both of these before runtime use. **PR 3 does
not merge without them.**

### The backend compares inside the lookup

`DeviceAccessService` gets `loopbackListing(caller, expected, signal)`. `expected` is the binding
the host captured when it bound the listing source: owner, org, exact conversation, root, device and
qualified service. On every read the method resolves the actual key the same way `loopbackKey` and
`scopedDevice` do. It compares all six fields before it returns anything, including the empty list
of an authorized unattended tree. A mismatch refuses: it never follows a replacement. The live rows
are read by org, root, device and qualified service right after the resolution. They need no shared
transaction: the listing captures the `grant-rows` seq before the lookup and compares it after, so
any change committed in between refuses the read.
In-process `loopbackPorts` keeps its signature and calls the same method with the expectation it
resolves first.

### Change history in PG

A new table `device_listing_changes (org_id, kind, key, seq bigint, changed_at timestamptz)` has
primary key `(org_id, kind, key)`. The migration also creates, enables and forces its RLS org policy
(`check:org-filter`). Triggers in the same migration advance `seq` and never rewind it, so a
replacement followed by a restoration still moves the counter. The kinds:

| kind | key | advanced by |
| --- | --- | --- |
| `conversation` | conversation id | `conversations` update of `account_id`, `device_id`, `parent_conversation_id`, `deleted_at` or `automation_id`, and delete |
| `device` | device id | `devices` update of `owner_kind`, `owner_account_id`, `provider` or `deleted_at`, and delete; `device_instances` insert, update of `provider`, and delete |
| `provider` | provider name | the org's device provider selection changing: the rows `DeviceProviderSelection.isOnInOrg` reads, listed in PR 3a |
| `grant-rows` | `root/device/service` | `device_loopback_grants` insert, update and delete |

**Writes under RLS.** The table uses the standard `org_scope` policy,
`USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id))`, so no `SECURITY DEFINER` is needed.

- **Org-scoped writes:** a trigger runs inside the write that fired it and upserts only the
  firing row's `NEW.org_id` or `OLD.org_id`. An org-scoped write therefore always passes the check.
- **Platform-scoped writes:** a write under `asPlatform` (sweeps, cascading deletes) runs with
  `capybara.scope = 'platform'`, which `rls_admits` admits.
- **No cross-org writes:** a trigger never writes a key of another org.
- **Test:** PR 3a has a test where a platform-scope delete still advances `seq`, and an org-scoped
  write in one org leaves another org's rows unchanged.

**Retention.** Soft deletes (`deleted_at`) advance the key like any other change. A `@LockedCron`
sweep removes rows whose entity is gone:
- a conversation or device that no longer exists;
- a `grant-rows` key whose root conversation or device no longer exists.

It removes them only when `changed_at` is older than one hour, longer than any invocation that can
still hold a binding, since the route budget is 30 s and a tool deadline is shorter than an hour.
`provider` rows are a small fixed set and stay.

A delete trigger is not used, because a cascade deletes grant rows after their conversation, and
the grant triggers would write the key again. Removing a row is safe only because keys are UUIDs
(or built from them) and never reused:
- no later entity can bind to a removed key;
- a reader still bound to it sees `seq` 0 instead of its captured value and refuses.

**Provider selection (#2271 ruling).** `extension_deployment_configs` advances the grant epoch
(0290). `extension_replica_status` never does: every replica writes its heartbeat on every
reconcile, so an epoch over it would refuse every listing in flight, and its freshness depends on
time, which no trigger sees. The replica status, the loaded registry and the extension's own state
are rechecked in process instead: by every lookup, and synchronously before publishing, where
`ListingHost.current()` checks that the revision is still live and the bound provider still loaded
at the version it had at bind. PR 3b adopts this split, not "deployment tables into the grant
epoch". The root's `automation_id` is watched; an automation run starting in the tree is rechecked
live only.

The trigger column lists are the columns `DevicesAccess.usable`, `isOnInOrg` and `scopedDevice` read. A unit
test in PR 3a lists each read column and checks that it is covered, so adding a read without a
trigger fails a test.

The host's three counters are built from these rows:

- **binding:** the ordered vector `[(kind, key, seq)…]` for every conversation on the chain from
  the scope to the root, then the device, then its provider. A key with no row yet counts as
  `seq` 0. It is compared whole, as the vector or a hash of it, never as a sum. A sum could stay
  equal when a reparent drops one key and adds another, while a vector changes whenever a key joins,
  leaves or advances.
- **rows:** the `grant-rows` key of the binding.
- **permission:** `extension_grant_epoch` (migration 0234). It is deployment-wide and
  trigger-advanced on every grant change, including a narrowing within one generation. It is
  coarse: an unrelated grant change refuses an in-flight listing read, and Browser reads again.
  That is the safe direction and needs no new table. Sustained grant churn therefore degrades to
  `applied: false` and Browser's bounded retry, never to a false empty result.

### `ListingHost.history()` becomes async

I chose an async `history(expected, signal): Promise<ListingHistory>` over a snapshot taken at the
await points.

- **Why:**
  - The authority is the PG row. A snapshot is process memory whose freshness the listing cannot
    know, and the multi-replica rule says cached authority fails closed.
  - An async read keeps one source of truth with no second cache to invalidate.
  - Before 0.1.0 the interface changes directly, and its only caller is the listing module and its
    test.
- **Ordering:** the history read is the **last** await before delivery. After it, every other
  delivery check runs synchronously and the result is published in the same turn, so no
  asynchronous gap separates the final check from publication.
- **What it does not cover:** a change committed after the history read but before the frame leaves
  is not seen. That window is one turn, and the listing carries views only, never authority.

The production `ListingHost` implements `live`, `resolveKey` (through `loopbackListing`), `history`
and `readRows` over the backend and the tables above, with one injected wall clock.

- **As built (PR 3a, #2271).**
  - `DeviceAccessService.loopbackListing(caller, expected, service)` resolves the actual key as
    `loopbackKey` does and compares org, owner, exact conversation, root, device and qualified
    service before it returns anything, an unattended empty list included. It never follows a
    replaced device.
  - Migration `0290_device_listing_changes.sql` adds `device_listing_changes` with the forced
    `org_scope` RLS policy, and is not `SECURITY DEFINER`: platform-scope writers pass through
    `rls_admits`. Immediate triggers advance `seq`, never rewind it, and skip a write that changes
    no watched column, or an org that no longer exists (org deletion still cascades). An hourly
    `@LockedCron` under `WorkerModule` sweeps rows whose entity has been gone for over an hour;
    keys are UUIDs, never reused. Org erasure got a `lateRules` entry and a new fingerprint.
  - `ListingHistoryReader` reads the binding vector (sha256 of the ordered `[kind,key,seq]`
    list), the grant-rows seq and `extension_grant_epoch` in one statement. The extension host
    finds it at use (`LISTING_HISTORY_BACKEND`); without it every history read refuses.
  - Tool `loopbackPorts`: one `LoopbackListing` per tool invocation, in a `WeakMap` keyed by the
    host's `Invocation` (one random id stands in for both invocation and lane), sealed when the
    invocation ends. Refused for watcher calls, the gateway role, a root with no device, a
    superseded revision and a second service in one invocation.
  - Per the review ruling, `extension_replica_status`, the registry and extension state stay out
    of the grant epoch; they are rechecked in process (the synchronous `current()`).

## Route scope and viewer snapshot (PR 3b)

The host builds the scope when a route invocation starts. The child supplies nothing.

- **Route field on `Invocation`.** The isolated route handler (`revision.ts`, route case) puts a
  host-only `route` field on the invocation it sends:
  - `caller`: the `RouteCaller` from the kernel's own route guard (`routes/auth.ts`), the object
    the handler received.
  - `viewer`: the viewer binding, read once from the kernel's guard result while the handler still
    runs in the request's context, or null.
  - `deadline`: `receivedAt + DEVICE_ACCESS_ROUTE_BUDGET_MS`, with the budget at 30 s, on the
    `performance.now()` clock. It becomes the invocation's `deadline`, so `remainingMs` and the
    child's `timeoutMs` clamp apply to routes. The route's own signal can still end it earlier.
- **The viewer travels explicitly.** `DeviceAccessCaller` gets an explicit `viewer` field.
  - The backend's panel path of `request` (`device-access.service.ts` 616–664) and `mintTicket`
    (1027) read `caller.viewer`, never AsyncLocalStorage.
  - The in-process ctx fills `caller.viewer` from the current request when it builds the caller
    for a call.
  - The broker fills it from `scope.route.viewer`.
  - No ALS value crosses the broker or outlives the invocation. `liveViewer` still checks its
    expiry at use.
- **Admission.** A viewer method is admitted only in a unary route invocation whose caller passes
  the same test as Browser's `scopeOf`: `access === "embed"`, `scope === "org"`, and a non-empty
  `conversationId`. The host builds `DeviceAccessScope` `{orgId, accountId, conversationId}` from
  that caller, and any scope field the child sends that differs refuses the call. The methods are
  `streamTicket`, `addNetworkHosts`, `answerHandoff`, `grantLoopbackPort`,
  `revokeLoopbackPort`, `loopbackPorts`, `siteGrants` and `revokeSiteGrant`.
- **Tool `loopbackPorts`** uses the live call identity, as tool `siteGrants` does (PR 2a).
- **Viewer `request`.**
  - It is admitted only in such a route, for a declared service.
  - The host forces `ifRunning: true` and runs the backend's panel path with `caller.viewer`.
  - The child sends the route placeholder, never a call.
  - It is awaited before the route replies.
- **As built (PR 3b).**
  - The route deadline is a separate `route.deadline` that the device access broker's
    `remainingMs` reads with `Invocation.deadline`, not the invocation's own deadline: other
    isolated unary routes keep their 60 s ceiling.
  - Viewer `request` refuses a route without a verified viewer, and its body is at most one chunk
    beside the frame (no upload): a panel request is a small command.
  - The broker runs each viewer method through a host-only route device access (a module-private
    `WeakMap` read by `routeDeviceAccessOf(ctx)`, never a property of the ctx an extension gets)
    that builds the revision's `ctx.deviceAccess` with the route's viewer and deadline in `caller`.
  - The route deadline counts from the request's receipt (the dispatcher's `onRequest`), in process
    too: the in-process ctx reads it from the request like the viewer. Under it a loopback refresh
    takes `min(8 s, remaining - 1 s)`, so a committed grant or revoke answers before the deadline.
  - Admission also refuses an embed caller whose `exp` has passed at use.
- **As built (PR 3b'): the viewer scope form of `request`.**
  - `ctx.deviceAccess.request(at, req)` takes a `DeviceAccessScope` instead of a tool call. The
    backend accepts it only with `caller.viewer` and `caller.routeDeadline`, with the scope equal
    to the viewer's org, account and conversation field by field, a live binding and session; else
    `not_owner`. It always runs `ifRunning`, with `timeout(min(timeoutMs, remaining))` as its
    signal. In process and brokered the same backend check runs; the child only sends the scope.
  - Browser's tool call path requires the live tool call: a call object that is not one is refused,
    so no synthetic `ToolCallContext` reaches the daemon.
  - An `ifRunning` request (a panel's, a handler's, a watcher's) binds no device to a conversation
    without one: `not_running`.
  - The request also follows the route's abort signal (the client left, the invocation ended):
    the dispatcher's request signal in process, the brokered call's signal for a child, linked
    with the cut timeout. A child passing a scope outside its route refuses `not_owner` with the
    kernel's text, as in process.
- **No loopback grant from a tool (finding g).** The broker refuses `grantLoopbackPort` in any
  invocation that carries a `toolCall` or `watchCall`. It does not rely on the backend's
  `currentExecutionClaim()` guard, whose AsyncLocalStorage is absent in broker dispatch.

## Errors that cross the broker (PR 3b)

`DeviceAccessError` crosses as in PR 2. In addition, a fixed allowlist of `ApiError` codes crosses
per method, as a result value `{kind: "api", code, status}`.

- The status is the code's registered HTTP status from `errors.ts`.
- The message is a fixed text per code, not the backend's.
- The child rethrows it as an `Error` named `ApiError` with that `code`, `status` and message, which
  Browser's `refusal()` already matches by name.

| Method | Code | Status |
| --- | --- | --- |
| `addNetworkHosts` | `device.network_not_allowed` | 400 |
| `answerHandoff` | `question.not_found` | 404 |
| `answerHandoff` | `question.already_answered` | 409 |
| `answerHandoff` | `forbidden` | 403 |
| `answerHandoff` | `validation_failed` | 400 |

- **Everything else**, including an allowlisted code from another method, `TypeError` and any
  other error, collapses to `refused`.
- **Wildcards:** the child checks the `addNetworkHosts` wildcard itself and throws the same
  `TypeError` before any frame, because that check is pure input validation.
- **Tests:** each row crosses with its status, a listed code from an unlisted method is refused, and
  an unlisted code is refused.

## Panel refresh within the route budget (PR 3b, PR 3c)

Today the grant route can take about 55 s:

- `grantLoopbackPort` awaits the backend's service refresh (`REFRESH_TIMEOUT_MS`, 30 s,
  `device-access.service.ts` 169).
- Then Browser's `refreshLoopbackPorts` waits up to 20 s (`LOOPBACK_REFRESH_WAIT_MS`) plus a last
  5 s request.

The new split keeps the worst case under the 30 s budget:

| Step | Bound |
| --- | --- |
| Route entry, guard and dispatch | < 1 s |
| `grantLoopbackPort` / `revokeLoopbackPort`: the transaction plus the backend refresh, clamped to 8 s when the call carries a route deadline | ≤ 9 s |
| Browser refresh: `loopbackPorts` plus `request` attempts, `LOOPBACK_REFRESH_WAIT_MS` = 12 s plus a last request of 5 s | ≤ 17 s |
| Reply | < 1 s |
| **Worst case** | **≤ 28 s** |

- **Kernel:** the broker passes the route deadline into the backend call, and the backend's refresh
  timeout becomes `min(REFRESH_TIMEOUT_MS, 8 s)` when a route deadline is present. In-process calls
  keep 30 s.
- **Browser:** `LOOPBACK_REFRESH_WAIT_MS` becomes 12 s. The `stream-ticket` route awaits its
  refresh (wait 0) inside the route with the route placeholder instead of starting it unawaited, and
  `refreshLoopbackPorts` no longer builds a synthetic `ToolCallContext`.
- **Hard backstop:** the 30 s deadline still refuses any call that runs past it. A refresh that does
  not finish in time answers `applied: false`, as today.
- **As built (PR 3c, plugins#544, Browser on core rc.227).** `refreshLoopbackPorts` passes the
  panel route's `DeviceAccessScope` to `ctx.deviceAccess.request` (3b′) instead of building a
  tool call. `LOOPBACK_REFRESH_WAIT_MS` is 12 s; the stream-ticket route awaits its one refresh,
  and the grant and revoke routes keep theirs inside the 30 s route budget, so an isolated
  revision's device access ends with the route. Browser requires plugin SDK `^0.1.0-rc.136`. It
  ships in the plugins release of plugins#542 (Browser 0.1.0-rc.34).

## PR split and release order

1. **PR 3a (core):** the backend lookup comparison, the change history migration with RLS and its
   triggers, async `ListingHost.history()`, the production `ListingHost`, and tool `loopbackPorts`.
2. **PR 3b (core):**
   - the route field (caller, viewer, deadline) and the explicit `caller.viewer`;
   - the eight viewer methods and viewer `request`;
   - the error allowlist;
   - the broker's tool-invocation refusal of `grantLoopbackPort`;
   - the route-deadline refresh clamp.
3. **Release:** a core release containing PR 3a and PR 3b goes through the release line via the
   coordinator.
4. **PR 3c (plugins):** the Browser change, pinned to that core release. Its in-process behaviour
   only shortens the refresh wait and awaits the stream-ticket refresh. It ships after the core
   release because the isolated path needs PR 3b.

The wiring design's PR 4 carry-overs are unchanged.

## AGENTS.md rules touched

- Migrations: plain SQL, `IF NOT EXISTS`, and the new org table ships, enables and forces its RLS
  policy in the same migration.
- Multi-replica: change history lives in PG. No viewer, caller or listing state outlives an
  invocation, and no ALS value crosses the broker.
- Extensions: fail closed. A refused, mismatched or stale listing never becomes an empty success,
  and the child supplies no scope.
- Device access: only the acting owner on their own device. The route scope comes only from the
  kernel's guard.
- Tests: unit tests are listed. The trigger column coverage and the error allowlist each have a
  test that fails on a gap.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
