# Sandbox link v1 (K1b and K2 contract)

K2 starts one `listenLink({client, namespace, host, port})` per serving replica.
Pass its pod IP, port and `fingerprint` (Node X509Certificate.fingerprint256,
uppercase colon-separated SHA-256 of DER) in argv. K1b must require TLS 1.3,
compare the peer certificate pin before sending anything, and never reuse sessions
across connections. Use TCP keepalive with 10 s initial delay.

The shared argv suffix is the literal pod IP, decimal link port, fingerprint,
lane UUID and lowercase hex archive SHA-256, in that order. Fetch takes
`fetch` followed by the suffix. PID 1 takes the four Engine resource arguments,
`kubernetes`, the suffix and the decimal PostgreSQL port (0 disables PG).
Both read the projected token at `/var/run/capybara/token`. The worker must
present its 32-byte stdin credential on the local RPC socket within 5 s.
The entry consumes the credential locally before bridging raw RPC bytes.

Register immediately after pod creation, before waiting for Running (fetch is an
init container). Use `register({lane, podName, podUid, archive, postgres})` with
a fresh sandboxId, name and UID from the create response, the reviewed staged
archive Buffer (at most 64 MiB, ownership transferred), and optional PgLaneAttachment.
Never re-register a pod. The kernel reviews each projected token for audience
`capybara-sandbox`, exact sandbox namespace and SA `capybara-sandbox`, and both pod
extras. The two containers share a pod identity. Ordering and single use enforce
the protocol, with no assertion of separate container identities.

Each stream opens a new connection. Send one UTF-8 JSON object plus LF (16 KiB
total, no extra keys), then wait for the response before forwarding bytes.
The listener allows 128 pending connections, 5 s from TCP accept through review,
and one concurrent review per lane. Refusal closes without a response.

1. Fetch sends `{"lane":"…","stream":"package","token":"…"}`. Read raw archive
   through EOF, verify digest and enforce extraction limits before successful
   exit. One transfer only, 30 s idle timeout. A failed write ends the lane
   before RPC admission. Fetch verifies the packed bytes (64 MiB limit) before
   streaming gzip and tar into the empty volume (96 MiB inflated, 5000 entries).
   Failure at any point prevents worker startup, including a late gzip error.
2. Entry sends the same shape with stream `rpc`. Read one JSON line containing
   `secret` (32 random bytes as 64 lowercase hex digits). Keep it in memory only.
   All following bytes are raw worker RPC after local credential handling.
3. Immediately open `{"lane":"…","stream":"diag","secret":"…"}`. Read `OK\n`.
   Forward stderr including CPU samples as uint16 big-endian length and that
   many bytes (1–65535). A truncated frame ends the lane without emitting any
   part of that frame. The kernel splits complete frames into chunks of at most
   1024 bytes for the stderr reader. The kernel sends one NUL byte every 5 s.
   Reply with a zero-length frame. Both sides terminate on 15 s heartbeat
   silence. Diagnostic buffer exhaustion terminates the lane. Preserve bytes
   after response delimiters.

   On a failed startup check, entry uses the pinned RPC and diag handshakes
   solely to report one sanitized line (at most 384 bytes). No local sockets
   or worker start. The kernel sends byte 1 once the stderr reader accepts a
   complete allowlisted failure line. Byte 0 is still a ping. Entry exits 78
   on acknowledgement, link loss or a 5 s deadline, without reconnecting.
4. For each local PG connection use the same secret shape with stream `pg`.
   Wait for `OK\n`, then bridge raw PG including lease authentication. At most
   64 concurrent clients. Losing one PG connection only closes that client.

K2 awaits `ready` (null on early loss, otherwise use rpc as both input and
output, stderr as diagnostics). Enforce launch cancellation and the 30 s
post-Running deadline in K2. RPC and diag are single-use and loss of either
ends the entire lane. Entry must kill the worker and exit on loss, never
reconnect. K2 calls synchronous idempotent `destroy()` before any pod deletion,
including on abort. It fences pending reviews, destroys all lane streams and
settles `exited`. K2 still owes UID-preconditioned pod cleanup. Await listener
`close()` on replica shutdown to stop accepting and destroy outstanding sockets.

### Active sandbox readiness (K3 and H2)

Use the standard demand Pod with a 90-second active deadline. The init arguments
are `probe-init`. The main arguments are the four resource limits followed by
`kubernetes probe <podIP> <linkPort> <fingerprint256> <controlPort> <apiIP> <apiPort>`.
The kernel listens on both ports at its Pod IP. Only the configured link port
(default 7443) may be reached. The control port is ephemeral and must stay
outside the allow list. Probe mode checks the TLS 1.3 pin before and after the
negative controls. It never reads the token, registers a lane or starts a worker.
Both containers must exit successfully with the configured single-platform
manifest digest. Index resolution is outside this protocol.

The kernel needs the regular sandbox verbs and named reads of kube-system,
the sandbox namespace, the configured RuntimeClass, capybara-probe-runc,
capybara-probe-foreign and the capybara-sandbox-shape policy and binding.
Both test classes are dry-run only. A conforming request must pass. Removing
the class, substituting either test class or another image must trigger the
named policy. A hostPath must trigger the policy or explicit Pod Security
hostPath rejection. A defaulted missing class that passes admission blocks readiness.
No extra sandbox exec, Service or ConfigMap read is required.

Workers refresh the deployment's separate extension and device records every
ten minutes. A deployment UUID in `CAPYBARA_DEPLOYMENT__ID` is required. Devices use the fixed read-only
target file and DK1's own image contract. Kernel egress must permit the
configured control endpoints, DNS over TCP and UDP, and Kubernetes API access.
