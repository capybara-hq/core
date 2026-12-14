# Desktop signing in the system browser

> **Superseded.** This document records an earlier design. Follow
> [Owner decisions and device grants](../specs/2026-12-13-remove-signing-design.md)
> for implementation and review.

Step 1 of [#1556](https://github.com/capybara-hq/core/issues/1556). Extends the
[device model](2026-12-06-device-model-simplification-design.md) and reuses the
[shell authorization handoff](2026-11-28-shell-external-authorization-design.md).

## What the owner sees

A MacBook shows a request to run a command on the owner's Mac mini. Electron cannot
reliably use the deployment's WebAuthn relying party. The card still shows the command,
target and lifetime. The owner selects **Continue in browser** (在浏览器中继续).
The MacBook's default browser opens the deployment, asks for sign-in if needed, shows
the exact request again and waits for an explicit Sign click. The owner uses a passkey
already pinned on the mini. The browser says the signature was submitted and the owner
can return to the app. The original card updates even if both windows stay visible.
The mini verifies the signed statement as usual. Nobody needs to visit the mini for
this approval. Initial enrollment and lost-key recovery retain their existing rules.

## Choosing the signing surface

Use the existing `useBrowserHandoff()` adapter. Both mobile and desktop offer
`openExternal@1`, so add an optional readonly `signingInBrowser?: true` field to that
capability alongside `returnScheme`. Only Electron advertises it. This is a routing
preference with zero authority. A forged flag can at most select the browser flow.
Read it through the reactive shell adapter, only after hydration. No user agent, OS,
window size, scheme or shell-kind checks. Require a callable opener and the exact flag.
Ordinary browsers, mobile web, native mobile and older clients without the field retain
today's inline flow. Ship core first, then update desktop to enable the feature.

| Desktop | Action on the computer displaying the card |
| --- | --- |
| macOS | Open the default browser via Electron's existing system opener. |
| Windows | Use the same opener and the registered HTTPS handler. |
| Linux | Use the desktop environment's default browser. Offer recovery if no handler works. |

No platform-specific credential API, local listener, new IPC method, app callback or
deep link. Reloading the original page would lose pending mutations and selected scopes.
This change covers statement signing. Device-link registration stays in its browser flow.

## One request through two sessions

1. Keep `SigningCard`'s current review and disabled states. Finish customization in
   the client first. Once the statement is final, a click starts
   `POST /api/v1/orgs/:orgId/signing-requests/:id/handoff` with the displayed challenge
   as a consistency check. The kernel loads the existing Redis request by authenticated
   account, org and id. Require a live pending request, matching challenge, personal
   ownership, active enrollment and current epoch, eligible keys, and a still-pending
   underlying approval where applicable. Check the deadline even when Redis retains
   the record longer. Never accept statement text, a destination or signing options
   from the shell. Return only `{handoffUrl, expiresAt}`.
2. Reuse the ticket primitives in `packages/kernel/src/handoff/handoff-tickets.ts`.
   Give signing a separate validated record, prefix and key space so OAuth and signing
   cannot redeem each other's tickets. Use 32 random bytes encoded as base64url with
   a masked `cap_` prefix, SHA-256 lookup and atomic Redis GETDEL. Bind purpose,
   configured origin, org, account, device, machine id and epoch, request id and challenge.
   The challenge identifies the review even when the request id is reused. Bind any
   approval id and external operation through that immutable request. Expire at the
   earliest of five minutes, answerBy when present, statement expiry and request TTL.
   Never extend a signing deadline. Rate-limit issuance per owner and request.
3. Build `/handoff/sign/<ticket>` under the configured public URL at the signing
   origin. Require HTTPS except for supported loopback development. Validate the exact
   origin against the deployment and statement, fixed path and ticket format before
   calling `openExternal` from the click's work. Reject credentials, query, fragment
   and arbitrary redirects. No session transfer. Use no-store and no-referrer on the
   handoff, no third-party resources, and mask tickets including nested login paths in
   logs. Keep links out of events, analytics, persistent caches and clipboard history.
4. The standalone auth page follows the existing safe local login-next flow. GET and
   link previews spend nothing. Once authenticated, POST the ticket once to
   `/api/v1/auth/signing-handoffs/redeem` with CSRF protection. Take before validation
   of account ownership, so even an account mismatch spends it. Enter the ticket's org scope
   at this entry point, check the account, membership and `signing.manage`, then
   re-read and compare all bindings. Return a public request view and the minimum
   authorized review context in the response body. Remove the ticket from the address
   after redemption. A refresh needs a fresh link. A ticket provides neither login
   nor approval. Do not disclose another account's identity or pending work on failure.
5. Render the shared review in browser-only mode, with no recursive handoff or edits.
   Resolve device, conversation, root conversation for sub-agent delegations, task and
   approval context from the originating records. For a reserved conversation show
   the new-conversation target from the bound operation without requiring a persisted
   conversation. Keep the existing permission checks. For outside execution obtain
   the actual `outsideExec` from the authorized approval view and recompute its digest.
   If context is unavailable or mismatched, stop. Recheck live pins, consent, scope
   and replacement information just as on the inline card. Display the destination
   device, action, full scope, prior grant impact and expiry before signing.
6. On explicit confirmation run `signStatement` with user verification required.
   The browser submits directly to the existing org-scoped
   `POST signing-requests/:id/assertion`.
   `reviewDelegation` rotates the nonce and challenge when the predecessor changes
   and clears staged proof. The locked assertion already checks the statement digest.
   A stale tab must return for fresh review. Preserve `SigningRequests.assert`, its verification,
   transaction, replay rules, signed operations and machine verification. Recheck
   authority and deadlines at submission. A ticket expires independently after
   redemption, while the original request deadline still applies.

All new routes are human-session-only. Use the org guard and `signing.manage` on
org routes and CSRF on writes. The desktop sees only the original public request,
link and status. Never expose `SignedApproval`, assertion bytes, a browser cookie,
host retry data or internal result records via status, IPC, URLs or stream events.

## Live completion and recovery

Show **Waiting for browser** in the pending card. Preserve its summary and existing
decline or dismiss controls. Disable concurrent starts and freeze edits during the
wait. Offer **Open again** with a fresh single-use ticket for the same live request.
Multiple tabs can review, but only the first accepted assertion counts. Spent links
cannot be reused. Dismissing stops the local wait and releases a pending retry. It
does not revoke a live request or undo a signature. Explain that distinction in the
card. An explicit denial uses the existing decision endpoint.

Use an owner-only, no-store `GET /api/v1/orgs/:orgId/signing-requests/:id/status`
with the original challenge in a required If-Match header. Return unavailable on
a mismatch so a later review of the same id cannot complete an earlier card. Return
only `pending | signed | unavailable` and the effective deadline when
available. Check live context and project only a verified response into signed.
Do not return the result object. For tool approvals check the verified response
bound to the still-pending approval. A tool delegation becomes active only at
decision time, so the active-delegation check in `result()` would be premature.
For other delegations require the current grant. Disappearance from the device
list proves nothing. Missing, expired, revoked, superseded and inaccessible requests
never report success.

No existing account hint covers this read. Use a dedicated `defineQuery` keyed by
org, account, request and challenge, fresh on start, with a two-second `refetchInterval` only
while actively waiting and visible. Refresh on focus, visibility return and reconnect
as in `ExternalAuthProvider`. Stop on terminal status, deadline, dismissal, identity
change or unmount. Ignore stale responses and cached success from earlier attempts.
Consume success once per mounted review, invalidate the same queries as inline signing
and call the existing `onSigned(request)` once.

- `useSigningRetry` resends the original operation once with the request id and any
  reserved conversation id. Never replay a mutation after navigation.
- `ApprovalCard` advances the selected requests and submits the original decision
  only after all required signatures. Preserve scope and selected hosts. The locked
  decision still checks every proof. A signature alone cannot approve the tool.
- Embedded cards refresh the relevant device, delegation and conversation state.
  Keep signature receipt distinct from machine acknowledgment and operation success.

| Failure | Recovery |
| --- | --- |
| Opener fails or disappears | Keep the request pending, explain how to retry or open the deployment in a supported browser. Never silently switch to Electron WebAuthn. |
| Wrong account, expired or spent link, lost redeem response | Sign in as the owner and start again from the card if still live. |
| Passkey cancelled or browser closed | Allow another explicit attempt on the live review or reopen from the card. No implicit denial. |
| No eligible passkey | Explain how to use a browser with a pinned key or follow existing on-machine recovery. |
| Network failure or lost assertion response | Show connection uncertainty, reconcile status before retrying. Never infer success from focus or browser close. |
| Deadline passed or context changed | Stop waiting, refresh the source and request a new review. Never sign a replacement automatically. |

## Removals use the same browser boundary

`DeviceApprovalsSection` currently constructs key and machine-consent removal
statements locally and collects assertions for DELETE. Their nonces are not Redis
request ids. Branch before preparation on desktop. Add an org-scoped
`POST signing-removals/handoff` accepting only a key id or a device id and consent
subject. Resolve the live owner-visible target, fingerprint, affected enrollments
and epochs server-side. Bind that snapshot and removal purpose in a separate
ticket variant with the five-minute limit. Redeem through the same browser page.
Revalidate the snapshot, show the exact target and reuse the browser's removal
preparation and DELETE flow. Exclude the removed key, review each affected machine
and keep all proofs in browser memory until the complete set is submitted. Abort
on target changes or partial collection. Keep existing atomic removal validation.

The desktop watches the existing account keys or machine consent query with the same
bounded refresh policy for up to five minutes, ending on confirmed revocation or absence of the exact
consent in a successful authoritative read for the same enrollment. Never treat a
failed read, missing consent report or lost device as removal. Consent DELETE queues
a signed operation, so wait for the machine report and show delivery pending meanwhile. Refresh all affected devices. On timeout
show current state and let the owner restart. No new removal result store.

## Ownership and step 2 outlook

**core** owns tickets, authorization, status, signing, the two web surfaces, i18n,
the SDK shell field and web mirror. **clients** owns the Electron capability field,
system browser dispatch and OS smoke tests. The device program, providers and mobile
client need no change.

Later, a separately reviewed capability may offer a machine-pinned, non-exportable
key backed by Secure Enclave on macOS, TPM on Windows or suitable secure hardware
on Linux. Require local user verification and shell-owned confirmation of the exact
statement. Define enrollment, recovery and verification separately. Keep the same
request identity and completion contract. Without suitable hardware or an enrolled
key, retain browser signing. Never silently downgrade after an explicit refusal.

## AGENTS.md rules touched

- Owner-only device access, short-lived bound consent, current enrollment and
  independent machine verification. No unattended authority or new model input.
- Nest injection, exported schemas and DTOs, org-scoped reads, session-only routes
  with reasoned human-only Platform exclusions. Shared Redis TTLs, locks outside
  transactions and existing transactional outbox for durable effects.
- Shell capability detection through `window.capybaraShell` in the adapter only.
  Design components, English and Chinese messages, query definitions and
  `useAppMutation`. Regenerate the SDK report and include a package changeset
  when implementing the public field.
- One app per integration file, dual replicas in the container project, checked-in
  test lists and deterministic waits. No visual baseline generation locally.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
