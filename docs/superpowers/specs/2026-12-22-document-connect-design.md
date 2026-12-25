# Document connection policy (#2369)

Status: reduced scope approved by the maintainer on 2026-12-25. The larger design is parked (last
section).

## Policy

Every document the web proxy answers carries `connect-src 'self'`, plus one origin when browsers
reach the object store on an origin of its own. It covers fetch, XHR, EventSource and WebSocket,
and a request redirected to a refused origin. Development uses the same policy.

- The web origin serves the API, the event streams and, in Compose and personal deployments, the
  object store. Those deployments need no setting.
- `CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN` names the store's own origin: one http(s) origin, without a
  path, query, credentials or wildcard. A malformed value stops the web tier at startup. The origin
  never comes from a presigned URL, which would let its supplier widen the policy.
- An upload the policy refuses fails with `file.upload_blocked`, whose text names the variable.
- Client extensions get no further origin. They reach external services through their own server
  code.
- The nonce, safe mode, `/plugin-ui` embeds and shared HTML keep their own policies.

## What it does not do

Images and navigation stay open, so client code can still send data out through them. The policy is
one barrier beside the review of client code and does not replace it.

## Parked

Origins declared per client surface: declared in the revision, included in the review digest and the
approval, and returned by the kernel only for the entries approved, enabled and selected for the
caller, org and route. All scripts in a document share its policy, so a different set of origins
needs a new document. Take it up when a plugin needs a browser connection its server code cannot
make.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- The new variable is a deployment setting, not a replaced format, so `docs/deploy/upgrade.md`
  describes it.
- The web keeps depending on the kernel only over HTTP, and the store still enforces the upload
  size.
