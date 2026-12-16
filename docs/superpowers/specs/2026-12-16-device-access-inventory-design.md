# Device access method inventory and wire validation (5.1e)

## Decision

The [extension permission design](2026-12-04-extension-permission-model-design.md) includes
all three loopback operations. The [P4 amendment](2026-12-16-device-model-p4-cleanup-addendum.md)
keeps them under #1427. Follow the SDK and the in-process wrapper at #2133. Prepare an
internal exhaustive inventory and the first pure validators while device access stays
unavailable to isolated extensions. No production dispatch or SDK changes are part of this
unit. The inventory cannot authorize a call.

## Source of authority

Classify the wrapper precondition separately from the backend decision. The group must be
declared. Use the SDK method names and derive local parameter and result types from
DeviceAccessCtx. Never accept a serialized local context. The eventual host resolves the
caller and scope from its own live records. A wire reference alone proves no authority.

| Methods | Wrapper precondition | Scope, framing and completion |
| --- | --- | --- |
| ensureService | Named service | Owner tool call, unary, reviewed service files under Credit |
| request | Named service | Tool call, bounded byte response under Credit |
| ensureHostService | Named host service | Tool or person, unary, reviewed files under Credit |
| hostRequest | Named host service | Tool or person, bounded byte response under Credit |
| onServiceEvent | Named host service at dispatch | Setup-only synchronous registration, disposable callback, bounded event delivery |
| stopHostService | Withdrawal | Tool or person, declared host service, unary |
| personalDevices | Any live service | Verified account and org, unary |
| reportBlockedHosts | Any live service | Tool observation, SDK returns void, completion sequencing reserved |
| streamTicket | Any live service | Verified viewer scope, short-lived single-use ticket |
| addNetworkHosts | Any live service | Owner scope, unary, preserve current backend refusal |
| answerHandoff | Any live service | Owner scope, matching pending handoff, unary |
| grantLoopbackPort | Loopback permission | Attended owner panel and exact port, unary |
| loopbackPorts | Loopback permission | Scoped owner and service, unary read |
| revokeLoopbackPort | Withdrawal | Scoped owner, declared capability and service, exact port, unary |
| requestSiteAccess | Site permission | Owner tool, asynchronous action retaining the handoff |
| siteGrants | Site permission | Owner scope, unary read |
| revokeSiteGrant | Withdrawal | Scoped owner, declared capability and service, exact site and action, unary |

A withdrawal can remove existing authority after loss of the corresponding live permission.
All declaration, ownership, invocation and backend checks still apply. Never turn withdrawal
into a general permission exemption. An any-service check cannot prove a named grant. Review
partial withdrawal with two services before any wiring. A blocked-host report cannot grant a
connection. Resolve the SDK void return and host completion order before adding that RPC.

## First validators

Keep the initial method table and parsing code in a private kernel module. No code imports
it at runtime outside the focused tests. Validate a loopback listing request as a closed
object with exactly method (loopbackPorts), reference (32 lowercase hex characters, as for
target handles) and service (SDK service name). A reference is opaque. No client-supplied
owner, org, device, conversation, deadline, permission key or grant may enter the request.
Use the existing control frame ceiling and strict JSON checks. Accept an empty result or a
dense array of at most LOOPBACK_MAX_PORTS_PER_SERVICE entries in strictly increasing port
order. Each closed LoopbackGrantView has an integer port from 1 to 65535, an SDK source,
a canonical UTC ISO string as emitted by the backend and the database flag derived from
LOOPBACK_DATABASE_PORTS. Reject inconsistent flags, overflows and malformed dates. Parsing
cannot establish liveness. Later dispatch must enforce independent expiry against trusted time.

Use the existing device error parser, admit only the access variant and preserve SDK
DeviceAccessError semantics. Accept details only on host_consent_missing and only the
runtime SDK reasons. Preserve absence of details. Refuse prompts, unrelated variants,
unsafe diagnostics and unknown keys. Never copy a cause or stack across the boundary.

## Deferred gates

Before wiring, independently review host-issued handles bound to role, active revision,
invocation, owner, org, device, service, action, lifetime and current permission. Require
positive and negative cross-replica evidence, revocation and abort handling, host stops
owed transactionally, bounded subscriptions, credit, ticket expiry and exact Browser
conversation separation. Prove rejection with zero dispatch. Keep 5.3a separate.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Preserve the kernel to SDK dependency, existing grant checks, RLS scope and device ownership.
  No new application entry point, module registration, migration, public API or eligibility.
- Use English, listed pure unit tests without an app or database, and a kernel changeset.
