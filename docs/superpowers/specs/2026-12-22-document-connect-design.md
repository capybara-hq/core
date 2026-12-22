# Document connection policy (#2369)

Build connect-src on the server for the authenticated document. Allow the exact required
kernel endpoints, including WebSocket origins where used, and explicit public object-store
endpoints for direct transfers on pages that need them. Derive these from trusted deployment
configuration. Never derive policy from a presigned URL supplied by a client.

A client revision declares exact secure origins per surface. Include them in the review
digest and approval. The kernel returns only the intersection of approved, enabled and
actually selected entries for the caller, org and route. Reject paths, credentials, broad
schemes and wildcard sources. No org-wide or installation-wide union. On unavailable
authority omit plugin origins and dependent entries. Preserve nonce handling, safe mode,
embed and shared HTML policies. Do not cache authenticated policy across requests.

All scripts in a document share its policy. Reload the document before switching to a
different source set or org. On revision invalidation stop dependent UI and refresh the
document. Existing browser responses cannot be retroactively rewritten. Server-side
authorization remains independently enforced.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Web reads kernel policy over HTTP. Preserve revision review, storage upload limits,
  sandboxed HTML and bilingual UI. Test browser enforcement and tenant separation.
