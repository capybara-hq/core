---
name: writing-device-providers
description: 'Use when changing the kernel side of device-provider@2, provider declarations, OperationRules, exec intents keyed by tag, command admission and cancellation, dial-in, owner consent, services, sandbox leases, file systems, isolation or the runDeviceProviderConformance suite.'
---

# Devices and sandboxes in the kernel

`device-provider@2` is a multi, brokered, org-scoped extension point. Several providers can
serve the same org. Only the kernel consumes them. Conversations and their sub-agents share
the device's files and instance through `SandboxService`. Read
`packages/plugin-sdk/src/device-provider.ts` for the contract and the official
[provider READMEs](https://github.com/capybara-hq/plugins/tree/main/plugins) for deployment details.

## Rules from AGENTS.md

- Keep a device bound to its provider for life. If it is unavailable, retain the files and
  instance. Never substitute another provider. Scope every lookup to the authenticated org.
- Only the acting owner can widen access on their own device. Use interactive human decisions
  and scoped automatic grants. Enforce local login limits independently on the machine.
  Only platform plugins can run host services. Owe dependent stops transactionally.
- Keep command review and outside-write checks fail closed. Enforce each call's `OperationRules`
  for writes and network access, terminate descendants on abort and never publish the Docker socket proxy
  on a host address. Keep secrets and other orgs' identifiers out of logs and errors.

### Site access and viewer authorization

- Remote site actions require the owner's own device and a declared
  `permissions.deviceAccess.siteAccess` capability. Use `requestSiteAccess` only for site
  actions. Bind one-time approval to the exact action, canonical origin and tool call.
  Explicit web approval can remember one action at that origin for that root conversation
  for up to 24 hours. Unattended runs cannot use site approvals or remembered site grants,
  even with a task grant.
- Review the sandboxed service launch command and fail closed. Issue single-use viewer
  tickets and refuse deleted conversations. Start the stream with the kernel's viewer
  context from the ticket's conversation and root. Never accept that context from the panel.
  Keep stream frames out of Redis and PG.
- Owe the kernel's conversation-deleted notice in the deletion transaction. Deliver only
  to that device's running sandboxed services on its current instance. Never start or resume
  for delivery and never notify host services. Track acknowledgements per service. End delivery
  when all acknowledge, the device is gone, or the restore window has elapsed and the machine
  answered. Retry unreachable machines with backoff up to `NOTICE_MAX_AGE_MS`.

### Private Browser sessions

Follow the [Browser amendment in §6.6](../../../docs/superpowers/specs/2026-12-06-device-model-simplification-design.md).
Only the approved platform Browser revision can receive private scopes. Keep it sandboxed.
Treat `reportBlockedHosts` as untrusted observations. Validate the destination and ask the
verified owner separately for each eligible private host. Neither reports nor site decisions
grant network access.

Private navigation follows exact grant generations through every Browser upgrade that used
continuity. Replacing the scope of an older grant, revoking it or retiring it cuts off private
navigation for every descendant in that chain. A new review of the older revision cannot
repair those links. To restore access, review the currently installed Browser revision afresh.

Use a separate Chromium context and authenticated proxy per authorized conversation.
Retain the public network restrictions and allow only that scope's exact approved destinations.
Keep private destinations closed on the shared proxy. Never share login cookies across
contexts. Route tool calls and follow-ups by their trusted conversation and scope ID.
Use the verified viewer's exact conversation for the panel. Reject stale tabs, mismatches
and attempts by payloads, parents or sibling conversations to select another context.

For both sandbox and Browser, bind approvals to canonical hostname and port. Resolve once
and dial the checked numeric address. Check literals too. Before private matching, deny
metadata, link-local, loopback and all current device interface addresses including IPv6
and IPv4-mapped forms. Refresh interface addresses as they change. Fail closed on uncertainty.
Direct sandbox loopback remains open. Browser access to a local service requires a separate
live kernel grant for the exact conversation and port on `localhost`, `127.0.0.1` or `[::1]`.
No aliases. Expire each port independently. For loopback-only changes keep the scope,
credentials and context, close removed sockets before acknowledgement and publish new
ports only at commit.

Deliver all scopes in a single snapshot per service and enrollment. Renew with a new revision.
Duplicates never extend the lease. Enforce the 60-second maximum and individual port expiries
against wall and monotonic clocks. Deliver credentials only on a separate local control frame.
On narrowing, withdrawal, run or conversation end, enrollment change, disconnect or expiry,
close affected tunnels and detach contexts before acknowledging. Empty snapshots retire all
scopes. Preserve unaffected scopes and public traffic. Retry missing receipts. After 30 minutes
without tool or viewer activity retire even a remembered host's context. The next authorized
use starts fresh and may require login.

Reserve durable audit capacity before dialing. Record each successful private socket before
forwarding, including panel traffic. Retry the same event UUID for up to 24 hours. Validate the
authenticated enrollment, conversation, issued scope and exact host and port against 25 hours of
issued history. Acknowledge only committed events or exact duplicates. Aggregate unique events
per scope, host, port and server minute. Omit URL paths, credentials, content and inferred tool IDs.

## References

| Reference | When to open |
|---|---|
| [references/provider-contract.md](references/provider-contract.md) | File system vs instance lifecycle, UUIDv7 command identity, retries, stop delivery, E2B markers/intents/endpoint, and owner decisions/delegation |
| [references/dial-in-and-isolation.md](references/dial-in-and-isolation.md) | Dial-in devices (`capybara-device/10`, sign-in, WebSocket gateway, provider switch-off, relay, streams, reports) and isolated device providers (catalog rules, broker authority, deadlines, lanes) |
| [references/services-and-streams.md](references/services-and-streams.md) | Sandboxed and host services (`DeviceServices`), uploads/digests, host process containment, `service.event` delivery, and viewer stream holds |
| [references/lifecycle-and-security.md](references/lifecycle-and-security.md) | `SandboxService` leases, fencing, suspension, destruction, file resets, provider selection, background task jobs, Docker guard/proxy, and restricted write policy |

## Provider declarations and rules

Validate the five static booleans with `assertDeviceProviderDeclarations`. An owner is
required for `outsideSandbox` and `hostServices`. A declaration describes what the provider
can enforce. Check authorization separately on every use. A device report describes state
for people and cannot authorize work.

| Provider | `owner` | `outsideSandbox` | `privateHosts` | `egressAllowlist` | `hostServices` |
| --- | --- | --- | --- | --- | --- |
| device-local | true | true | true | false | true |
| device-docker | false | false | true | true | false |
| device-e2b | false | false | false | true | false |

Follow the [device model §5.2](../../../docs/superpowers/specs/2026-12-06-device-model-simplification-design.md)
with the [owner decision amendments](../../../docs/superpowers/specs/2026-12-13-remove-signing-design.md).
Pass effective `OperationRules` on each work call. `SandboxLimits` contains CPU, memory, disk
and maximum command duration. Network restrictions travel in the rules.

- **Owner device.** The machine's owner consents locally when connecting. Read the whole
  machine except `DEVICE_DENIED_SECRET_PATHS`, program state and other connections' state
  and working directories. Write only in the selected project, device workspace and temp.
  Without a project use `~/.capybara/workspace/<deviceId>` and temp. The owner confirms the
  exact project path. Extra directories last one conversation. Recheck canonical paths and
  protected writes even inside approved roots. Public internet and localhost are open.
  Unix sockets stay closed in the sandbox.
- **Device without an owner.** The platform or org consents by enabling the provider.
  `writeRoots: "instance"` applies with or without a project. Keep provider secrets out of
  the instance. Allow its own loopback. Public internet is open or restricted to an allowlist.
  The org can narrow the platform default. Refuse a provider lacking `egressAllowlist` when
  the org requires it. Apply current rules before use, including after recovery.
- **Private hosts.** Ask on first access only with `privateHosts`. Approve a canonical host
  for the run by default. Remember it only on explicit request for this org, owner and
  device until revocation or unlink. Audit decisions and access. Use the proxy and check
  every resolved address before connecting to that exact IP. Block private destinations
  without a grant, and refuse forbidden classes even for listed hosts. Never offer a
  metadata exception to the user. Docker and local must block metadata.
- **E2B residual** ([plugins#521](https://github.com/capybara-hq/plugins/issues/521)) —
  metadata service reachable, returns 401 without a token; full isolation not claimed.
  Count only an unauthenticated 401 with an empty body as this named residual, separately
  from passes and skips. Fail on any data or other status. Never request credentials or
  log response data.

## Tests

Use the kernel fake for lifecycle and dual-replica tests. It provides no isolation.
Run `runDeviceProviderConformance` from `@capybara-hq/testing` on each implementation and
`runDeviceServiceConformance` for services. Always exercise durable cancellation, retry after
lost replies and unseen tags. Never skip these cases for a provider. Cover paused E2B
cancellation and settlement before work and streams. Run live E2B only in an approved
environment with `CAPYBARA_TEST_E2B_API_KEY`. Otherwise record it as not run.
