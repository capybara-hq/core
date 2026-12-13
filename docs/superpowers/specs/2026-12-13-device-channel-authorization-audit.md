# Device channel authorization audit

Scope: core `origin/main` d333a863f, plugins `origin/main` 99a62fdd. I only read code. I sent no
requests to any running system and edited nothing in either repository. Paths are relative to
`core/packages/kernel/src` unless they start with `device/` (core `packages/device/src`),
`sdk/` (core `packages/plugin-sdk/src`), `device-local/` (plugins `plugins/device-local/src`) or
`local-agents/` (plugins `plugins/local-agents/src`).

Trust model under review: the server is trusted. Everything that comes over a device channel is
untrusted and may act only for its own device and that device's owner. This covers the
`capybara-device` dial-in WebSocket and its HTTP sign-in, the device-local relay, host-service
frames and the local-agents daemon relay.

Status values: **enforced**, **missing**, **unclear** (not proven either way by reading).

---

## 1. Inventory: everything reachable with a device credential or over a device channel

### 1a. HTTP and WebSocket entry points

| # | Entry point | Guard / credential | Bound to device, account, org? | Org scope at entry and RLS | Status |
|---|---|---|---|---|---|
| 1 | `POST /api/v1/device/authorize` (auth.controller.ts:74-82) | `@Public`, CSRF header, `device-authorize-ip` throttler (infra/throttler/named-throttlers.ts:177) | Nothing is bound yet. The body is strict and bounded (dial-in/dto.ts:8-17) and stored only in Redis with the code's TTL (auth.service.ts:217-254) | No DB access | enforced |
| 2 | `POST /api/v1/device/token` (auth.controller.ts:84-92) | `@Public`, `device-token-ip`. A device code is 32 random bytes and only its sha256 is stored (auth.service.ts:221-222). The credential is handed out once, by get-and-delete (auth.service.ts:52-70) | The grant carries the org and device the person confirmed | `withOrgScope(grant.orgId)` (auth.service.ts:276) | enforced |
| 3 | `POST /api/v1/device/logout` (auth.controller.ts:94-100) | `@Public`, `device-token-ip`. Holding the credential is the authority | Revokes only the machine its credential names (auth.service.ts:472-479, machines.ts:612-650) | `asPlatform` lookup marked `org-filter`, then `withOrgScope(machine.orgId)` | enforced |
| 4 | `GET pending`, `GET providers`, `POST confirm`, `POST deny` (auth.controller.ts:102-154) | `@SessionOnly`, `device-code-account` throttler. `confirm` and `providers` also need `agents.use` (auth.service.ts:341, 398) | `confirm` binds the machine to the confirming person's own live personal device (auth.service.ts:529-541) or to a new device of theirs | `withOrgScope(body.orgId)` | enforced. `deny` checks nothing beyond knowing the code (auth.service.ts:482-486); see G12 |
| 5 | `GET /device/connect` (dial-in/routes.ts:97-165): WebSocket upgrade | Bearer `cap_dev_…`. Embed tickets are refused (routes.ts:110). The credential is checked live before the upgrade and again with the socket paused (gateway.ts:1341-1415) | Identity = (machineId, orgId, deviceId, accountId) from the credential row. The row must be unrevoked, the device live, the org not deleted, the account active and still a member (machines.ts:193-219). Re-checked every 60 s (gateway.ts:111, 1033-1052). No device or org id is ever taken from a frame | `asPlatform` credential lookup marked `org-filter` (gateway.ts:1343), then every socket listener runs `withOrgScope(identity.orgId)` (gateway.ts:373-378). RLS applies to `device_machines`, `devices` and so on | enforced. **No connect throttle** (G9) |
| 6 | `GET /device/stream?ticket=` (device-access/viewer-routes.ts:67-90) | Single-use 192-bit ticket. `device-stream-ip` applies only when a trusted proxy is configured (viewer-routes.ts:31-34) | The ticket record is minted only for the owner of both the conversation and its personal device, and re-checked while open (device-access.service.ts:943-1021). The browser socket itself is not tied to that person's session | n/a (Redis record) | enforced, with a residual risk (G14) |
| 7 | `GET /internal/device-stream/:ticketId` (viewer-routes.ts:92-115) | MAC over (ticketId, time) plus once-only claim | Replica-to-replica only | n/a | enforced |
| 8 | `/api/**` with a machine credential | `AuthGuard` accepts only `cap_pat_` / `cap_svc_` tokens or the session cookie (identity/auth.guard.ts:158-160). `DialInMachines.authenticate` has exactly two callers, both in the gateway (gateway.ts:1035, 1344) | A machine credential is never a `Principal` (machines.ts:82-83) | n/a | enforced |

### 1b. Frames the kernel handles from the machine (dial-in envelope, gateway.ts)

| # | Frame | Validation | Binding | Effect | Status |
|---|---|---|---|---|---|
| 9 | Any text frame | Strict envelope parse within the negotiated cap (gateway.ts:472; sdk/dial-in.ts:101-130, 156-166). The ws server's `maxPayload` = `devices.dialIn.maxFrameBytes`, and an oversized frame closes the socket with 1009 (routes.ts:85-87) | n/a | Bad frames close the socket with 4400 | enforced |
| 10 | `hello` | Protocol must equal the provider's (gateway.ts:488). Consent and keys are parsed strictly (gateway.ts:499-514). `program.*` labels are at most 64 chars and ids at most 128 (sdk/dial-in.ts:101-130) | Lease per device, newest connection wins (gateway.ts:810-883). `recordConnect` is keyed by the authenticated machineId (machines.ts:267-341) | Writes version, OS, arch, bootId and runId. Clears `logged_out_at`. Deletes the device's host-service placements when the runId changed. Owes stop deliveries | enforced |
| 11 | `event` with `type: consent` | Strict `parseDeviceFrame` (gateway.ts:546-559). Stored only when the epoch is new or the revision is higher (machine-consent.ts:59-61) | Own machine row, under the device's authority lock (machine-consent.ts:103-157) | Audit row, device epoch bump, stop of withdrawn host services owed. The kernel uses the consent **only to refuse** (`hostServices: "never"`, device-access/host-gate.ts:42-44). It never widens kernel authority | enforced; no rate limit (G10) |
| 12 | `event` with `type: keys` | Strict parse, at most `DEVICE_PINNED_KEYS_MAX` | Own machine. Signature checks use only keys that are both pinned and registered live to the same account with a matching fingerprint (signing/signing-requests.service.ts:1176-1188) | A new epoch revokes the device's delegations, clears the project and private-host signatures, and owes a renewal job (machines.ts:360-458) | enforced; no rate limit (G10). Removed together with signing |
| 13 | `event` with `type: signature.refused` | Strict parse | Own device | Writes one `device.signature_refused` audit row per event (machines.ts:460-474) | missing rate limit (G10). Removed together with signing |
| 14 | Other `event` bodies | Not read by the kernel. Passed to the device's own provider `onFrame` with the kernel-authenticated `{machineId, connectionId, orgId}` (gateway.ts:726-766). At most 32 in flight (gateway.ts:109, 529-545) | The provider is re-read on every event | The provider decides | enforced at the kernel. See 1c |
| 15 | `res` | Accepted only for a request id marked taken **for this device** (gateway.ts:151-158, 773-802). Request ids are minted by the kernel | Device | Stored in Redis for the rest of the request's TTL | enforced |
| 16 | `stream-*` and binary stream-data | Per-socket stream table, credit-based. Data beyond the granted credit ends the stream (dial-in/streams.ts:160-176). Binary frames are accepted only after the ready agreed on them, within the cap (gateway.ts:436-465) | Socket | n/a | enforced |

### 1c. Provider and plugin handlers of device-originated data

| # | Handler | Validation | Binding | Status |
|---|---|---|---|---|
| 17 | device-local `onHello` (device-local/hello.ts:333-358, `decideHello` 80-151) | Strict `parseDeviceFrame`. `orgId` mismatch is refused (hello.ts:87, 342). `home` at most 4096 chars. Generation and runtime-identity checks | Keyed by the kernel's deviceId and connection info | enforced |
| 18 | device-local `onFrame` consent and keys (hello.ts:369-409) | Strict parse. Frames from any connection other than the recorded one are dropped (`isRecorded`, hello.ts:219-220) | Own device row | enforced |
| 19 | device-local `service.event` (hello.ts:184-207, 279-325) to `ctx.devices.serviceEvent` to kernel `ServiceEvents.record` (device-access/service-events.ts:138-263) | Exact keys. Service id regex. Body at most 256 KiB (sdk/device-service.ts:394). Stored only for a host service placed on **this** device or one that has a cursor there. The ctx refuses a device the calling provider does not serve (ctx/create-ctx.ts:1393-1415) | The handler is called with `accountId` = the device's owner (service-events.ts:484) | enforced binding. **No per-device count or byte quota** (G11) |
| 20 | Responses to `machineCall` / `serviceCall` (device-local/frames.ts:110-126, 354-384) | Strict result parse per operation. Machine messages capped at 2048 chars (frames.ts:40-55). Unknown kinds become "invalid answer" | Request/response pairing (row 15) | enforced |
| 21 | local-agents mirror (local-agents/mirror.ts:159-278) | JSON object. `detect` and `usage` are parsed with bounds (mirror.ts:78-133) | A conversation must be this org's, started by this account on this very device (mirror.ts:201-212). `detect`/`usage` are stored under (owner, device) | enforced |
| 22 | `ctx.conversations.appendExternal` / `setExternalState` / `streamExternalText` (conversations/external/external-conversations.service.ts:1346-1560) | `parseExternalEvents` per-event limits (sdk/conversation-target.ts:139-229). Text at most `EXTERNAL_EVENT_LIMITS.textBytes` (external-calls.ts:131-147) | Only a live external conversation of the calling extension in that org (`ownRow`, 1575+). An `external_request` posts an inbox item for the conversation owner only (1439-1484) | enforced binding. **No per-conversation volume quota** (G11) |
| 23 | local-agents `daemonRequest` replies (local-agents/device-link.ts:139-168) | Must be JSON with `ok` | The person handle is bound to org, account and device (device-access/person-handles.ts) | enforced, except that the device-chosen `signingRequestId` is relayed to the UI (device-link.ts:123-129; G13) |

---

## 2. Device credential lifecycle

| Aspect | Finding | Evidence | Status |
|---|---|---|---|
| Scope | One machine row = one (org, device, account). Accepted only on `/device/connect` and `/device/logout` | machines.ts:58-64, 193-219; auth.guard.ts:158-160 | enforced |
| Format and storage, server side | `cap_dev_` + 32 random bytes. Only the sha256 is stored | machines.ts:136-143 | enforced |
| Lifetime | **No expiry.** `device_machines` has no `expires_at` column (db/kernel-schema.ts:1500-1532). The credential lives until revoked, however long the machine stays idle | kernel-schema.ts:1500-1532 | missing (G5) |
| Rotation | None. Only a new login replaces the credential (the old machine is revoked as `replaced`, machines.ts:134). There is no proof of possession: a plain bearer token in a header (device/staged-connect.ts:261) | | missing (G5) |
| Live re-check | Account active, still a member, org and device live: at the upgrade, with the socket paused, and every 60 s | machines.ts:193-219; gateway.ts:1022-1052 | enforced |
| Per-device revocation | By the owner: deleting the device (devices/devices.service.ts:1265-1280), the program's `logout`, or a re-login. By an org admin or super admin: **only indirectly** (remove the membership, disable the account, delete the org, devices.service.ts:1183-1199). There is no "sign this machine out" for the owner short of deleting the device, and no admin per-device revoke | devices.controller.ts:145-155 | missing (G4) |
| Revocation on credential events | Password change, "sign out everywhere" and SSO unlink do **not** revoke machine credentials (R24 revokes PATs only) | no caller of `revokeActive` / `logOut` outside the paths above (`rg revokeActive`) | missing (G4) |
| On disk | `~/.capybara/device/connections/<deviceId>/credential.json` (directory 0700, file 0600, written with `writePrivate`) | device/connections.ts:15; device/state.ts:139-152 | enforced |
| Read by the agent sandbox? | No. The state dir, the connection dir, every other connection's dirs and the old XDG dirs are on `denyRead` and `protectedWrite` | device/rules/fixed.ts:268-299 | enforced |
| Read by unsandboxed processes? | Yes. Outside-sandbox commands, host services and local agents run as the user and can read `credential.json` and `consent.json`, and can run `capybara-device … --yes` (device/commands/confirm.ts:19) | | by design for the device itself; see G8 |

---

## 3. Human-only separation

What holds today:

- Machine credentials never reach `/api` (row 8), so a device can't call any approval, grant,
  policy, install or token route.
- `HUMAN_ONLY` (orgs/roles.ts:103-112) refuses **service tokens only** (org.guard.ts:73). A
  personal access token (`via: "pat"`) is a `user` principal and passes every `@OrgAction`.
  Only `@SessionOnly` (identity/principal.ts:35) or an explicit `patTokenId` check inside a
  service refuses a PAT.
- These are session-only or refuse PATs: PAT and service-token minting (identity/me.controller.ts:243,
  orgs/orgs.controller.ts:222); every signing-key, delegation and machine-consent route
  (signing/signing.controller.ts:35-193); conversation permission profiles
  (conversations/permission-profiles.controller.ts:102); network, loopback, site, git and command
  approval decisions (tools/approvals.service.ts:1852-1857, 1863-1869, 2443-2448, 2504-2509);
  approvals of kind signature, fixed org ask and secure input (approvals.service.ts:2827-2860);
  extension permission approval (extensions/permissions.controller.ts:125-136 via
  `refuseTokenGrantConfirmation`); catalog confirms and org or platform policy writes (narrow-only
  for tokens: orgs/settings.controller.ts:51-58, admin/admin.controller.ts:288,
  catalog/admin-catalog.controller.ts:499); device network (narrow-only,
  devices/devices.controller.ts:139-140); owner-device project add (signature path refuses tokens,
  devices/device-projects.service.ts:289-293, 340-344).
- The Platform tool excludes every route above as `human-only` (platform/exclusions.ts). Platform
  operations that create grants (for example `automations.grants-add`,
  platform/ops/automations.ops.ts:598-640) carry `confirm: "personal"`, so they wait on a human
  approval decision.

What a device-, agent- or token-originated request can still reach (it all funnels through
routes that accept a PAT, and sometimes an IM card):

| Route | Effect | Evidence | Status |
|---|---|---|---|
| `POST /orgs/:orgId/approvals/:id/decision`, kind `tool` | Approve a tool call, **and write `conversation_tool_grants` (scope session) or `tool_grants` (scope always)**. This also settles every `confirm: "personal"` Platform operation, including `automations.grants-add` | approvals.controller.ts:116-132 (no `@SessionOnly`); approvals.service.ts:3024-3063 | missing (G1) |
| Same route, `via: "im"` (channel card actions) | Same as above, from Slack/Lark cards (human, but not a web session) | approvals.service.ts:2828 refuses IM only for the signature kind | unclear (G1) |
| `POST /orgs/:orgId/questions/:id/answer` | Answers an agent's question | tools/questions.controller.ts:34-46 | missing (G1) |
| `POST /orgs/:orgId/conversations/:id/external-requests/:requestId` | Answers a local agent's permission request (Claude Code / Codex running as the user). Today the optional `signingRequestId` protects it; after signing is removed a PAT can answer | conversations.controller.ts:927-946 | missing after removal (G1) |
| `POST /orgs/:orgId/automations/:id/grants` (tool keys) | Pre-approves tools for unattended runs. Network and git keys need a session; tool keys do not | automations.controller.ts:302-317; automations.service.ts:1697, 1713 | missing (G2) |
| `PUT /orgs/:orgId/automations/acceptance`, `POST offers/:id/accept` | Auto-accept rules for and acceptance of agent-offered automations | automations/acceptance.controller.ts:45-66 | missing (G2) |
| `PUT /orgs/:orgId/connectors/:id/tool-policies/me` | Sets the caller's own per-tool policy to `allow` (widening). `actorTokenId` is not used to restrict it | connectors.controller.ts:518-529; tools/connector-account-policies.ts:196-260 | missing (G2) |
| `POST /orgs/:orgId/ui/actions/:plugin/:id`, `POST inbox/items/:id/actions/:actionId` | Runs a plugin UI action as the person. The kernel issues a **person handle** for it (person-handles.ts), so a PAT can drive local-agents page actions: add agent, start, delegate. The plugin can't tell a session from a PAT | ui/views.controller.ts:152-181; inbox/inbox-items.controller.ts:34-55 | missing (G3) |
| `POST /orgs/:orgId/skill-changes/:id/decide` | Publishes an agent-proposed skill change (it may be org-visible) | skills/changes.controller.ts:53-66 (passes `patTokenId`; the service decides) | unclear |
| Human-only exclusions whose routes are not `@SessionOnly` (script cross-check of platform/exclusions.ts against the controllers) | Besides the rows above: agent and org owner transfer, org delete/leave/transfer, connector create and tool review, share create and refresh, directory sync | `orgs.controller.ts:98,109,121`; `agents.controller.ts:297`; `connectors.controller.ts:260,370`; `shares.controller.ts:40,70,100` | unclear per route: the services check `patTokenId` in some of them |

A device on its own can only raise prompts the human then decides. It can't decide them:

- `external_request` inbox items for the owner (external-conversations.service.ts:1439).
- Host-consent dialogs and queued prompts on the machine.
- Device-supplied `signingRequestId` pointers relayed to the local-agents UI (G13).

---

## 4. Device-reported data the kernel stores or acts on

| Data | Shape and size | Quota or rate | Affects permissions or policy? | Status |
|---|---|---|---|---|
| Machine name, os, arch, version (authorize) | zod strict: name ≤ 64, arch ≤ 32, version ≤ 64, os enum (dial-in/dto.ts:8-17) | per-IP throttle | Display, audit. `sameMachine` (machines.ts:714-719) decides the `fs_resets` bump | enforced |
| Hello `program`, `programRunId`, `bootId` | labels ≤ 64, ids ≤ 128 (sdk/dial-in.ts:101-130) | one hello per connection; no connect rate limit | runId change deletes unowed host-service placements (machines.ts:314-325), own device only | enforced (G9 for rate) |
| Hello roots, home, permissionSupport, sessionIsolation, features, runtimeIdentity | strict `parseDeviceFrame`; home ≤ 4096 (device-local/hello.ts:94) | per hello | Device report and permission support of **this device only**. The device enforces its own sandbox anyway | enforced |
| Consent | `parseMachineConsent` strict: epoch regex, revision bound, services list bound (sdk/device-rules.ts:397-434) | none beyond 32 events in flight | Only narrows the kernel (host gate `never`, withdrawn-service stops). Bumps the device authority epoch | enforced; rate missing (G10) |
| Signing keys | ≤ `DEVICE_PINNED_KEYS_MAX`; intersected with the account's live registered keys when verifying | none | Picks a subset of the account's own keys; a new epoch revokes delegations | enforced; goes away with signing |
| `signature.refused` | strict | none | Audit only | rate missing (G10) |
| Request results (`res`) | ≤ negotiated cap; strict per-op parse in device-local | bounded by kernel requests | Tool output (§5) | enforced |
| Host-service events | ≤ 256 KiB each, seq ≥ 1 | **no count, byte or rate quota**; rows kept until delivered plus 7 days (service-events.ts:35) | Delivered to the extension handler as the owner | quota missing (G11) |
| local-agents detect / usage | bounded fields (mirror.ts:78-133) | per event | display; `account` (login email) shown only to the owner | enforced |
| External conversation events | per-event limits | **no per-conversation volume quota** | `external_request` produces an inbox item and push for the owner | quota missing (G11) |
| Cross-device or cross-org effect of any reported field | None found. Every write is keyed by the authenticated machine, device or org, and RLS applies | as above | | enforced |

---

## 5. Device content that reaches the model or other people

| Path | Controls | Boundary crossing | Status |
|---|---|---|---|
| Tool output from the device (Bash, Read, Grep and so on) to the model | Strict result parsing, machine messages capped at 2048 chars with a fixed prefix (device-local/frames.ts:40-55, 145-180), output archiving. Device access is only for the conversation owner on their own personal device (device-access.service.ts:1196-1228; sandbox/managed-device-context.ts:351-354) | Owner's own conversation only | enforced |
| External (local-agent) conversations | The kernel never runs a model on them (external-conversations.service.ts:298). Titles and prompt suggestions are `kind = 'chat'` only (conversations/titles.ts:183, 253; prompt-suggestions.ts:572) | Owner only | enforced |
| Files delivered from the device | `Deliver` size limit (tools/builtins/sandbox/deliver.ts:174-191). Files belong to one account | Shares need the platform and org switches | enforced |
| Shared or rendered HTML | `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox`, `connect-src 'none'`, `frame-ancestors 'self'`, no `allow-same-origin` (html/csp.ts:17-34) | Viewers of a share. Popups may escape the sandbox to arbitrary URLs (phishing, by spec) | enforced (spec choice) |
| Browser viewer stream | Ticket bound to the conversation owner and their device, re-checked while open | A leaked ticket URL is single-use but not tied to a session (G14) | enforced, residual risk |
| Memory, skill and collab writes by the model after reading device content | Tool policy and approvals. Skill changes go through `skill-changes/:id/decide`. Collab items written by agents are visible to project members | Device-sourced text can reach org-visible skills, collab items and memory **through the model, gated by approvals** that a PAT or IM can decide (G1). There is no provenance tag marking text as device-originated | unclear (G15) |
| Inbox and push from device text | `external_request` title and detail cut to inbox limits; owner only | Owner only | enforced |

---

## 6. Per-device rate and connection limits

| Limit | Value | Evidence | Status |
|---|---|---|---|
| Connections per device | 1 across replicas (lease; newest wins, which takes the old one over) | gateway.ts:810-883 | enforced (a stolen credential can keep taking over: same device only) |
| Frame size | `devices.dialIn.maxFrameBytes`, also as the ws `maxPayload` | routes.ts:85-87; gateway.ts:472-498 | enforced |
| Hello deadline | 10 s | gateway.ts:86 | enforced |
| Events in flight | 32 (more closes the socket; extra service events are dropped) | gateway.ts:109, 529-545 | enforced (concurrency, not rate) |
| Event rate (consent, keys, signature.refused, service.event) | **none** | | missing (G10) |
| Stream backpressure | credit per stream | streams.ts:160-176 | enforced |
| Concurrent streams per socket | not found | streams.ts | unclear |
| Connect attempts (`/device/connect`) | **no throttle**; each attempt is a deployment-wide DB lookup before the upgrade | routes.ts:106-155 | missing (G9) |
| Sign-in | `device-authorize-ip`, `device-token-ip`, `device-code-account` | named-throttlers.ts:64-74, 177-189 | enforced |
| Viewer upgrades | 120/min per IP, only behind a trusted proxy | viewer-routes.ts:31-34 | enforced, conditional |

---

## Gaps

No P0 found: nothing arriving over a device channel reaches another device, account or org. Every
device write is keyed by the kernel-authenticated machine identity, under that org's scope.

| ID | Pri | Gap | Evidence | Fix |
|---|---|---|---|---|
| G1 | P1 | Tool approvals, including the `session` and `always` grants they write, agent question answers and local-agent request answers accept a PAT, and tool approvals also accept IM card actions. Every `confirm: "personal"` Platform operation (for example `automations.grants-add`) is decided this way, so a PAT holder (an agent with a PAT in its env, a script, a device process that has one) can approve and create grants. Once signing is removed, `external-requests` answers lose their last gate | approvals.controller.ts:116-132; approvals.service.ts:3024-3063, 2828; questions.controller.ts:34-46; conversations.controller.ts:927-946 | Mark these routes `@SessionOnly()`. In `decideTx`, refuse `actorTokenId !== undefined` for every approve. Allow IM only for `once` tool approvals, or not at all, per the design. Add a check (extend `check:platform-ops`) that every `human-only` exclusion route is `@SessionOnly` or carries an explicit `patAllowed: <reason>` |
| G2 | P1 | Grant and policy widening by token: automation tool grants, automation acceptance rules and offer accepts, and the personal connector tool policy `allow` all accept a PAT | automations.controller.ts:302-317; automations.service.ts:1697-1713 (only network and git need a session); acceptance.controller.ts:45-66; connector-account-policies.ts:196-260 | Treat a token like the Platform rule: a PAT may only narrow (remove grants, set `ask`/`deny`, decline). Widening requires `via === "session"`, the same `fromSession` gate already used for network and git grants |
| G3 | P1 | Plugin UI actions and inbox item actions run with a kernel person handle for PAT callers too, and the plugin can't tell a session from a PAT. After signing removal, local-agents "add agent", "start in mode" and "delegate" (and browser-plugin site or service actions) become drivable by a token | ui/views.controller.ts:152-181; inbox/inbox-items.controller.ts:34-55; device-access/person-handles.ts; local-agents/index.ts:64-97 | Issue person handles only for `via === "session"` (a PAT gets a handle that `ctx.deviceAccess` refuses for host services, starts and delegations), or pass `{ session: boolean }` into `ctx.ui` handler args and have the kernel refuse device-access writes from non-session handles |
| G4 | P1 | No targeted machine revocation: the owner can only delete the device, an org admin can only remove the person, and password change, sign-out-everywhere and account security events do not revoke machine credentials. A lost laptop keeps a live credential until someone acts on the whole device or membership | machines.ts:524-650 (only issue, delete, logout and org-delete callers); devices.controller.ts:145-155 | Add `POST /orgs/:orgId/devices/:id/machine/revoke` (owner, `@SessionOnly`) and an org-admin revoke (audited, `@SessionOnly`). Call `revokeActive(…, "revoked")` for every device of the account on password change, sign-out-everywhere and account disable |
| G5 | P2 | Machine credentials never expire or rotate; plain bearer, no proof of possession | kernel-schema.ts:1500-1532; staged-connect.ts:261 | Add `expires_at`, sliding (for example 90 days since `last_seen_at`). Rotate on reconnect (kernel sends a new credential in `ready`; the program writes it with `writePrivate`). Later: bind it to a device key (DPoP-style) held in the OS keychain |
| G6 | P2 | Device-code phishing: `verificationUriComplete` pre-fills the code, and the confirm page shows only attacker-chosen machine fields, so a victim who confirms gets an attacker machine as their device. That machine then receives the victim's runs and files and feeds output into their conversations | auth.service.ts:245-251, 327-330 | Show the requesting IP and region and the time since `authorize` on `/devices/link`. Require typing the code (no prefilled one-click confirm), or a second confirmation when the authorize IP differs from the session's. Add a confirm warning text |
| G7 | P2 | Owner-device gates that rely on signatures today (project add, machine-consent removal, host-consent remote answer, local-agents start and delegation) fall back to "no gate" if signing is removed without replacing them | device-projects.service.ts:289-344; signing.controller.ts; machine-consent-signing.ts | Covered by the requirements below: each becomes `@SessionOnly` plus recent step-up and is refused for tokens, IM and Platform |
| G8 | P2 | Consent on the machine can be self-approved by any user-level process: `capybara-device outside-sandbox on --yes` and `prompts allow <id> --yes` need no terminal, and `consent.json` is a plain user file. Kernel-started host services, local agents and approved outside-sandbox commands run as that user. The kernel only narrows on consent, but the machine's own ceiling (and auto mode outside the sandbox) relies on it | device/commands/confirm.ts:19; device/connections.ts:15 | For widening answers, refuse `--yes` unless stdin is a TTY that is not a descendant of capybara-device's own process tree, or require OS user authentication (macOS LocalAuthentication / polkit). Store a MAC over `consent.json` keyed by a keychain secret and treat a tampered file as `never` |
| G9 | P2 | `/device/connect` has no pre-auth throttle: every attempt runs a deployment-wide credential lookup (and a takeover publish when the credential is valid) | routes.ts:106-155; gateway.ts:1341-1353 | Add a `device-connect-ip` limit (count failures; refund on success) and a per-device connect-rate limit (for example 30/min) before the takeover publish |
| G10 | P2 | No rate limit on security events: each `consent` with a new epoch, each `keys` epoch and each `signature.refused` writes audit rows, bumps the device authority epoch and owes outbox jobs. A device can flood its org's audit log and churn its own authority | machine-consent.ts:103-157; machines.ts:360-474; gateway.ts:546-559 | Per-connection token bucket (for example 10/min) for these types; close with 4400 beyond it. Collapse repeated `signature.refused` into a counted audit row |
| G11 | P2 | No volume quotas for host-service events (rows ≤ 256 KiB, unbounded count, any seq up to 2^53) or for external events per conversation | service-events.ts:138-263; external-conversations.service.ts:1346-1396 | Per-(device, service) cap on undelivered rows and bytes (refuse with not-acked backpressure), a maximum seq jump, and a per-conversation external-event or day quota |
| G12 | P2 | `POST /device/deny` lets any signed-in account that knows a user code deny it, with no org or owner binding | auth.service.ts:482-486 | Accept; or bind `deny` to the same account that later views or confirms (record the first viewer), or drop `deny` and let the code expire |
| G13 | P2 | A device-supplied `signingRequestId` in a local-agents "blocked" reply is relayed to the UI, which then asks the person to approve that request (the kernel scopes requests to the account, but the device picks which one) | local-agents/device-link.ts:123-129 | Never let device data select a human approval target. Look up the pending request from kernel state (conversation, device), not the reply. Goes away with signing |
| G14 | P2 | A viewer ticket is a bearer URL that is not tied to the requesting browser session (cookies don't reach the gateway) | viewer-routes.ts:67-90; device-access.service.ts:943-980 | Bind the ticket to the session id. The web tier's upgrade proxy forwards a signed session assertion that the gateway checks against `record.accountId` |
| G15 | P2 | Device-originated text reaches org-visible artifacts (skills, collab items, memory) only through the model and an approval, and nothing marks it as device-sourced | §5 | Tag tool results from owner devices as untrusted in the log and UI. Require session-only human review for org-visible writes made in runs that consumed device output in the same turn (or always for skills and collab) |

Counts: P0 0, P1 4 (G1–G4), P2 11 (G5–G15).

---

## Requirements for the signing-removal design

1. **One human gate.** Every approve, allow, grant or extension of authority (tool, command,
   network, site, loopback, git, host-service start or request, project directory, outside-sandbox
   switch, delegation or its replacement, machine-consent removal, local-agent request answers and
   starts in a mode) is accepted only from a `user` principal with `via === "session"`. That means
   `@SessionOnly` at the route, plus a service-level refusal of `actorTokenId`, IM and Platform for
   the approve branch. Denials and narrowing may stay open to tokens.
2. **Step-up for high-risk widening.** Outside-sandbox, host services, `always` scopes and
   unattended pre-grants need a recent re-authentication (`stepUp.requireRecent`, browserOnly), as
   the extension-permission revoke path already does.
3. **No device-chosen targets.** A device or plugin reply may say *that* a person must decide.
   It never says *which* kernel request, grant or scope; the kernel resolves that from its own
   state.
4. **Device consent stays narrow-only at the kernel.** Machine-reported consent and keys may
   refuse or withdraw, never widen kernel-side authority (keep host-gate.ts:42-44 semantics). Drop
   `pinned_keys` and `keys_revision` and the `keys` / `signature.refused` events with their audit
   paths in the same change.
5. **Person handles only from sessions.** `ctx.ui` action and query calls from a PAT get no
   device-capable person handle (G3). The handle stays bound to its device for external
   conversations.
6. **Unattended runs never decide.** No grant may be created or extended inside an unattended or
   automation run, or by an agent's Platform call, except through a human session decision that
   names the exact grant (`confirm: "personal"` must therefore be session-only; see G1).
7. **Revocation follows the human.** Removing signing must not remove the only remote revoke paths.
   Add per-machine revoke for the owner and the org admin, and revoke machines on account security
   events (G4).
8. **Checks as the authority.** Add a check that fails when a Platform exclusion with category
   `human-only` maps to a route without `@SessionOnly` (or an explicit, reasoned exemption), with a
   red fixture first, and list it in tools/checks/README.md.

## AGENTS.md rules touched

The findings above describe the audited revisions. The proposed remedies are recommendations.
For #1556 follow the [fix plan](../plans/2026-12-13-device-channel-authorization.md)
and the [owner decision design](https://github.com/capybara-hq/core/pull/1947).
Apply the Platform tool narrowing rule, personal device ownership, org isolation, transactional
revocation and outbox delivery across replicas. Prove the route check with a failing fixture.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
