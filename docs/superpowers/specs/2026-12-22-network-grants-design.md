# Structured network grants and pinned sockets (#2369)

## Decisions

P1 applies only to reviewed public-only sockets. For each permitted hop, use the existing
egress policy to check the complete DNS answer. For a normal HTTP or HTTPS outbound proxy,
CONNECT to one checked literal at the target port, with brackets for IPv6. Preserve the
original hostname for inner TLS verification, SNI and the application handshake. Keep proxy
TLS separate. On a proxied route with delegated resolution, or without a checked address,
fail before dialing with `socket_address_unpinned`. Never retry by name or bypass a proxy
on failure. Keep direct routes, ordinary upgrades, fetch, cancellation, deadlines and
revocation semantics unchanged. No provider onboarding is included.

P2 adds a dependency-free SDK rule with canonical host, explicit effective port and a
closed protocol value. Represent an opaque TCP tunnel as TCP only where explicitly
authorized. Never infer application protocols from ports. Keep exact names, permitted
wildcards and literal addresses distinct. Retain CIDR matching only where policy already
allows literal IP ranges. Validate at trust boundaries. Compare normalized values using
the shared host matcher, require equal port and protocol and intersect with the narrower
host. Stable keys include all dimensions. Invalid or unobservable requirements deny.

P3 changes consumers after contract review. Preserve the distinction between the platform
ceiling, org allowances, reviewed endpoint aliases, device owner decisions, command scopes
and automation grants. Path, method, address classification, exclusions and expiry remain
additional restrictions. Display-only declarations confer no authority. Bind approvals,
audit and dispatch to the same canonical rule. Convert stored grants once only where the
original evidence establishes an unambiguous non-widening rule. Otherwise invalidate the
authority and request new consent. Keep historical evidence inert. Reject incompatible
executors before dispatch. Coordinate consumer versions and bootstrap pins with release.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- SDK dependency direction and reports apply. Publish the contract with a changeset.
- Preserve per-operation enforcement, org isolation, transactional decisions, the five-second
  grant epoch bound and immutable applied migrations. Test both execution tiers.
