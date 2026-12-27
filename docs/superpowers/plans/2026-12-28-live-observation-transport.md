# Delivering live observations for local conversations

Refs #2410. Follow the [transport spec](../specs/2026-12-28-live-observation-transport.md).
The coordinator selects a separate binary channel and one server-selected window.
Neither the prototype nor installing a package enables observation. Keep terminal
evidence and resume reporting independent of this rollout.

## Contract and eligibility

1. SDK owner. Test malformed, duplicate, wrong-direction and truncated binary frames
   before implementing a standalone codec. Keep existing stream tag 1 unchanged.
   Use tag 2, version 1, kind, positive four-byte service generation and 16-byte
   incarnation, in that order. Use one byte for each tag or enum, network byte order
   for integers and canonical UUIDv4 identities on the application side. Exclude
   unsupported identities without coercion. Regenerate the SDK report and include
   a patch changeset. Review before consuming the public types.
2. Kernel owner. Select and revalidate scoped authoritative rows in batches. Test
   accepted delivery without a confirmed tree, interrupted consent, supersession,
   pending stops and cross-owner reads on two replicas. Check query plans, cursor
   progression through invalid rows and wraparound. Keep this path read-only.
3. Plugin owner. Test pure in-memory sampling against each driver's own evidence.
   Require the exact live tree and launch. Cover late output from an older turn,
   waiting for permission, replacement, exit and lost input. Do not advertise a
   state on drivers that cannot prove it. Keep the channel disconnected.

| Kind | Payload after 23-byte header | Total bytes |
| --- | --- | --- |
| 1 Register | Placement UUID and raw SHA-256 digest | 71 |
| 2 Retire | Empty | 23 |
| 3 Report | Challenge UUID, positive uint32 sequence, count, UUID and state per row | 44 + 17n |
| 4 Challenge | Challenge UUID, zero-based index, fragment total, count, UUIDs | 42 + 16n |

Only challenges travel toward the device. States 1 through 3 mean running, idle
and withdrawn. Limit every challenge fragment to what a reply can fit. At 1,024
bytes, 57 trees cost 954 bytes out and 1,013 back. At 64 trees the costs are 1,066
and 1,132. Charge malformed data before validation. Enforce aggregate limits in
the gateway even when every fragment passes the codec.

## Connection and authority

1. Kernel owner. Implement the Redis lifecycle under the authenticated lease.
   Distinguish the server connection generation from the service generation on
   the wire. Refuse stale generations, repeated sequences and unselected trees.
   Preserve each accepted row's original deadline across challenge changes.
   Exercise delayed cleanup, replay, expired records, Redis loss, withdrawal,
   rotation, contention and terminal races on two replicas. Read back only after
   scoped checks. Explicitly test a connection held open during shutdown.
2. SDK and gateway owners. Accept an optional literal true on ready only for the
   negotiated protocol. Verify old/new combinations with the real provider. Use a
   transport-only offer from a capable device and never persist it as a provider
   permission. Keep existing heartbeat and durable delivery unchanged. Enforce a
   single ordered validation lane with bounded queues. Measure normal replies and
   stop latency under saturation before allowing production traffic.
3. Device and plugin owners. Prototype a dedicated inherited duplex descriptor 4
   with a four-byte length prefix, leaving descriptor 3 for the existing lifeline.
   Test split and coalesced frames, overflow, close, service replacement and old
   daemons on supported operating systems. Never forward the descriptor to tools.
   Match supervisor identity before registering. Prove that no sampler can launch
   a service, revive a stopped process or initiate a scan. Require a new challenge
   after reconnect, even for a surviving service.

## Projection and rollout

1. Kernel and Web owners. Batch grouped and overflow reads. Test server rejection
   after revocation, expiry during a slow response, stale tab restoration and
   missed hints. Preserve pending actions, menu focus, filters and scroll. Review
   desktop and touch states with the shared sidebar owner before activation.
2. Coordinator. Require independent reviews, targeted suites, fast verification
   and current CI on each PR. Compare 1,024-tree reverse-order coverage and clock
   budgets against measured limits. Ship compatible readers before advertising.
   Verify package integrity, deployment health and reconnection before enabling
   an opted-in writer. Obtain owner approval for any changed host files.
3. Verify running, waiting, idle, disconnect, wake and stop on each supported
   driver. Record unknown states and reasons in the acceptance matrix. On failure
   disable negotiation, expire observations and retain existing terminal evidence.
   Never replay samples or relax authorization to recover a missing indicator.
