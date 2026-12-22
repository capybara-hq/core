# Device service uploads (#2485)

## Purpose

A cold dial-in start must deliver 64 MiB of service files on the default configuration.
The limit counts raw bytes in the entire spec. Refuse one byte more before transfer, with
the same size and remedy on either extension tier. Keep the negotiated frame size, admission
rules, RPC quotas, transfer counts and memory budgets unchanged.

## Coordinator decisions

1. Keep the digest-only probe where supported, the name-only status call and the inline
   form for small starts. Before sending files, measure the UTF-8 JSON request envelope,
   including the request ID, deadline, escaped paths, arguments, rules, placement and
   environment. Refuse an oversized control or manifest with an actionable message that
   names the limit and suggests reducing metadata. Never put arguments or values in errors.
2. The SDK plans a cold upload from trusted service fields and bytes. A large start uses
   sequential flat `service.upload` requests. Each carries a fresh transfer's UUID, service
   name, filesDigest, total raw bytes, next raw offset and a canonical base64 chunk.
   Require a matching ID and cumulative next offset in every acknowledgement. A final
   `service.ensure` carries the same name and digest and an upload reference with ID and
   ordered [path, byte length] pairs, including empty files. Only this request can start a
   service. No files, names or control data are inferred from an extension's step ticket.
   Bound each frame separately. Generate encoded data one chunk at a time.
3. Stage bytes only on the receiving connection. Check total, offset, remaining length,
   digest and name on every piece. Refuse an unknown continuation, duplicate, gap, mismatch,
   invalid path, ambiguous representation or excess allocation. Bound outstanding count
   and bytes, expire incomplete transfers and release them on disconnect. Consume a complete
   transfer once. Recompute the file digest on the assembled bytes before the ordinary
   service checks and launch. Staging cannot modify installed code, act as a cache hit or
   confer owner consent. A lost reply or connection change ends the operation.
4. On isolated placement, the kernel retains the only launch ticket. Upload pieces run
   under the original call's lifetime and authority, each with its own one-use relay
   capture on the same owner, enrollment, connection, lease and grant generation.
   Recheck before dispatch and after acknowledgement. The final launch uses the original
   capture and remaining deadline. On full access, device-local binds each request to
   the original connection and repeats admission. No automatic retry of a failed piece.
5. The host schedules isolated service file requests against the actual shared request
   budget. Use bounded FIFO waiting, cancellation, current quotas and exact frame charges.
   Keep reading cancellations. Do not hold a callback execution slot while waiting or
   charge a frame twice. A request that can never fit is refused. Other RPCs retain
   their admission rules. Child pacing still reduces bursts. Waiting cannot extend
   deadlines, bypass memory reservations or guarantee progress after authority loss.

## AGENTS.md rules touched

- Device access remains owner-only. Host services still require exact consent, placement
  and the local ceiling. Service rules and network grants are unchanged.
- A replica holds no cross-request upload state for the device. The machine owns its
  socket's transient bytes and the host's quota stays local to its existing RPC peers.
- Update the SDK report and changesets with the contract. Test with real dial-in,
  deterministic budget and lifecycle cases, including cancellation. Use no fixed sleeps.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
