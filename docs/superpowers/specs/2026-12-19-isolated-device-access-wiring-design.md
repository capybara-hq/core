# Device access in the isolated child (5.1e wiring)

For #1519, 2026-12-19. This design wires `ctx.deviceAccess` into the isolated child, so the
callers P5.1 needs (Browser and Local Agents) can run on the isolated tier. It builds on the
[method inventory](2026-12-16-device-access-inventory-design.md) and the
[listing component](2026-12-18-isolated-browser-device-listing-design.md). It follows the
5.1e row and the device-access method table of the
[permission model](2026-12-04-extension-permission-model-design.md#device-access-and-dial-in).
Marking the family isolatable stays with 5.3a. Until then, only the test seam admits it.

## Decision

The child never supplies authority. Each `ctx.deviceAccess` call in the child becomes one broker
call, `deviceAccess.<method>`. The host runs the call through the revision's own kernel
`ctx.deviceAccess` (`create-ctx.ts` 1462–1587). That path keeps the declaration checks, the
per-key permission lease, owner-only backend checks and withdrawal. The host replaces every
scope argument with the original host object it bound to the current invocation. A scope is a
tool call, a viewer `DeviceAccessScope` or a person handle. The child sends an opaque reference
or nothing. No owner, org, account, conversation, root, deadline or permission ever comes from
child data. A refusal before dispatch performs no backend call.

## Methods opened (only real callers, per the 2026-12-18 trimming)

| Caller (plugin, entry) | Methods | Scope the host substitutes |
| --- | --- | --- |
| Browser tools (`browser.ts`, `index.ts`) | `ensureService`, `request`, `reportBlockedHosts`, `loopbackPorts`, `requestSiteAccess`, `siteGrants` | `scope.toolCall`: the original `ToolCallContext`, live by identity (`call-scope.ts` 118–139) |
| Browser embed routes (`routes.ts`) | `streamTicket`, `addNetworkHosts`, `answerHandoff`, `grantLoopbackPort`, `revokeLoopbackPort`, `loopbackPorts`, `siteGrants`, `revokeSiteGrant` | `DeviceAccessScope` derived by the host from the verified route caller. The caller must be org `embed` access with a conversation. Otherwise refuse, as `scopeOf` does in process |
| Local Agents target and page (`target.ts`, `page.ts`, `refresh.ts`, `device-link.ts`) | `personalDevices`, `ensureHostService`, `hostRequest` | the person handle behind the 5.1d `PersonReference` handle id; `personalDevices` takes the org and account of that same invocation |
| Local Agents setup (`index.ts`) | `onServiceEvent` | setup callback, see below |

`stopHostService` and `request` from a person scope have no isolated caller, so they stay
refused. The child proxy rejects any method outside this table without sending a frame.

## Binding and references

- **Tool calls:** the host already keeps `scope.toolCall` per invocation (`revision.ts` 1589).
  The child's `call` argument must be the invocation's own placeholder. Any other value is
  refused. An invocation that is not a tool call refuses tool-scoped methods.
- **Embed routes:** when the HTTP route invocation starts, the host builds the
  `DeviceAccessScope` from the authenticated route caller (`RouteCaller`) and keeps it only on
  that invocation. Child scope fields are ignored, and any mismatch with them refuses.
  `loopbackPorts` from a route keeps the listing component's rules (bind once, one read at a
  time, seal on parent end, recheck before delivery). This is where `loopback-listing.ts` gets its
  production `ListingHost`.
- **Person:** the 5.1d `PersonReference` (`codecs/conversation-target.ts` 32–82) resolves the
  handle id to the original handle and checks `personOf` again at use. UI component queries that
  carry a person handle get the same reference in the 5.1d style. `deviceId` is data: the
  backend's owner-only and personal-device checks decide.
- References are per invocation and live in `Handles` (`revision.ts` 143–200). They are torn down
  by `scope.cleanup`, never pooled across invocations, conversations or replicas. No process
  memory outlives the invocation.

## Fail-closed rules

1. **Admission:** `assertIsolatedSection` keeps refusing `permissions.deviceAccess` unless the
   test seam flag `deviceAccessFixture` names the plugin. 5.3a replaces that flag with the
   catalog marking.
2. **Per call:** the broker refuses when the signal, `scope.signal` or `authoritySignal` is
   aborted, or when the revision is no longer current. Results are discarded unless the call is
   still admitted at reply (`broker.ts` 485, 1516). Withdrawals (`revokeLoopbackPort`,
   `revokeSiteGrant`) keep their in-process exemption from the live permission only. Every
   declaration, ownership and invocation check still applies.
3. **Errors:** a `DeviceAccessError` crosses as `encodeDeviceBrokerError` /
   `decodeDeviceAccessError`. The code is kept. `details` is kept only for `host_consent_missing`
   with a reason in `DEVICE_CONSENT_REFUSAL_REASONS`. Any other error becomes
   `IsolatedRpcError("refused")` with no message, cause or stack.
4. **Sizes and deadlines:**
   - Request and response bytes (`request`, `hostRequest`) and reviewed service files
     (`ensureService`, `ensureHostService`) travel under Credit, within the existing body ceilings.
   - Each call is bounded by the invocation's `parentDeadline`.
   - `streamTicket` returns the single-use ticket only, bound to the host's viewer scope.
5. **`reportBlockedHosts`:** the SDK returns void. The child sends the report as an ordered
   frame on the invocation stream. The host applies it before it accepts that invocation's
   result frame, so a tool result never overtakes its own report. A report never grants a
   connection.

## `onServiceEvent`

Setup registers a `{ kind: "service.event", id, service }` callback in the child ledger, the same
way as `bus`. Registration is sealed after setup. The host calls the revision ctx's
`onServiceEvent(service, …)`, which keeps the `host_not_declared` check, the
`permissions.deviceaccess.host:` gate and the revocation withdrawal (`create-ctx.ts` 2102). It
forwards each event with `send(id, [event], { orgId }, { orgIngress: true })` through a bounded
queue. The callback cannot outlive the revision.

## Realm placement (needs a security ruling)

`permissions.deviceaccess.host:*` is `fullAccess` in the **device** realm. The service runs as
the person outside the device sandbox, and isolating the server does not change that. Local Agents
therefore needs an isolated server together with an acknowledged device-realm grant, as Browser's
client needs `browserFullAccess`. Proposal: allow a device-realm full-access acknowledgement next
to an isolated server realm, and add a seam flag `deviceFullAccess` in the harness. Moving the
other three device-access families to an isolated surface must fix the prefix slice in
`execution-realm.ts` and `realm-retirement.ts`, which drops a character for keys without a colon.

## PR split (each with its own security review)

1. Seam and admission: `deviceAccessFixture`, a refusing child proxy and refusal with zero
   dispatch for every method and for each forged scope.
2. Tool-scoped methods, error codec, credit for bytes and files, `reportBlockedHosts` ordering.
3. Embed-route scope, the production `ListingHost` and the remaining viewer methods.
4. Person references for target and UI query invocations, the three Local Agents methods, and
   `onServiceEvent`.
5. Container evidence on the real isolated tier: Browser and Local Agents fixtures on two
   replicas. Revocation mid-call, owner mismatch and an expired grant are all refused. The
   plugins-side isolated tests follow from this PR.

## AGENTS.md rules touched

- Device access: only the acting owner on their own device. Host stops are owed transactionally
  (unchanged, provided by #1556 phase 1). Fail closed on isolation failure or stale authority.
- Extensions: each revision runs under its own grant, with no in-process fallback. Org calls carry
  effective config.
- Multi-replica: no process-memory state beyond one invocation. Shared grants stay in PG and Redis.
- Tests: unit tests are listed, and the container evidence lives in the `container` project. No
  fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
