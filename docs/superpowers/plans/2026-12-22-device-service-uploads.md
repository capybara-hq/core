# Service file delivery (#2485)

See [the design](../specs/2026-12-22-device-service-uploads.md). The coordinated local
test window covers serial verification on the development Mac. The deployment line owns
all three load hosts and release #2507.

| Wave | Owner and risk | Files and interface | Evidence |
| --- | --- | --- | --- |
| 1 | SDK owner, high | plugin-sdk device service planner, operation list and API report | Exact envelope bounds, ordered chunks, empty files, metadata overflow, acknowledgements |
| 2 | Device owner, high | device staged session and services, consume the SDK upload form | Complete once, verify digest, reject invalid order, scope to socket, free on close and expiry |
| 2 | Transport owner, high | kernel provider-transports/local, isolated-device-calls, dial-in schemas | Same pin and deadline per piece, final launch only after acknowledgement, no launch after cancellation |
| 2 | RPC owner, high | kernel isolated RPC, lanes and device access broker | Shared quota, cancellation and lower settings, ordinary overload, release all reservations |
| 3 | Coordinator, high | SDK ceiling, service validation and integrated dial-in tests | Cold 64 MiB through child, broker and device on defaults, one byte over rejected on both tiers |
| 4 | Plugin owner, high | plugins/device-local provider and frames, released SDK | Cache probe, actual full access preflight, multi-frame delivery, connection loss |
| 5 | Coordinator, high | Core bootstrap pin and generated metadata | Validate plugin integrity, release and check the pinned path |

Review the contract before consumers. Integrate and review the core changes together
before publishing the raised ceiling. Release the official plugin against that SDK and
then update the pin. Each repository uses its own required checks. Confirm the exact
release artifacts and record acceptance before closing the issue.
