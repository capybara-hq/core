# @capybara-hq/kernel

## 0.1.0-rc.248

### Patch Changes

- 9246855: Keep direct chat off by default during mixed-version upgrades. Enable it with
  `CAPYBARA_DIRECT_CHAT=true` after draining older replicas. Disabling it preserves history and lets
  the current turn finish its sub-agent work. Queued messages wait for the owner to resume sending.
- c058f91: Start a direct conversation without creating a public agent and filter history by entry.
- 43a0e40: Let people cancel follow-ups while a previous turn is stopping. Start a fresh ten-minute
  wait on each confirmed disconnect and clear the timer on reconnect.
  Wake them after repeated stops and restore offline waiting after a confirmed refusal.
  Reject stale device enrollments on the first attempt and report unsent follow-ups if startup fails.
  
  Hide brief stop waits and remove Cancel as soon as the waiting message is claimed.
  Recover early or lost connectivity checks and poll less often after stop retries run out.
  Settle withdrawn messages before older workers can claim them during a rolling upgrade.
  
  Apply migration 0328 before upgrading workers and API replicas. Older workers can still
  expire online waits using the legacy timestamp. Run erasure with upgraded workers.
  Refresh older clients to see Cancel.
- 15dc6c2: Show the complete command to the signed-in device owner before granting private network access.
  Verify the saved command at decision time and leave incomplete or older requests open for denial.
- b0add29: Keep computer access tied to the root conversation and support starting a chat without a computer.
- d19ea62: Record fixed-enum internal refusal reasons and correlation/relay IDs at gateway take/write/reply checks and before isolated device-access broker error compression, keeping wire frames, admission decisions, and user/plugin errors unchanged.
- 7706ae2: Exclude already `stopping` or `stopped` bindings before taking `FOR UPDATE` in `stopTreeBinding`, preventing a lock-order deadlock (`40P01`) when `tree_ended` mirroring runs concurrently with restart settlement.
- Updated dependencies [34f815f]
- Updated dependencies [54ef9b8]
  - @capybara-hq/plugin-sdk@0.1.0-rc.167

## 0.1.0-rc.247

### Patch Changes

- 1632fad: Report an unknown outcome promptly when a device reply arrives after dispatch permission changes. This avoids waiting for the full request timeout during service cleanup.
- fecc4fe: Mount the dedicated isolation Engine's socket subdirectory read-only (`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`) and preserve it across systemd restarts (`RuntimeDirectoryPreserve=yes`) so `extension-engine-guard` recovers automatically without restarting after a dedicated Engine restart (#2410). Verify the Engine socket directory ownership/permissions at guard startup, re-verify socket type, root UID, GID and permissions before every Engine connection, log single-transition disconnect/reconnect events on explicit connection failures, and extend `@capybara-hq/testing` production-engine path guards to `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`.
- 19bb7e9: Wait up to ten minutes for an offline computer when sending a follow-up in a local
  conversation. Let the owner cancel individual waiting messages from any signed-in device.
  Retry a follow-up with exponential backoff only when a closed device receipt confirms
  it was not executed. Refresh delivery results when the event stream is disconnected.
  
  Show local stops beside their own messages when the turn ID is present. Without a turn ID,
  keep the stop in log order and mark running tools as cancelled. Do not suggest resending.
  Keep later tools in place when an earlier stop arrives late. Stop their timers and mark
  the affected blocks as stopped if the conversation goes idle or ends before the tools finish.
  Stop a running local turn before delivering queued messages, even when the send worker
  has yet to pick them up. If startup fails, report waiting messages as undelivered.
  Give the previous process tree a brief chance to finish closing before sending a queued
  follow-up after a stop. Recheck a closing service for up to one second without spending
  delivery attempts.
  Retry a pending stop on reconnect and show its status to the owner. A stop reply can
  release messages without reporting that the previous turn stopped. Apply migration 0327 and upgrade workers first.
  
  During a rolling update, older workers still follow their original delivery and retry policy.
  Stop-before-send ordering and offline deadlines are only guaranteed after all workers have
  upgraded. Older replicas reject org erasure batches against the new schema. Resume erasure
  with upgraded replicas. Refresh older browser tabs to see
  waiting messages and their results.
- a150c7a: Preserve reported local task status when no process observation is available. Use current turn
  and connection evidence to update the display. Distinguish completed, failed and stopped tasks
  from unknown status, stop stale timers, and keep history readable without device actions after
  sign-out or device deletion.
- 7982ac3: Personal storage: when the database answers slowly just before a multipart upload starts, the upload now checks its permission again for up to five seconds instead of failing. Nothing is sent until a check answers in time, and a refusal or a policy change still stops the upload at once.

## 0.1.0-rc.246

### Patch Changes

- 245ff1a: Settle command stops only with matching original enrollment evidence and explain outstanding command stops to the device owner.
- 41f5075: Bind private session reads to one serving gateway connection after validating the owner's pending read.
- 307502d: Carry one private session read and its verification across a bounded gateway connection.
- 2a26e56: Route private session reads directly to the gateway holding the device lease.

## 0.1.0-rc.245

### Patch Changes

- 0bb2a51: Bind private local session reads to a single committed gateway permit and recheck the original owner and placement on each exchange.
- 4e2052f: Bind each private local session read handoff to one authenticated connection and consume it at most once across replicas.
- 9eccc0f: Improve the contrast of placeholder text in enabled inputs, text areas and selects. Preserve the existing hint color where the resolved theme already provides sufficient contrast.
- 44b49f7: Check the local agent method, extension grant and effective organization configuration on the gateway before and after each private session read or revision check.

## 0.1.0-rc.244

### Patch Changes

- 1ba4053: Keep device notices above complete foreground Bash output and show the generated exit code in the footer. Count only command output when folding long results and preserve the full text for copying.
- 8ce155f: Show enabled connectors in the composer before their first tool discovery. Keep unresolved connection requests accessible after replies and show background sign-in codes until their task ends.
- 312bdec: Reject stale local session read evidence after a device permission revision or an intervening turn, even when the same process is idle again.
- dd890d6: Correlate private local agent reads and revision checks on the negotiated device connection, with bounded time and no durable result storage.
- 9184f28: Require a live interactive owner session and unchanged membership throughout local session read reservations.
- 62f0e55: Negotiate private local session read registration on eligible device connections. Registrations alone do not authorize reads.

## 0.1.0-rc.243

### Patch Changes

- 0a7e12f: Read saved local restart progress for the device owner without contacting a device or initiating recovery.
- f947cca: Expose saved local restart progress and session-bound review, confirmation and cancellation to the device owner. Confirmation requests fresh device evidence and does not settle stops by itself.
- 1d7e1ed: Identify negotiated local restart channels on the current device lease without changing normal delivery or granting recovery.
- 3941baf: Allow an owner to request fresh preflight evidence for an existing recovery attempt after a missed response or cancelled review.
- 2f0824f: Let Mac owners prepare recovery when a local agent service is missing stop records. The device page checks readiness before a restart and asks the owner to review the affected conversations afterwards. Abandoning a preparation requires separate confirmation and leaves pending stops in place.
- 8fbd3a0: Allow the device owner to start a new recovery preparation after the previous one expired on the original Mac boot. Keep all outstanding stops in place and require new evidence.
- 6233766: Bind an owner's local restart preparation to the current negotiated device connection before saving the request.
  
  Only show the preparation candidate count for an owner with matching outstanding local work. Reading the count never contacts the device.
  
  Check an owner's saved preparation against the original system boot, current connection and remaining recovery window before recommending a restart.

## 0.1.0-rc.242

### Patch Changes

- befdae3: Bind an owner's single-use confirmation to a fresh device challenge and a durable gateway wakeup. Live recovery remains disabled.
- 438d3df: Record a verified owner restart decision and owe the exact work to the enrolled device in one transaction. Live recovery remains disabled.
  
  Label the recovery decision in the organization audit log.
- 36a1a5f: Settle the exact captured local agent work only after a verified final restart receipt. Preserve ordinary stop evidence and separate service permissions. Live negotiation remains disabled.
- 16066be: Bind restart probes to the authenticated device connection. Live recovery stays disabled.
- 9b8196d: Record owner-requested restart preparation and its minimal delivery notice together. Live device negotiation remains disabled.
- 17e9652: Invalidate pending restart evidence when the device, permissions or local service work changes, even if the original values are restored. Keep recovery disabled until the full verification and delivery flow is available.
- dfa21ed: Preserve the original enrollment and exact conversation launch records for restart checks. Refuse stale or incomplete evidence even when a device setting or a work record changes back. Recovery remains disabled.
- 9f33e2d: Persist short-lived restart preparation and observation challenges against the current device connection and locked work snapshot. Live recovery remains disabled.
- e13e3d8: Check the enrolled device, superseded local service and outstanding conversation launches together before using restart evidence. This internal check does not enable recovery or start a replacement.
- 9af8f88: Persist verified restart receipts across replicas and retry the exact finish challenge after a lost notification or reconnect. Live recovery remains disabled.
- 7f12079: Bind a local restart review to the owner's live session, exact device observation and affected conversations. Live recovery remains disabled.
- 972d2f7: Add organization-scoped storage for owner-reviewed device restart evidence and protect unfinished delivery during cleanup. Recovery remains disabled until the device and platform can verify the complete exchange.
- 7daceaa: Route committed restart preparation notices to the enrolled gateway connection and recover missed notices on negotiated ready. Live negotiation remains disabled.
- d04a03d: Add internal support for abandoning an uncommitted local agent restart preparation and retrying delivery of its exact cancellation without settling any stops.
- e9e9d3a: Route negotiated device restart replies through a bounded private gateway queue. Live negotiation remains disabled.
- 71cd9d4: Acknowledge restart transport on returning local Mac connections with a previously pinned enrollment and an explicit offer. Keep ordinary connections independent.
- Updated dependencies [13b4231]
- Updated dependencies [0bd09f1]
  - @capybara-hq/plugin-sdk@0.1.0-rc.166

## 0.1.0-rc.241

### Patch Changes

- cfbfe80: Record model and effort choices for new local agent launches and reject starts that contradict explicit conversation choices. Leave earlier launches and restarts without start options unknown.
- 9c03cc8: Prepare separate, owner-bound reads for local command suggestions and goal status.
  The read callbacks cannot use their person handle to start services or write conversation events.
  This change adds no user-facing operations.
- 320863f: Validate command and goal observations from existing local sessions. Target providers must
  explicitly opt into each read method and return its immutable observation unchanged.
- e4dbc07: Keep outstanding local Stop requests visible after job handoff. Track command and goal read attempts independently so a late result cannot replace a newer request.
- 03e38d0: Bind local session read preparation to the serving conversation target, its effective configuration and its reviewed grant. Discard stale registrations after a plugin change.
- 3a8ef45: Record the reviewed extension grant and execution mode for new local agent service placements. Require matching current approval when checking placement eligibility for existing-session reads.
- b68ebec: Validate command and goal read messages for existing local sessions. Reject unsolicited
  messages and inherited offers. This update does not enable local session reads.
- aff96ac: Tell local conversation targets when the kernel has committed the first message's host service
  review and its expiry job. Keep setup requests and device refusals separate.
  
  Stop an unclaimed first message immediately, including while file approval is pending.
  Late approval or redelivery cannot launch that message.
- b657fd1: Show the owner when a first local message is waiting for host service approval. Link to the
  device review and refresh the conversation and sidebar when the decision changes.
- 9413e24: Check the current owner, admitted launch options and active turn before preparing a local session read. Reject ambiguous deliveries and stale device bindings.
- Updated dependencies [bbd0cbc]
- Updated dependencies [4f8a523]
- Updated dependencies [320863f]
- Updated dependencies [8406010]
- Updated dependencies [b68ebec]
- Updated dependencies [872b1b4]
- Updated dependencies [167464d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.164

## 0.1.0-rc.240

### Patch Changes

- 1d35808: New local conversations can receive an automatic title when a compatible tool confirms the first
  exchange. If an administrator has mapped a title model and policy permits the request, that model
  may receive up to 256 Unicode code points each from the first message and the first visible reply.
  Existing conversations are excluded. Manual titles take precedence.

## 0.1.0-rc.239

### Patch Changes

- 7f7736d: Require an explicitly mapped model and current owner access for local title requests.
  Count a local title attempt only when the provider is called.

## 0.1.0-rc.238

### Patch Changes

- 44e7f7b: Keep the original first message queued while the local agent service rotates to the files the owner approved.
- 2550624: Track private first-exchange identifiers for new local conversations. Clear eligibility on
  conflicting delivery or a manual edit. This does not send conversation text to a model.
- 5b6be44: Distinguish local title calls in model hooks and usage reports by `conversationKind: "local"`.
  These calls identify the owner and conversation without assigning a native agent or run.
- Updated dependencies [5b6be44]
  - @capybara-hq/plugin-sdk@0.1.0-rc.163

## 0.1.0-rc.237

### Patch Changes

- 08f9067: Check the current service placement, enrollment and revision grant before accepting local observation identities. This does not enable device traffic.
- 4b951c8: Preserve context usage and capacity on completed external turns with both tree and turn IDs. Ignore malformed readings without losing the turn.
- ca65184: Add read-only validation of current local conversation bindings for process observations. This does not enable new device traffic.
- a657fd9: Prepare authenticated local status scheduling and limit early challenges across reconnects. No gateway or device traffic is enabled.
- 82b724d: Add lease-bound connection and service generation checks for local process observations. The gateway does not enable observation traffic yet.
- c9bd1f6: Prepare a bounded validation queue and fragment local status challenges to fit the negotiated reply budget. No gateway traffic is enabled.
- 66c0a7b: Negotiate local activity observations on authenticated device connections that explicitly offer support. Keep observation traffic separate from stream data and stop requests.
- e5a888d: Mark new replies as unread in the location sidebar until the owner sees the end of the latest reply. Keep existing history clear and protect newer replies when an older tab catches up.
- 4409e4a: Show running and idle indicators in the grouped sidebar when a connected device has supplied fresh evidence for the current user. Clear expired indicators without inferring that the process stopped. This release does not enable device reporting.
- Updated dependencies [6551543]
- Updated dependencies [d232373]
- Updated dependencies [274fb04]
  - @capybara-hq/plugin-sdk@0.1.0-rc.161

## 0.1.0-rc.236

### Patch Changes

- 6204019: Retain the latest local agent launch and its confirmed end across replicas and cleanup of stopped work.
- Updated dependencies [0ee0e1c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.160

## 0.1.0-rc.235

### Patch Changes

- a675907: Show pending approvals and questions on conversations and collapsed locations for the person who can act. Keep unclassified requests generic and preserve the existing permission checks when answering.
- c8d5893: Group conversations across agents by device and working directory. Start a new chat from a group with its location preselected and rechecked before sending.
- 15c84a5: Preserve the optional question or approval label on external requests in conversation history. Existing requests stay unclassified and the rules for answering are unchanged.
- Updated dependencies [13d7092]
  - @capybara-hq/plugin-sdk@0.1.0-rc.159

## 0.1.0-rc.234

### Patch Changes

- 5dc239c: Distinguish missing host service approval from policy denials in external conversations. Link the owner to the bound device for review.
- Updated dependencies [5dc239c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.158

## 0.1.0-rc.233

### Patch Changes

- 1a3feb2: Show owners the previously active local agent mode after unarchiving. Allow a message to require the exact mode revision the owner confirmed.

## 0.1.0-rc.232

### Patch Changes

- e28899f: Distinguish subscription restrictions from sign-in failures in external conversations so users can check their plan or switch providers.
- a0ff267: Return recorded model and effort IDs on the owner's external conversation detail so the composer can show launch choices when device defaults change.
  
  Include the optional client message ID on new external conversation events so the Web client can reconcile interrupted sends without changing target delivery.
  
  Distinguish a revoked local mode from an active decision on owner detail reads so it can be confirmed again after the previous session stops.
- Updated dependencies [e28899f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.156

## 0.1.0-rc.231

### Patch Changes

- 7a02a7b: Allow conversation targets to declare effort options per model. Check explicit effort choices against the selected or default model, falling back to device options when the model omits its list.
- c6997a8: Notify the conversation view when a failed local agent start ends the conversation or a dropped message returns it to idle.
- Updated dependencies [7a02a7b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.155

## 0.1.0-rc.230

### Patch Changes

- 7c831ce: Keep an unexpired host service file approval request valid when a page refresh requests the same launch with the same permissions.
- Updated dependencies [1bcd47d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.154

## 0.1.0-rc.229

### Patch Changes

- fef0c77: Deliver Stop to a running local agent without starting or resuming the device. Keep the request scoped to the conversation owner and the existing host service.

## 0.1.0-rc.228

### Patch Changes

- 00b42f9: Allow a suspended local device to confirm the stop of the previous host service during an upgrade.
  The worker no longer has to wake the device before the approved replacement can start.

## 0.1.0-rc.227

### Patch Changes

- bfe5393: Reserve time for scheduling an approved local host service start so its readiness and reply
  windows still fit after dispatch. Keep probes and file transfers on their existing deadlines.
- Updated dependencies [29e88d3]
  - @capybara-hq/plugin-sdk@0.1.0-rc.153

## 0.1.0-rc.226

### Patch Changes

- 5dbd58e: An approved host service start, a replacement or a conversation message now wakes a suspended local
  device. A suspended device also accepts owed command stops and the repeated suspension that clears
  an earlier failed resume, so it can no longer stay stuck.

## 0.1.0-rc.225

### Patch Changes

- 82d13b4: Web pages connect only to the web origin (`connect-src 'self'`). **If browsers reach your object store on another origin** (for example an S3 endpoint), set `CAPYBARA_WEB_OBJECT_STORE_DIRECT_ORIGIN` on the web service to that origin (Helm: `web.objectStore.directOrigin`), or uploads and file previews fail. Docker Compose and personal deployments need no change. Client extensions can no longer call external services from the browser and must do so in their server code.
- a016490: Personal storage: when a revocation check answers slowly, the cleanup of an unfinished multipart upload now checks again within its five seconds instead of giving up and leaving the upload in the store. A refusal still stops it at once, and the abort request is still sent at most once.
- c89a2bb: Plugin WebSocket and upgrade connections, and storage uploads, now try the next checked address when the first one of a host with several addresses does not answer. Before, one unreachable address failed the connection.

## 0.1.0-rc.224

### Patch Changes

- 33d97b5: Add the optional loop_check chat purpose to model hooks and usage reports. A configured checker receives only bounded repetition patterns and success flags. The extra calls are disabled by default.
- cc0284c: The text checks of a plugin package read each file in one pass. A setup guide with more than 1000 emphasis markers without a blank line is refused.
- 18dd934: A first start downloads the bootstrap plugins' npm packages four at a time instead of one by one. Each package is still checked against its pinned sha512 before anything is installed.
- Updated dependencies [33d97b5]
- Updated dependencies [cc0284c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.152

## 0.1.0-rc.223

### Patch Changes

- 07339a5: Report confirmed missing route approval as a non-retryable authentication error for an isolated keyless chat request. Keep transport failures retryable.
- 8795512: Refresh multipart cleanup evidence from a new primary snapshot so a DELETE credential check cannot block its own refresh on grant or policy rows. Keep the locked checks before sending.
- e6f6f03: Let device owners retire uncertain work one original enrollment at a time without deleting the device or recording a successful stop.

## 0.1.0-rc.222

### Patch Changes

- a380466: Recheck the required object store grant once if another replica advances the grant epoch during cold startup. Keep the original deadline and refuse changed or revoked grants.
- 8249ada: Allow reviewed public-only WebSockets through HTTP and HTTPS proxies by tunneling to a
  locally checked IP address while retaining the reviewed hostname for TLS verification.
  Proxies with delegated name resolution remain unsupported for these sockets.
- Updated dependencies [df77674]
  - @capybara-hq/plugin-sdk@0.1.0-rc.151

## 0.1.0-rc.221

### Patch Changes

- ac3bba0: Keep Docker service methods available with device-docker rc.48 and the reviewed
  sandbox agent. Retain the rc.46 pairing for installations pending review.
  The runtime sandbox and egress image digests stay unchanged.
- b30cba7: Keep long service requests on isolated local devices from timing out when the lane startup
  budget expires after the lane is ready. The original request deadline still applies.
- fb57151: Allow isolated model endpoints to omit an optional secret key map. Private routes
  still require exact consent, and credential references still require the selected
  endpoint's own key.
- 0b9f5b6: Distinguish full preflight wait queues from timeouts in isolation metrics and report the last blocking limit per replica.
- 6ef76f8: The isolation stream comparison in the testing package imports the kernel and the SDK by package name
  instead of by source paths that do not exist in an installed package. The kernel exports the isolated
  stream helpers it needs.

## 0.1.0-rc.220

### Patch Changes

- 9bfeae9: Deliver large service files in acknowledged chunks on the owner's original device connection before starting an isolated service.
- fa94a4b: Detect repetitive runs before the next request. Ask the initiator of a web chat whether to continue and show a failure reason on unattended runs. Organizations can tune or disable detection.
- bbda508: Queue isolated service file uploads under the host's shared request quota, including when several lanes upload at once. Cancellation releases the wait without sending the request.
- 8a26590: Keep personal storage cleanup proofs fresh while a reserved multipart abort waits for the deployment configuration lock.
- Updated dependencies [252a985]
  - @capybara-hq/plugin-sdk@0.1.0-rc.150

## 0.1.0-rc.219

### Minor Changes

- 36a24b6: Run the release-pinned personal object store in dedicated control and deployment slots. Report the responding replica's verified storage readiness separately from general extension isolation.
- 36a24b6: Bind personal storage approvals to the required release archive and guard serving replicas with a PostgreSQL profile lease. Drain older binaries before enabling the profile or changing the storage pin.

### Patch Changes

- 36a24b6: Build a dedicated personal storage image with a pinned provider, a restricted worker and per-lane retirement receipts.
- 7781102: Route isolated extension launches through the Engine backend and check session ownership and PostgreSQL socket directory consistency before launch.
- 6a73df1: Keep the deployment profile lease on its original clocks and timers across renewals so replacing global timers cannot cause a spurious shutdown.
- fd4c4d7: Reject cancelled storage calls promptly and report unconfirmed multipart cleanup without reopening a retired network client.

## 0.1.0-rc.218

### Patch Changes

- b0ed403: Restore Browser network updates on isolated local devices by sending only the fields the device expects. Keep grant history and activity timestamps in the kernel.
- b0ed403: Pace isolated device service uploads from the first chunk so consecutive Browser calls across an approval can share the default request budget.

## 0.1.0-rc.217

### Patch Changes

- 10854d3: Allow isolated local devices to accept Browser service requests with a 90-second timeout. Reject request timeouts over the device's ten-minute limit before dispatch and report an actionable error.
- 66eab4e: Keep per-operation network fences out of device reports so isolated providers can refresh reports after instance creation and resume.

## 0.1.0-rc.216

### Patch Changes

- f7f9632: Allow existing local devices to reconnect and resume after their provider moves from full access to isolation.

## 0.1.0-rc.215

### Patch Changes

- 17423fa: Allow up to 10 MiB of files per device service spec in both isolated and full access extensions.
  Request and reply messages still allow 8 MiB each. Transport rates and device frame limits
  still apply. Extensions exceeding the file limit now receive the total size and how to reduce it.
- Updated dependencies [17423fa]
  - @capybara-hq/plugin-sdk@0.1.0-rc.149

## 0.1.0-rc.214

### Patch Changes

- 90c1056: Add an in-house in-cluster Kubernetes API client to the kernel (pods, leases, PVCs, NetworkPolicies, resource quotas, TokenReview, SelfSubjectAccessReview, watch and `v5.channel.k8s.io` exec) with a pinned cluster CA, token rotation, strict parsing and bounded responses, and `startFakeKubernetes` in `@capybara-hq/testing`.
- 8df02e2: Declare named light and dark icons in plugin.json and use them in conversation targets and plugin page avatars. Conversation target providers must replace image URLs and inline data with a declared icon key or omit the icon. Existing conversations without a stored key show a neutral avatar.
- Updated dependencies [8df02e2]
  - @capybara-hq/plugin-sdk@0.1.0-rc.148

## 0.1.0-rc.213

### Patch Changes

- 960cb88: Allow isolated extensions to use declared device services, loopback grants and site access
  in catalog 22. Host services still require device full access. Remove the deviceAccessFixture
  test switch and use the reviewed revision grant in the isolation harness.
  
  During a rolling upgrade, catalog 21 replicas can stop or refuse host services approved
  under catalog 22 with device full access alone. They fail closed until upgraded. This
  temporary availability impact does not grant additional authority.
- e0b8834: Read extension deployment strings declared with `secret()` at startup from `CAPYBARA_EXTENSION_CONFIG__<EXT>__<KEY>_FILE`. A file on an unknown or public field blocks extension activation. Remove the direct variable when using a file. Compose now mounts the S3 credentials in private files for kernel containers. Protect rendered Compose output because it includes the SeaweedFS server identity.
- 32f27f8: Add the reference Helm chart base (`docker/helm/capybara`): the api, worker, gateway and web Deployments with probes, a pre-install / pre-upgrade migrations Job, a ConfigMap for the kernel config, secrets read only from existing Secrets mounted as files, NetworkPolicies, optional HPAs and Ingresses, and images pinned by digest. The kernel now reads `CAPYBARA_GATEWAY__*` variables (such as `CAPYBARA_GATEWAY__INTERNAL_URL`) as config; before, the `CAPYBARA_GATEWAY_` prefix was ignored wholesale and only the Compose variables `CAPYBARA_GATEWAY_PORT` and `CAPYBARA_GATEWAY_TRUST_PROXY` should have been.
- Updated dependencies [960cb88]
  - @capybara-hq/plugin-sdk@0.1.0-rc.147

## 0.1.0-rc.212

### Minor Changes

- c4d2548: Breaking change for operators: the kernel refuses to start with `net.deviceEngines` set.
  Remove it, `CAPYBARA_NET__DEVICE_ENGINES` and `CAPYBARA_NET__DEVICE_ENGINES__*` before upgrading.
  Catalog 21 removes `ctx.net.deviceEngine` and refuses revisions declaring `permissions.net.deviceEngine`
  even under full access. Upgrade device-docker to a revision using the kernel broker.

### Patch Changes

- 291ce10: Pass the Compose master key, setup token and kernel device-engine caller secret through private files to keep their values out of container inspection. Compose requires a nonempty CAPYBARA_SETUP_TOKEN.
- de15204: Allow the exact reviewed local device service launch while keeping device credentials and ordinary commands protected.
- 61e9c8b: Reject public suffix wildcards such as `*.github.io` in new public host allowlists and operation rules. Existing platform and organization settings remain readable. Replace these entries with narrower domains before saving the list again.
  
  Before upgrading, remove public suffix wildcards from `devices.network.hosts` in configuration files or Nacos and from `CAPYBARA_DEVICES__NETWORK__HOSTS`. The kernel refuses to start with these entries in startup configuration.
- Updated dependencies [61e9c8b]
- Updated dependencies [c4d2548]
  - @capybara-hq/plugin-sdk@0.1.0-rc.146

## 0.1.0-rc.211

### Minor Changes

- 121b3fa: Read secret kernel settings from mounted files with the _FILE environment variable suffix.

### Patch Changes

- b09dd23: Catalog 20 admits channel@1 in isolation. Once every live replica reaches catalog 20, the kernel retires the channel forcing key. Other full-access requirements still apply. The isolation test harness rejects the removed `channelFixture` admission flag.
- 24de5c2: Restrict frozen E2B transitions to receipt processing, skip retired credentials and retry unresolved frozen creates at most daily on inventory sweeps.
- Updated dependencies [b09dd23]
  - @capybara-hq/plugin-sdk@0.1.0-rc.145

## 0.1.0-rc.210

### Patch Changes

- 5e91f48: Mark the engine and cloud device transports at permission catalog 19. Require verified Docker and E2B brokers for isolated work. Keep third-party cloud providers on reviewed server full access in the kernel and plugin checks. Refresh Compose approvals and remove the device fixture placement override. Pin device-docker rc.46 and the matching sandbox and egress images. Enable the five Docker service methods for the reviewed plugin and agent pair. Use the rc.46 private h1 template when installing device-e2b from the marketplace.
- Updated dependencies [5e91f48]
  - @capybara-hq/plugin-sdk@0.1.0-rc.144

## 0.1.0-rc.209

### Patch Changes

- 4c61eb6: Connect isolated device-local providers to the gateway for hello, consent, service events and close. Validate the connection and its revision before publishing the first report and ready response.

## 0.1.0-rc.208

### Patch Changes

- cd50bdf: Catalog 18 admits isolated model-provider@2 revisions. The kernel retires the provider forcing key once every live replica reaches catalog 18. Other full-access requirements still apply. Remove modelProviderFixture from test admissions before upgrading.
  
  Both tiers now reject embedding inputs over the listing's maxInputTokens or missing a valid limit with invalid_request before dispatch. Expected cancellations no longer emit isolated model failure warnings.
  
  Installed isolated model revisions now bind using the reviewed package identity even when the stored extension section omits the duplicate name and version.
- Updated dependencies [cd50bdf]
  - @capybara-hq/plugin-sdk@0.1.0-rc.143

## 0.1.0-rc.207

### Minor Changes

- ade3d02: Enable sandbox services and viewer streams on Docker with a matching device-docker revision.
  The kernel records each launch so revoked services can be stopped across replicas.

### Patch Changes

- 99b1c8d: Pin the E2B supervisor to the shared v2 agent in sandbox image 0.1.0-rc.45.
  Use a private template built from that image. Network updates that return 404 or 409
  now refuse work while keeping the sandbox allocation. The fake returns 404 for a paused update.
- 2087f72: Require a recognized code on new failed external turns. Historical errors remain readable.
- Updated dependencies [2087f72]
  - @capybara-hq/plugin-sdk@0.1.0-rc.142

## 0.1.0-rc.206

### Minor Changes

- cfa242f: Add the operator command `capybara devices e2b cleanup-legacy` to list legacy E2B sandboxes
  and audit confirmed deletions. Review the team-wide dry run and pass its digest with `--confirm <digest>`. Only devices attributed to this deployment qualify.

### Patch Changes

- ad40b31: Allow the optional literal beta=true query on reviewed Anthropic message requests.
- ad40b31: Fix Ark model discovery failing when the in-flight tracker wraps a read-only provider method.
- cc46c4f: Update the Docker sandbox agent digest to match the device-docker rc.45 source pinned by bootstrap.
  Docker deployments need a sandbox image built with the matching agent tree.
- 2ecb89d: Verify E2B network updates through sandbox details before continuing work or pausing for erasure.
  The fake E2B server now reports the internet switch and egress rules on sandbox inspection.
- e27b346: Use the reviewed E2B domain when sandbox responses omit it. Reject conflicting domains.
  The fake E2B server now omits the field by default, matching the hosted API.
- ad40b31: Report isolated model failures with fixed stage and reason codes without including provider text.
- ad40b31: Accept zero token limits for non-chat models in isolated listings while keeping chat limits positive.
- 758ea12: Keep in-flight drafts valid when an equivalent replica joins. Recheck permissions when a stale replica resumes serving a revision.
- f5f478b: Extract the v2 service and relay client from the E2B transport without changing provider capabilities.

## 0.1.0-rc.205

### Patch Changes

- 2c994fd: Allow isolated Bailian requests to reach the exact workspace origin bound to a reviewed credential placement. Refuse redirects and changes to the effective configuration or grant epoch.
- 6dd73c7: Identify unavailable `ctx.dialIn` and `ctx.devices` reads during isolated extension setup in
  lane startup warnings. The kernel supplies the diagnostic without exposing extension error text.
- Updated dependencies [d8668eb]
- Updated dependencies [fb55c93]
- Updated dependencies [e77ac2e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.141

## 0.1.0-rc.204

### Minor Changes

- 8dc1ae9: Catalog 17 isolates supported dial-in device providers and `conversation-target@1`.
  Engine and cloud providers and device access still require server full access.
  Grants with the old unqualified device-provider@2 forcing key require a new review.
  Bootstrap review hashes changed. Deployments that approved the previous batch must
  approve the new batch as described in docs/deploy/upgrade.md.
  
  On upgrade, revisions with that old grant enter pending review. Their running device
  host services are stopped and cannot start again until the revision is reapproved.

### Patch Changes

- 647dd98: Recover sandbox reservations under capacity pressure after a supervisor ends its session and Docker confirms the container is absent. Expose retained reservations in guard logs and the node budget.
- 737ecb2: Reserve bounded preflight capacity per revision for isolated device controls so that ordinary
  calls cannot prevent a kill or service stop from reaching the device.
- aabd25d: Group external conversations by tool and device and preselect the group's device when starting a conversation.
- 60250e1: Project mode tiers, review and restart requirements for managed conversations. Review full access at launch and refresh conflicting mode decisions before confirming again.
- b3449c8: Allow conversation target providers to supply inline SVG icons up to 8192 characters and reject other data URLs.
- Updated dependencies [8dc1ae9]
- Updated dependencies [749bf35]
  - @capybara-hq/plugin-sdk@0.1.0-rc.140

## 0.1.0-rc.203

### Patch Changes

- c66120c: Recheck the required object store's grant when a sibling starts concurrently. Refuse changed or revoked grants and identify the failed readiness check in startup errors and logs.
- 35667f4: Docker Compose routes Docker devices through the device-engine guard: `device-engine-guard` (the
  kernel image, non-root, on no network) is the only service that mounts `/var/run/docker.sock`, and
  `sandbox-proxy` (HAProxy uid 99, the device-docker ACL v2) reaches only the guard's Unix socket. New
  required `.env` values: `CAPYBARA_DEPLOYMENT_ID`, `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET` and `CAPYBARA_DOCKER_GID`, plus the
  guard's copy of the caller secret in `secrets/device_engine_caller_secret` beside `compose.yaml`
  (0400, owned by uid 10003; `CAPYBARA_DEVICE_ENGINE_CALLER_SECRET_FILE` names another file).
  `sandbox-proxy` and the guard run read-only, and `sandbox-proxy` mounts
  `sandbox-proxy/haproxy.cfg` from beside `compose.yaml` instead of an inline config, so copy that
  file with it. The guard's key volume
  `device-engine-key` must be excluded from backups. The isolation overlay wires the peer probe
  (paired mode). `pnpm check:compose-sandbox` checks the rendered Compose models (now also `read_only`).
  
  The kernel's bootstrap marketplace pin moves to the plugins commit that ships the guard-route
  `haproxy.cfg` (2a65171, the merge of capybara-hq/plugins#569), and device-docker to 0.1.0-rc.44,
  the version that commit lists.
- f1ff885: `@capybara-hq/testing` gains `startDeviceEngineGuardHarness`: the real device-engine guard started
  in-process with a fresh test caller secret, deployment ID, K and pinned images in temp
  directories, and a one-connection client that drives the challenge, the attest (its proof computed
  independently), business requests and the exec upgrade, directly or through sandbox-proxy, with extra headers on the challenge and attest. `socketDir`
  listens in a caller-prepared setgid directory, so the socket is in a group the test user need not
  join (production's 10005). The
  kernel exports `startDeviceEngineGuard`, `DeviceEngineGuardOptions` and `GuardReason` for it.
- 03db394: Route Docker device work through the kernel transport under the device lease. The kernel checks the
  deployment configuration, requires runsc for isolated work and checks the live host.no-isolation
  grant for device-only work. Each replica verifies the instance against its recorded CPU, memory and
  disk limits. Migration 0300 retains the separate workspace quota across instance replacement.
- 9be3c4a: The Docker production transport runs commands and owns each device's network (core#2312 C4b).
  `exec`, `startBackground`, `backgroundStatus`, `backgroundTail` and `kill` go through the agent
  supervisor, every agent exec as user `0`. Secure input travels in the v2 stdin frame.
  The command uses the proxy IPv4 address from the current inspect.
  Service methods answer `capability_missing`. `syncServiceNetwork` stays deny-all. The
  stop and kill path still needs no image.
  
  Each instance joins only `cap-device-<device>-net`, an internal bridge without IPv6. Its only way
  out is the device's egress proxy `cap-device-<device>-egress`: mount-free, user `1000` and fixed
  limits, on the shared egress network and the device network. Its labels carry the network fence
  and a digest of its rules, and it is checked by inspect and its health probe before use. Only a
  call under the device's exclusive lease republishes the proxy: it refuses a higher published
  fence, then deletes the inspected proxy by its Id, creates and starts the new one, checking the
  lease before each step and removing what it created if anything fails. While the proxy is missing,
  the instance has no egress path. Retiring a device removes its proxy too.
  
  A shared call that finds the proxy different is refused, typed, after inspects alone. The kernel
  then makes one exclusive upgrade and republishes the confirmed publication. A read retries once.
  `exec`, `startBackground` and `writeFile` record and answer one neutral text, live and on replay:
  nothing ran, run the call again. A failed republication is logged and counted
  (`capybara.device.network_republishes`). Nothing loops.
  
  The device-engine guard scopes networks the way it scopes mounts. An instance may join only its
  own device's network, and the egress proxy only that network and the egress network. Network
  creates are limited to those names, with the profile's one driver option and no IPAM choice. It
  refuses an Engine older than 26.0.0, which forwards an internal-only container's DNS to external
  servers (moby/moby#47589, CVE-2024-29018). It removes a container by Id only for a device's egress
  proxy. The kernel route binds container and network names to the dispatch's device.
- f4d2391: The Docker production transport serves profile v2 and its lifecycle and file methods
  (core#2312 C4a). Names are deterministic (`cap-device-<device>` volumes `-ws`, `-skills` and
  `-state`, the container `cap-device-<device>-g<generation>`). The container runs `/opt/cap/init` as
  root with `Init`, a read-only root, every capability dropped, private namespaces, a root `/run/cap`
  tmpfs, the state volume at `/var/lib/capybara`, and a seccomp profile sent inline: the Docker
  default without `ptrace`, `process_vm_readv` and `process_vm_writev`, pinned by its SHA-256. Every
  profile constant is checked by inspect before the start. The agent is reached only by short
  attached execs of `/opt/cap/supervisor` as root, one v2 frame each; create and resume run `settle`,
  `harden` and `version` against the pinned agent digest before any work. The guard and the
  sandbox-proxy ACL admit exactly that `SecurityOpt` and that exec, and device-docker's declarations
  are the transport's.
  
  While a pinned image is missing the route still sends the stop path (inspect, unpause, stop, kill
  and remove) of the dispatch's own device. A started instance whose `settle`, `harden` or `version`
  refuses is removed in the same dispatch. The inspect also fails closed on any HostConfig field
  outside the profile that is not at Docker's default, on missing masked or read-only paths, on an
  AppArmor profile other than the default and on foreign labels. The guard holds each image to its
  exact profile: sandbox mounts only at `/workspace`, `/skills` (read-only) and `/var/lib/capybara`,
  tmpfs only at `/tmp` and `/run/cap`, user `0`, `PidsLimit` 1024 and no swap; the egress proxy
  mount-free as user `1000` with fixed limits. runsc counts as registered only with `--oci-seccomp`,
  without which gVisor ignores the seccomp profile.
  
  A create whose instance was never recorded owes its destroy: the next create on the same files
  destroys the name first, for every provider, and the every-minute sandbox sweep destroys it by
  name once its `creating` row on a ready file system is two minutes old (twice the create deadline, in database time). New platform-only settings `sandbox.limits.maxCpu`
  (64) and `sandbox.limits.maxMemoryMb` (262144) bound `sandbox.limits.cpu` / `memoryMb` and every
  organization's override, refused at save time; Compose passes the same values to the
  device-engine guard (`DEVICE_ENGINE_MAX_CPUS`, `DEVICE_ENGINE_MAX_MEMORY_MB`, from
  `CAPYBARA_SANDBOX_MAX_CPUS` and `CAPYBARA_SANDBOX_MAX_MEMORY_MB`), which refuses a larger instance.
- Updated dependencies [96dd387]
  - @capybara-hq/plugin-sdk@0.1.0-rc.139

## 0.1.0-rc.202

### Minor Changes

- a63abca: E2B create finality (#2312), behind the device provider fixture. An E2B create writes its intent
  first: the reservation, a pending intent with its request digest and a reconcile job, capped at
  one pending create per device and four per org. The send has a database-time budget; a definite
  reply binds and a definite E2B refusal retires, and anything else stays pending. The
  `device-create-reconcile` worker job waits for the database fence, claims the intent, looks the
  allocation up by its marker with its own key version and adopts only this request's sandbox,
  settles no effect when there is none, and hands several (or a foreign echo) to cloud erasure
  recovery with a `create_multiple` orphan record. Failed lookups back off; 20 failures or 7 days
  end the create unresolved. New metrics: `capybara.device.e2b_create_intents`,
  `e2b_create_refused`, `e2b_create_settled{outcome,by}` and `e2b_create_reconcile_failures`.
  
  `startFakeE2B` gains `dropReplyNext(match)` (the effect happens, the reply is lost) and
  `GET /sandboxes/{id}`.
- c3b12b0: Add E2B lifecycle and v2 agent work behind the isolated device provider fixture. The kernel
  pins each private envd destination, records network writers and stop requests, and resolves
  name-based cleanup through the allocation ledger. The E2B fake supports streamed input,
  network readback and an injectable supervisor for transport tests.
- 5437ca5: Add sandbox service calls and generation-bound viewer streams to the isolated E2B
  transport. Keep activation gated until the shared agent image implements the service
  contract. Record service launch tags against their original allocation for scoped stops.
- 68a5b0b: Recover E2B stops with the original allocation and pinned credential after plugin removal.
  Refresh bound device reports and erase running or paused sandboxes through the cloud
  recovery worker.
- 15cf01b: Enforce PostgreSQL row-level security by default. Use a restricted serving role and a separate migration owner. Serving roles cannot own kernel tables or belong to a role that owns them.
- 102a954: Run Lark event discovery and the long connection in the gateway under a reviewed channel grant.

### Patch Changes

- bae5b73: The platform model gateway admits Anthropic's `GET /v1/models/{id}` (the SDK's `models.retrieve`)
  for isolated revisions: one path segment in the model id grammar, no query, the same origin,
  prefix and `x-api-key` placement. In `model-provider.stream` the id must be the call's own
  model. In `model-provider.listModels` it must be one of the configured `models`. Without a
  catalog only the list GET is available. A placement declares it with the path prefix `/v1/models`.
- 66d4803: Allow Ark providers to discover endpoints through a reviewed ListEndpoints operation during
  model listing and deployment checks. The kernel owns signing and returns only discovery fields
  or a fixed failure reason.
- 2d2586d: Tailor Bash network guidance to the recorded device sandbox without assuming every provider sets up an HTTP or SOCKS proxy.
- 30cec88: Command review: a `cd` outside the write roots now moves the reviewed working directory, so a line
  that only reads there (`cd ~/Desktop && find . | head; du -sh .`) runs without an approval or a
  write-directory request; a line that may write after such a `cd` is reviewed as before.
- b56acbc: Check local DNS answers before proxy CONNECT and route granted private hosts directly. Platforms with a proxy that enforces private-address denial can explicitly delegate DNS checks with net.proxyResolvesNames.
- f59a447: Keep E2B deployment configuration in the kernel during isolated device calls and
  remove network error details that could contain credentials.
- 837da49: `ctx.models.embed` now refuses an input whose kernel token estimate (ASCII characters ÷ 4, one
  per other UTF-16 code unit) is over the model's `maxInputTokens`, with `ModelError("invalid_request")`
  before any `model.request` hook or provider call, on in-process and isolated providers alike. The
  estimate undercounts dense ASCII; the provider's own error remains the backstop for those inputs.
- 7b9d452: The isolated device wiring is installed at boot on every replica, with no test seam: the relay's
  isolated capture, the gateway's isolated serving, the device call facade and the device providers'
  isolated entry (#1519, 5.3a M1). They are disposed at shutdown. Nothing is placed isolated yet:
  every released device provider still carries its forcing key and runs in process until the 5.3a
  marking. Defense in depth kept for that marking:
  
  - the admission isolates a device provider only when every transport its keys declare is marked;
  - the isolated broker refuses the Docker and E2B engines;
  - an isolated device refuses work that widens device access before anything is sent: work
    outside the sandbox; a create, resume, service ensure or file-system create wider than the
    device's current authority; an exec or background start whose body is not exactly the
    kernel's own request; and any approval but a standing grant or a one-time approval, which runs
    bound to its op and command (admission MAC context, single-use marker). A spent approval tells
    the caller to ask the owner to approve the command again.
- e42bfa0: Clarify sandbox command review and verify model request observation for inline and streamed isolated embeddings.
- 837da49: Bind the model registration of any isolated revision that provides `model-provider@2`, keyed by
  the reviewed archive sha512 its grant is bound to, with embedding inputs counted by the kernel's
  token estimator against the host-resolved listing. The point stays unmarked: until 4.4a a model
  provider runs isolated only under the isolation test seam, whose `modelProviderFixture` is now an
  admission flag per plugin instead of an archive pin.
- 837da49: An isolated model provider may register setup checks beside its provider. They bind and run like
  every other isolated setup check (the setup-check lane, typed `ctx.net` HEAD probes the kernel
  sends under the revision's grant, the setup-check timeout, no config or secret projection); a tool,
  hook or any other registration still refuses the revision.
- 837da49: An isolated lane start checks the package tree it stages for the child against the file digests
  of the reviewed archive (a configured archive's snapshot, an install's verified package bytes),
  held outside the cache, and refuses a tampered, planted or missing file before the guard sees it.
- ed61534: Bind isolated device reports to a live device lease so revised reports invalidate pending approvals.
- 0938544: Refresh valid permission leases' synchronous confirmation timestamp when a grant-epoch poll observes the epoch unchanged, so synchronous provider calls (`TriggerSource.events`, `PushProvider.apps`, `WebFetch.configured`) are not refused during an unrelated grant-epoch bump's revalidation read after >5 s of quiet operation while keeping the 5 s revocation bound intact.
- 837da49: A reused unpacked package root is bound to the verified package: every sync reads the package
  bytes (checked against the recorded sha256) and reuses the root only when its files equal the
  digests derived from them. A root swapped in from another archive with a self-consistent marker
  is unpacked again instead of loaded.
  
  Every sync reads the package and derives per-file digests, a reused root included, so starting an
  installed extension now needs its package store: while the object store is unreachable, extensions
  whose packages it holds no longer start from the local cache (fail closed; running ones keep
  serving). A reused root is walked with `lstat`: only the host package links may be links, and a
  planted link, FIFO, socket or device makes it unpack again. Unpacked files are read-only (0444).
  Extension migrations, and the permission set computed from them, read each SQL file once, check it
  against the reviewed digests and use exactly those bytes; a migration file the review does not list
  refuses.
- 173c26b: Run provider conformance against packed isolated plugins and compare model calls across tiers. Add a test-only dual-replica gate for holding a named plugin's KV writes.
- 1a0b01c: Allow API and worker replicas to relay isolated dial-in device operations to the gateway
  holding the device connection. Stream opening and socket control still require a gateway.
- 9e15968: Commit device file resets with their audit record so a crash before queue delivery cannot lose the wipe. Replaying a completed reset leaves replacement files intact.
- defe546: Require review for direct and recursive reads of sensitive files, ambiguous operands, code-loading
  options, recursive tree output and sort temporary directories. Track explicit sort, tree and xxd
  outputs under the existing write policy.
- a89ea0e: Recheck the active execution claim at tool and model dispatch and require transactional writes under a run fence. A replaced worker cannot archive tool results. Sandbox cleanup stays under its lease, and OAuth refresh results are committed only if the original credential is still current.
  
  Record reviewed sandbox service launches before dispatch and retain confirmed starts across run takeover while the sandbox lease and generation remain current.
  
  Keep member credentials when the OAuth client is misconfigured and prevent a late client grant from restoring a disconnected connector.
- 6ccf683: Share host pattern matching and public suffix validation across the kernel and device. Export conformance vectors for standalone proxies.
- 88620c1: Show review holds on unattended task runs when a delegated operation still requires approval.
- 86e9025: Export the kernel's `assertIsolatedToolSchema` check from `@capybara-hq/kernel` and re-export it
  from `@capybara-hq/testing`, so plugin test suites can validate their tool input schemas against
  the exact isolated tool-schema subset without copying it.
- bae5b73: Isolated model providers can place their key on a reviewed request under the `ark-v1` and
  `bailian-v1` region profiles. The kernel derives the origin from the same effective config as
  the key. Review lists every possible origin. Each operation limits the method, path, query and
  DashScope headers. Bailian model lookup is bound to the current stream's model.
  
  Public Anthropic model retrieval now checks the same exact path and model as the private gateway.
  The isolated model broker rejects child-supplied Authorization, Cookie and X-Api-Key headers
  even on keyless requests. Image downloads without credentials use public-only network checks.
- Updated dependencies [66d4803]
- Updated dependencies [102a954]
- Updated dependencies [6ccf683]
- Updated dependencies [bae5b73]
  - @capybara-hq/plugin-sdk@0.1.0-rc.138

## 0.1.0-rc.201

### Minor Changes

- b429ed5: E2B: `device-e2b` registers the kernel-brokered `{ transport: "e2b", declarations }` provider. Its
  `apiKey` is brokered only for the reviewed config shape. Every E2B request goes through one
  kernel-owned endpoint, pinned to each route's endpoint digest and sent under `device-e2b`'s
  standing private-endpoint decision. The inventory sweep and the retire probe now send through it,
  and a route whose endpoint changed is reported as `e2b_inventory_unavailable{reason="endpoint"}`.
- b57164d: E2B sandboxes get keyed markers and an inventory sweep (#2312). The new kernel config
  `devices.e2b.markerSecret` (secret, platform-only, 32 bytes in base64) keys each sandbox's
  `capybara-sandbox-name` and the deployment's `capybara-deployment` metadata as HMACs. PostgreSQL
  keeps only its check value, written once by the first E2B create; a missing secret or a check
  mismatch refuses every E2B transport call, so a database clone with another secret can adopt,
  match or delete none of the deployment's sandboxes. Never rotate the secret, and run one live
  database per E2B team.
  
  Every 10 minutes the worker lists each E2B route's sandboxes by the deployment marker and deletes
  only late-create orphans: a sandbox whose marker maps to a dead allocation, seen twice at least
  10 minutes apart in database time, at most 20 per org per run. It stages the deletion on the
  allocation's own key version, or, when that version was released or retired (or recovery ended
  with the sandbox still listed), sends one `DELETE` with the route's newest key after recording
  the attempt. An unclear outcome is never replayed blindly: a later listing settles it, with
  retries backing off and taking at most 5 of the 20. Markers match across the deployment's E2B
  routes; only an allocation's own route acts on it, and unknown markers are only counted. New
  metrics: `capybara.device.e2b_orphans{reason}`, `capybara.device.e2b_orphans_outcome_unknown`,
  `capybara.device.e2b_inventory_truncated` and
  `capybara.device.e2b_inventory_unavailable{reason,placement}` (`markers`, `closed`, `no_head`).
  The E2B transport resolves its markers for every request. The production E2B listing stays
  closed until the brokered host route ships.
  
  The super admin's orphan candidate list shows the marker to search the provider console for (the
  keyed E2B marker, or none without a verified secret) instead of asking to correlate UUIDs.

### Patch Changes

- 4f020f8: Drop the obsolete device grant timing columns (migration 0295): grant and directory expiry,
  the reminder revision, work deadlines and acknowledged revisions, and dependency expiry. The
  migration refuses to run while a timed grant or directory is still live. Remove the dated
  withdrawal sweep and jobs, the owner list's `requiresConfirmation` flag and the one-shot
  `capybara devices withdraw-dated-directories` command.
- 8ca9090: Isolated dial-in requests carry an admission MAC keyed from the kernel keyring, bound to the org,
  device, request, connection, generation and expiry, and the gateway verifies it before writing a
  frame or correlating an answer: write access to Redis alone can no longer forge or redirect work.
- 5ae659d: Bind an isolated device-local stream to its viewer ticket: a kernel-minted, single-use binding
  with lifetime and byte caps, rechecked within the grant epoch and failing closed (still behind
  the isolation test seam).
- ee8405f: A traced isolated call now splits its brokered callbacks on both sides of the pipe (#2307). The
  child's frame coding report carries the answered callbacks of the request, summed:
  - `preMs`: entry to encode;
  - `writeMs`: encode to write;
  - `waitMs`: write to the answer's arrival;
  - `readMs`: arrival to decode;
  - `resumeMs`: decode to the caller's continuation.
  
  The kernel publishes each callback's `callback-read`, `callback-dispatch`, `callback-handle` and
  `callback-reply` stages. Transit is then the child's wait minus the kernel's turnaround, with no
  clock shared across processes. Diagnostics only: nothing is stamped and no clock is read for an
  untraced call, and the harness verdicts ignore the new stages.
  
  The traced invocation itself is split too. The kernel publishes:
  - `invoke-prepare`: from the serving diagnostic's `sendingAt` to the RPC call;
  - `invoke-write`: the call to the request's write;
  - `reply-read`: the reply's arrival to its decode;
  - `reply-resume`: the decode to the RPC caller's continuation;
  - `invoke-release`: the invocation's return to the end of its release.
  
  The child's report carries the request's `arrivedAt` with its `readMs`, `decodeMs`, `dispatchMs`
  and `handleMs`.
- 3a86ad9: A cold isolated admission reads its org capacity policy after its grant check again, as before
  #2323: the overlap brought no measurable gain at 500 members, so its extra code and the preflight
  slot it held for up to 200 ms after an early end are gone. The preflight query trace (the end and
  outcome of scoped standalone reads, the stage tag) and the load harness's overlap-aware stage
  accounting stay.
- 102f82e: The isolated PostgreSQL multiplexer no longer prepares a released backend ahead for its
  connection: every borrow runs its prelude (`DISCARD ALL` and the org scope) on its own path again,
  as before #2328. The paired 500-member round showed no gain and a regression (the extra prelude
  per call, few cold borrows prepared). Borrow traces and the load harness drop the prepare-ahead
  fields with it.

## 0.1.0-rc.200

### Minor Changes

- d8a5e38: The device-engine guard reports `allowMissingSourceForTests` in every attest answer and warns at
  startup while `DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS` is on. The kernel's Docker route
  refuses such a guard (`test_source_flag`) unless its own test seam accepts it, `capybara
  device-engine enroll` refuses it, and `capybara doctor isolation` shows it through an attest from a
  kernel container and checks the host Docker socket the guard holds (a gid-0 socket is refused).

### Patch Changes

- 9bc0c34: Traced isolated calls report more of a cold burst's time (diagnostics only, nothing without a
  subscriber): a pool checkout (and whether it opened a PostgreSQL session) and an awaited grant
  epoch read are published as wait records of the kernel query trace, and three cheap stages cover
  the kernel's own work from the preflight's end to the request's send (`invoke-scope`,
  `invoke-entry`, `lane-bind`). The isolation load harness neither counts nor subtracts the waits,
  so no verdict input changes.
- d2ab517: The isolated grant read reuses a prepared plan on scoped kernel pools (`db.rls` scoped or
  enforce). It was planned anew on every cold admission: its SQL contains `count(*)` and is longer
  than 4,096 characters, and the plan reuse refused both. Plan reuse now allows `count(*)`, and each
  connection may prepare up to 4 reads longer than 4,096 characters (none over 32,768). The grant
  read tests its required keys with one `?&` instead of one `?` per key, so every plugin shares one
  statement shape.
- 2017b23: A cold isolated admission starts its org capacity policy read when its grant check goes to the
  database, so the two overlap instead of running one after the other. Only the kernel's read runs
  early, and its 200 ms limit counts from its start. Its outcome, errors, logs and metrics are
  consumed only after the grant passes; a denied grant discards it, at the cost of a second query. A
  call that ends early returns at once, but its preflight slot stays held until its read settles (up
  to 200 ms), so early reads never exceed the org's preflight slots. A warm admission reads after its
  cached grant, as before, and starts no read when its caller left during the grant check. The
  preflight's kernel query trace now records when a scoped standalone read ends, whether it
  succeeded, and the stage a round trip belongs to. The isolation load harness counts overlapping
  nested stages once, and subtracts from the grant check only its own round trips.
- 4da87d5: The device-engine guard decides the container create body itself: only the profile's keys and
  values are admitted, `SecurityOpt` is exactly `no-new-privileges`, `CapDrop: ["ALL"]`, a read-only
  root and `Init` are required, the runtime follows the mode, a device mounts only its own volumes,
  and creates and pulls must name a pinned image in both modes. Volume creates use the local driver
  or the configured `DEVICE_ENGINE_VOLUME_DRIVER` (size only), and exec creates have an allowlist.
- 1558109: Adds the device-engine guard (`dist/sandbox/device-engine-guard/main.js`), the planned sole holder of
  the device Engine socket. Callers prove the new `sandbox.engineGuard.callerSecret` (secret,
  platform-only) on a per-connection challenge before they can attest. Each connection then holds
  one Engine connection and forwards only allowlisted requests after a fresh measured attest on it.
  Container and network creates must use networks with the kernel's profile, never one Compose made.
  Connections, attests and tunnels are bounded. The isolation guard can serve the matching peer probe
  (`EXTENSION_ENGINE_PROBE_SOCKET`, `EXTENSION_ENGINE_PROBE_KEY`). Neither is wired into Compose yet.
- be1b181: Adds the device Engine pairing record (`device_engine_pairings`, migration 0292) and the production
  Docker route on it, not yet wired into device dispatch. New platform-only config:
  `deployment.id` (`CAPYBARA_DEPLOYMENT_ID`) and `sandbox.dockerEngine.url`. The route attests
  through sandbox-proxy and the device-engine guard on one connection that it never redials. Every
  attest checks the guard's answer against `deployment.id` and the pairing record, and refuses a
  missing required fact. The first attest enrolls the Engine automatically when no Docker device
  exists. New CLI command `capybara device-engine enroll` for human re-enrollment.
  `capybara doctor isolation` now prints the pairing state and the AppArmor (SELinux) note, and flags
  the guard's missing-source test switch.
- 3f6bbd2: Retained cloud credential versions for the E2B transport (#2312, PR 1). Migration 0293:
  
  - Each version carries a per-route `seq`, a keyed fingerprint, a created time and `retired_at`.
  - An allocation records its `credential_origin`. A platform pin references its version
    (`ON DELETE RESTRICT`) and is checked live and unretired when reserved.
  - Orphan records name either an allocation or a cleanup resource, with a reason. Abandoned
    recovery now lists its resource.
  
  `CloudCredentials` snapshots the live key lazily with head-only dedupe and is the read-only
  credential store. A retired key's fingerprint is kept as a tombstone after release, so the same key
  is refused for new devices for good. Release clears retired pins before it deletes. Super admins list the versions
  (`GET /api/v1/admin/devices/cloud-credentials`, Platform operation
  `devices.list-cloud-credentials`, no web handoff until the page lands) and retire one (human-only). A retire only marks the version, and
  is refused while anything un-retired pins it unless an E2B 401 proves the key dead. In that case
  everything that names it ends retired or abandoned with an orphan record, and its devices are
  marked: every later use or create of one is refused with `device.engine_unauthorized`. The production probe stays closed until the reviewed sender
  is wired. The audit page's orphan list shows the resource id and the reason.
- 084d0a9: Isolated device-local execs: the owed kill of a cancelled or revoked command is delivered through the point as the kernel's worker, stops keep headroom past a lane full of ordinary work, and an abandoned exec's slot is freed as soon as the device confirms its end (its late answer or a kill naming its tag).
- ee45380: Isolated device-local execs: the reconcile job reads an uncertain command's status through a seventh narrow owner entry (`operationReconcile`), pinned to the operation's own tag, device, account and unresolved state; it never reads as the worker.
- b6dbc84: An isolated model stream is now traced under the load harness's diagnostic call id (#1519). The
  model lane captures the id at invocation and passes it to the lane call, so a traced stream
  publishes its preflight, grant-check, policy-read and admission stages. The kernel's frame coding
  stamps are published too, and the child reports its own frame coding with the first-record time
  (`firstDataMs`). Before, model streams carried no stages and no child frame coding report, so the
  first-delta row had no T_c. Diagnostics only: an untraced call reads no clock and the stream
  behaves exactly as before.
- fd7b469: Kernel pools with `db.rls: off` (the schema default) now reuse the plans of recurring reads, with
  the same bounds as scoped pools: a read is prepared on its second sighting, at most 64 per
  connection, at most 4 of them longer than 4,096 characters, none over 32,768, and no wildcard
  projections. `off` still sends no session setup. A session whose prepared read was deallocated is
  discarded, as is a session whose named read fails for any other reason (such as a result type a
  migration changed under it). Like the scoped modes, `off` now needs session-capable PostgreSQL
  connections: a transaction-mode pooler (PgBouncer `pool_mode = transaction`) is unsupported in every
  `db.rls` mode.
- 152b084: The isolated PostgreSQL multiplexer prepares a backend ahead: a clean release by a connection
  whose invocation is live, with no borrow waiting, runs the full prelude (`DISCARD ALL` and the
  lease's org scope) at once, so that connection's next transaction starts without the prelude's
  round trip on its path. The backend is marked for that one connection and lease; any other
  borrower, and the connection once it or its lease ended, gets the prelude again. Borrow traces
  say whether a borrow was prepared ahead or prepared one, and the isolation load harness reports
  the preludes per call.
- b84213e: `ctx.net.websocket` no longer drops frames that arrive together with the handshake's answer. The
  socket stays paused from the handshake until the kernel's wrapper listens, so a server that sends
  right behind its `101` (a Slack Socket Mode server flushing envelopes it queued for the app) is
  read in full. Before, a gateway that took over a Slack connection could lose those envelopes,
  and they stayed unacked on an open socket (plugins#546).

## 0.1.0-rc.199

### Patch Changes

- 4dc3158: An isolated child's device access uploads and answers also reserve in their lane's share of the
  replica's codec sink budget (64 MiB): one lane's calls can no longer spend the budget every
  other lane's codec results share.
- 547b474: A host service start the owner denies removes the placement row it wrote before asking the
  machine. A device service event dropped because its host service permission was revoked is
  logged as such, not as an extension with no handler.
- ffa333d: `PersonalDeviceView.hostServiceStarts` lists the latest start outcome of each of the calling
  extension's declared host services on the person's device: `waiting` (the machine was asked and
  may be asking its owner), `denied` (the owner refused that start on the machine) or `running`,
  each with the time it was recorded. The kernel records it under the device lock in the
  transaction of each step; the next start replaces it, and a confirmed stop or the device's
  deletion removes it. Only `personalDevices` shows it: to the person, on their own devices.
- 683f53e: Let an isolated device-local exec run to its command's own timeout (test seam only): the exec's
  relay capture covers the command's bound, the answer margin and room for the lane, up to the
  isolated RPC's leased bound (24 h), instead of one unary request (60 s). Only an exec may outlast
  a unary request, at capture and in the queued item.
- 9322371: Isolated revisions with host services activate under their live device grant, and their host
  service requests may carry a body beside the frame.
- a85c617: The isolation load harness applies the 4.3a gate-round rulings (#1519). A pin overshoot or a
  post-run `path` drift voids a run only when a verdict flips under the pinned or post-run values.
  A lane-count rise of pressure lanes reaped in time is no leak. Every step checks each observed
  idle reap against its 10 s grace: one at or over it makes the step invalid, which the ramp runs
  once more and stops at when it is invalid again. Lane start rows use the raw start samples. A
  negative model first delta passes. Fairness runs at its fixed demand without a sustainable step,
  and `capacity` runs a two-replica revocation step whose skip fails a formal round. `T_c` and the
  tail attribution come from one traced sub-window per step, both arms traced alike, while the
  verdict windows run untraced; the `net` handler's `T_c` is its own work, with the upstream's time
  it excludes reported as its own external stage. The harness's diagnostics subscribers never
  throw: they record their errors, which make the run's calibration unusable.
  
  For the harness only, the kernel stamps a traced call's frame coding, its multiplexer borrows'
  own work and its config fingerprint on the stage channel, traces a model stream under a
  diagnostic call id the harness enters, and publishes each idle reap's tick and container stop.
  The isolated child (the lane image) stamps its own side of a traced call's frames and reports
  them on the call's terminal frame (`frameCoding`), which the kernel publishes on a new child frame
  coding channel. Nothing is stamped or published, and no clock is read, without a subscriber.
- d0d501b: `ctx.net.fetch` takes `opts.idleTimeoutMs`, the response body's idle bound for that request
  (undici's per-request `bodyTimeout`; default `NET_IDLE_TIMEOUT_DEFAULT_MS`, 300 s, now stated).
  A long-lived stream states its own bound, or 0 for none, which is accepted only with an
  `init.signal`: without one the request is refused before any I/O, in process and through the
  isolated broker alike. A model provider's fetch inside its stream inherits the model's idle
  watchdog (`streamIdleTimeoutMs`, else `runtime.streamIdleMs`) plus 5 s, so a long silent stream
  ends with the watchdog's `timeout`, not a transport error at 300 s.
- 01c6461: An isolated service event handler's call now ends with its delivery attempt, when the attempt
  times out or the host service permission is withdrawn. A handler can no longer keep writing after
  its attempt failed.
- 988b46e: The Slack Socket Mode heartbeat measures its 5 s pong deadline from the oldest unanswered ping
  instead of from the last pong. Before, a ping tick that the event loop ran later than the pong's
  round trip closed a healthy connection with `1008 heartbeat expired` (a regression from #1971;
  capybara-hq/plugins#546).
- Updated dependencies [ffa333d]
- Updated dependencies [d0d501b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.137

## 0.1.0-rc.198

### Patch Changes

- aedeafe: An isolated child's `ctx.deviceAccess.request` and `ensureService` are brokered to the host with
  the invocation's own live tool call. A body or service files above one 64 KiB chunk travel as an
  upload bound to the invocation, and a large answer is read back in chunks. Each upload and answer
  holds at most `DEVICE_SERVICE_MAX_MESSAGE` bytes and is reserved whole in the replica's codec sink
  budget. At most two count per invocation, a taken upload until its call settles, and a request
  without room for its answer is refused before dispatch. Past dispatch, `overloaded` does not mean
  the request was not sent. Chunks must arrive in order. Service files cross as an ordered manifest
  (paths checked, the entry among them, env names as the device provider codec allows). The
  timeout never passes the invocation's deadline. A watcher run sends only `ifRunning` requests,
  with the watcher's own call, and drops its reports.
- 1ed5858: An isolated child's tool `ctx.deviceAccess.loopbackPorts` is brokered through one loopback listing
  per invocation. The listing is bound to the live tool call, the owner's conversation, its root and
  the root's bound device. The backend lookup compares that expected key before it reads a row and
  never follows a replacement. Each read rechecks the live scope, the revision and its permission
  lease. It also compares a PG change history: table `device_listing_changes`, advanced by triggers
  under the standard org RLS policy and swept an hour after its entity is gone. That history is the
  last read before delivery; a synchronous check in the same job then confirms the revision is
  still live and the bound provider still loaded at the version it had at bind. A provider's
  deployment config now advances the grant epoch, and the root's automation advances its history. Watchers, gateway roles and superseded revisions are refused.
- b5f3638: An isolated child's conversation target calls and org UI actions and queries can now run
  `ctx.deviceAccess.personalDevices`, `ensureHostService` and `hostRequest`. The child names the
  person by a reference that is valid for that invocation only, and the host runs the revision's own
  `ctx.deviceAccess` with the kernel's original person handle. `personalDevices` reads only the
  invocation's own person. `stopHostService`, tool-scope host calls and these methods outside such an
  invocation stay refused. Under the isolation test seam, the boot check of a config-declared archive
  leaves its host services' device realm to activation, which reads the live grant.
- ff63b67: A viewer's panel request stops as soon as its route's client leaves or the invocation ends, not
  only at its timeout, in process and for an isolated child. An isolated child passing a viewer
  scope outside its route is refused `not_owner`, as in process, with the same text.
- d2cf04a: An isolated child's viewer device access methods are brokered for a unary route invocation:
  `streamTicket`, `addNetworkHosts`, `answerHandoff`, `grantLoopbackPort`, `revokeLoopbackPort`,
  `loopbackPorts`, `siteGrants`, `revokeSiteGrant`, and a panel `request`. They are admitted only
  for an org embed caller with a conversation, with no tool or watcher call. Each runs on the host's
  scope from the route guard with the viewer read once from the request and a 30 s deadline. The
  backend reads the viewer from `DeviceAccessCaller.viewer`, never from AsyncLocalStorage, and under
  a route deadline clamps the loopback refresh to 8 s. Only allowlisted `ApiError` codes cross, per
  method, as an `ApiError` with a fixed message and the code's status; everything else refuses.
- 2745ca4: An isolated conversation target provider can now register `ctx.deviceAccess.onServiceEvent`
  during setup. The existing delivery job runs each event on a worker lane and waits for the
  child's handler. The handler's conversation writes reach only the device owner's conversations
  on that device, and each write names its conversation. Only a resolved handler advances the
  delivered sequence, and a revoked grant refuses the event before the child runs.
- 31475dd: The isolation test seam gains `deviceAccessFixture` (5.1e): a named test plugin that declares
  device access is admitted to the isolated tier, and the execution decision drops only the server
  forcing keys of `permissions.deviceaccess`, `.loopbackports` and `.siteaccess` for it (host services
  stay refused). Every isolated child's `ctx.deviceAccess` is now a frozen object whose methods refuse
  with `DeviceAccessError` `capability_missing` and no broker frame, instead of a getter that throws
  when the group is read. Production placement is unchanged.
- 35afa1c: An isolated child's `ctx.deviceAccess.reportBlockedHosts`, `requestSiteAccess` and tool-scoped
  `siteGrants` are brokered to the host, which runs them with the invocation's own live tool call
  (a call identity the invocation does not hold is refused). `siteGrants` reads the acting account
  and the live conversation only. Errors cross as `DeviceAccessError` with the fixed broker message.
  Report frames follow the per-invocation limits (32 frames, 64 hosts per frame, 256 hosts), past
  which they are dropped, and they settle before the invocation's result. Watcher runs drop reports
  and refuse site calls. The other methods still refuse without a frame. Placement still isolates
  such a revision only under the isolation test seam.
- d2cf04a: `ctx.deviceAccess.request` takes a viewer's `DeviceAccessScope` instead of a tool call inside a
  unary route handler serving that verified viewer: the kernel checks the scope against the route's
  viewer field by field, always runs it `ifRunning`, cuts its timeout to the route's remaining
  budget, and refuses `not_owner` anywhere else. A Browser request made with a tool call context
  that is not a live tool call is refused (the panel uses the scope form). An `ifRunning` request no
  longer binds a device to a conversation without one. A unary route's device access budget counts
  from the request's receipt, in process too, and a clamped loopback refresh leaves the answer a
  second. The route device access seam is host-only, and an expired embed caller is refused at use.
- 5ea2851: Bind isolated device-local provider calls to their kernel callers (test seam only): each lease point
  hands its lease and authority to the provider explicitly, the conversation-deleted notice, the owed
  loopback refresh and the service network renewal act as the device owner read from the kernel's
  rows for their one method (dropped when the owner is removed or disabled), a service request or
  start that cannot fit its budget is refused before any frame, and the relay checks a service
  admission's owner and a service spec's file and env keys.
- ca233c0: Harden the isolated device-local work pipe (test seam only): a sent request with a lost, withheld
  or forged answer is reported as an unknown outcome, an exec whose answer cannot fit its budget is
  refused before any frame, and only the device owner acts on the machine (a worker only stops work).
- 3286121: Isolated device providers (test seam only): service calls (ensure, status, stop, request, host
  stop, tree stop and service network sync) run through the broker step, stops on the reserved
  control path, and the dial-in relay carries the service bodies to the authenticated socket.
  openStream relays only the open step: the host then holds the stream over its own tickets,
  closes it on caller abort, revocation, lease loss or connection replacement, and caps held
  streams per lane and org.
- 064d2d2: Isolated device streams (test seam only): the per-lane stream slot is reserved before the open
  step, so an open over the cap never reaches the machine; a stream the machine closes is released
  at once (its last delivered messages stay readable); openStream is refused when the caller's
  deadline is more than 60 s away; a failed idle recheck closes the stream as revoked.
- 961b9cc: Isolated device providers (test seam only): lifecycle, file and command calls run through the
  broker step on a host-built request, and the dial-in relay carries these ordinary requests to the
  authenticated socket with the body bound into the pin. The child relays a one-use receipt and
  never sees file bytes, command input or output.
- 7e0e369: Under the isolation test seam's device access entry only, a host service no longer forces the
  server in process: the server stays isolated and the host key forces the device realm, which the
  isolated admission takes from the live grant (never a harness flag). A device-only grant keeps
  host services for that seamed server until its device realm is revoked. Production placement and
  grants are unchanged.
- ca0cebd: The isolation load harness judges its latency rows (warm and cold p95 / p99, model first delta,
  lane start) against an expectation computed on the run host instead of fixed milliseconds
  (#1519): it calibrates the host (chain, lane start, CPU and `path` probes), writes the
  expectation and its SHA-256 before the isolated arm, marks a saturated window invalid (which ends
  a capacity ramp), and reports a "Hardware-derived expectations" section. The fixed figures stay
  as 4 vCPU reference values. For the harness only, the kernel exports the RPC frame coding, the
  sandbox start and RPC peer (the lane start probe goes through the guard), the path benchmarks
  of each platform component (`openPathBenches`), `EffectiveConfigs` (the harness resolves a
  call's config as the tool pipeline does), and diagnostics channels for a traced call's path
  stages (with the thread's schedstat wait) and its own kernel PostgreSQL round trips; they
  publish nothing without a subscriber and a call id; a kernel round trip is attributed to the
  call that issued it whatever context checked its client out, and a traced borrow counts its round
  trips. The isolation stack's readiness waits fail at once when a container exits, with its exit
  code and last log lines, and the files it hands to containers are made readable whatever the
  umask. A failed isolated `initialize` carries the child's reason as the error's detail (never in
  the error itself), so a lane that cannot start says why.
- 67fa838: Isolation diagnostics: a traced isolated call's brokered `net.fetch` now publishes its stages on
  `capybara.isolation.netFetch` (policy, egress check and DNS lookups, dispatch, new or reused
  upstream socket with its connect time, response headers). The isolation load harness reports them
  per call as `kernelTiming.net`, with the `net.read` callbacks that deliver the body (#1519).
  Diagnostics only: untraced calls allocate nothing and no behaviour changes.
- b24c099: Isolated extensions: the child now sends an invocation's `ctx.db` connection checkout waits (the
  `capybara.isolation.pg_acquire_seconds` histogram and the `capybara.isolation.pgAcquire`
  diagnostics channel) on the call's terminal RPC frame instead of in a separate
  `broker.metrics.pgAcquire` callback, so a call costs no extra frame, hop or serving callback
  permit for its metric, traced or not (#1519). The terminal frame is the answer or the error
  alike: a call that fails (a refused lease at the lane's limit, an exhausted backend pool) or is
  cancelled or runs out of time still reports its waits. Failed checkouts now count too, with how
  long they waited: the histogram gets an `outcome` label (`ok` or `failed`), so `outcome="ok"` is
  the checkout latency the histogram showed before. The kernel asks for the waits only on an org
  lane of a revision that declares tables. At most 64 samples per frame, rounded to the
  microsecond; only a lane that closes before the child answers sends none. The diagnostics event
  carries the call id of a traced call and its failed waits apart.
  
  New counter `capybara.isolation.pg_acquire_samples_dropped`, labelled like the histogram without
  `outcome`: the samples a call could not send, those beyond its 64-sample reservoir and those left
  off a terminal frame that would not fit with them, at the 256 KiB frame limit or under
  write-buffer pressure (a lost metric never fails the call: the frame goes without its waits and
  carries their count instead). The count is child-reported, so the kernel accepts only an integer
  from 0 to 1,024 (16 reservoirs) per call and closes the lane on a fraction, a negative count,
  more than that, or a count on a call that did not ask for waits.
- 33783dc: The dial-in `settled` receipt no longer has a `sameBoot` proof: protocol 8 work recorded no process containment, so only a reboot of the original machine settles it. The kernel now challenges a machine that owes legacy work on its original boot even when only host debt is owed, so the device can stop what it can and ask its user to restart, and it accepts only a reboot receipt. The fake dial-in machine's `settle` option returns `false` or a reboot proof.
- 30ce6de: Object storage runs only in the isolated extension tier. A replica without
  `extensionHost.isolation` refuses its object store and does not start. Any other `object-store@1`
  provider beside the required bootstrap store is refused, not elected. The CLI no longer sets up
  object storage: `capybara bootstrap` leaves entries whose files need it to the next kernel start,
  and `capybara plugins import` refuses them (import from `/admin/plugins`). The isolation harness's
  `storage` option accepts only `{ isolated: true, s3 }` and installs the brokered store.
  Isolated dual replicas also offer `replica.createOrg(owner, plugins)` (an org created through the
  kernel's route with `plugins` switched on) and `replica.callTool(call)` (a tool of an isolated
  plugin called through its isolated lane, as the runtime would).
- 9365e1b: Isolated extensions: a request carries a PostgreSQL lease token only when the revision's
  kernel-derived permission set has tables. Pre-issued tokens have their own cap of 16 per lane,
  and tokens the child asks for keep all 32 of theirs. The child asks for a new token only when
  the lane refused the pre-issued one (`28000`).
- c123294: The isolated extensions' PostgreSQL multiplexer turns Nagle off on its TCP upstream socket. With
  Nagle on, every statement from an isolated extension to a remote PostgreSQL waited for a delayed
  ACK, about 40 ms each.
- 89d6d6c: The execution realm decision and forcing key retirement look up a surface permission by its whole
  key when the key has no `:`, instead of cutting off its last character.
- Updated dependencies [d2cf04a]
- Updated dependencies [33783dc]
  - @capybara-hq/plugin-sdk@0.1.0-rc.136

## 0.1.0-rc.197

### Patch Changes

- 6c07c51: Permission catalog 15 marks `object-store@1` isolatable, so the brokered `object-store-s3` can
  require an SDK that knows the mark. The kernel holds object storage in process until it pins that
  build (#2204): placement, admission and forcing-key retirement still treat `object-store@1` as not
  isolatable, and the review hashes change only with the catalog version.
- a0e8c23: Isolated extension sandboxes: the class CPU limit is now a CFS quota over a 10 ms period
  (`CpuPeriod` / `CpuQuota`) instead of Docker's default 100 ms (`NanoCpus`), with the same CPUs.
  A lane that spends its quota early pauses for at most the rest of 10 ms, not up to 100 ms; on the
  4.3 reference host 4 of 22 warm tail calls ran in a throttled lane (#1519). Lane pressure now
  counts throttled time per elapsed time (sandbox CPU line `capybara-cpu-v2`), which means the same
  at any period: a lane opens another at 2.5% of its time throttled, recalibrated from 5% of 100 ms
  periods, and the isolation-load placement check uses the same limit. The isolation host setup
  probe checks the 10 ms period, also across a systemd daemon-reload; on systemd before 242 (RHEL 8),
  which cannot keep it, it warns and accepts the 100 ms fallback, still checking the quota.
- 1502738: Isolated extensions: the kernel sends an invocation's first PostgreSQL lease token with its request
  frame for a revision that declares tables, saving the child's `db.lease` round trip on a warm call.
  The token keeps the same single use, lifetime and binding to the invocation, its lane, org and grant.
- 3b79465: Breaking: single-login database mode is removed. Every deployment runs split database roles on
  PostgreSQL 16 or newer; `db.mode` and `db.extensionProvisioningUrl` are gone (the config refuses
  them), and so are the conversion from one login to split roles, the `capybara.database_mode`
  marker (dropped by migration 0288) and the `extension.db_login_unavailable` error. There is no
  upgrade path: a database that still runs one login must be reset and reinstalled with split roles
  (docs/deploy/upgrade.md). The testing helpers `testDbModeConfig` / `testDbModeEnv` are renamed
  `testDbRolesConfig` / `testDbRolesEnv`, and `startTestKernel` always prepares split roles (#1519).
- Updated dependencies [6c07c51]
- Updated dependencies [8592e3a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.135

## 0.1.0-rc.196

### Patch Changes

- 65ceead: Attach at most one `error` listener per console output stream in `createLogger`, tracked across
  module reloads on a process-wide WeakMap, so repeated logger creation on a shared stdout socket
  no longer leaks listeners or triggers `MaxListenersExceededWarning` (#2082).

## 0.1.0-rc.195

### Patch Changes

- 2c4773d: Isolated extensions: brokered callback rate control starts only once a 250 ms window dispatched
  at least 16 callbacks, and never sets a lower rate. Before, a short event-loop spike from other
  work with only a few member callbacks running cut the rate to a few per window, so a member's
  sequential callbacks each waited a whole window (222 ms measured with no heavy load, #1519).
- 9ad41eb: Isolation diagnostics: a traced isolated invocation asks its child for the longest event-loop
  stall and the GC pause time while it ran, carried in the existing invoke reply (no extra frame)
  and published on `capybara.isolation.childPause`; the child samples only while traced
  invocations run. The isolation load harness records it per call as `kernelTiming.childPause`
  (#1519).
- e16ca4b: Isolated channel gateways: a `connect` term fenced because its grant could not be confirmed (a
  failed recheck query, a recheck still pending at the settle deadline, an expired or unreadable
  grant epoch) stops serving and reopens after a jittered 0.5–8 s backoff once a fresh admission
  checks PostgreSQL again; a revocation or denial still ends it for good, and five consecutive
  inconclusive fences hand it to the channel supervisor's backoff. Such fences of in-flight calls
  are logged (`isolated extension grant fenced without a revocation`) and counted in
  `capybara.isolation.rejections` (`grant_recheck_failed`, `grant_recheck_deadline`, `grant_epoch_expired`,
  `grant_epoch_unconfirmed`, `grant_gateway_closed`), alerted by `IsolationGrantFences`. An isolated
  model call whose grant could not be confirmed fails as `agent.model_unavailable`, not `model.auth` (#2195).
- dea9060: Isolated channel gateways: a grant fence that is not a revocation and lands while a term reads the
  org admission policy now backs off and reopens the connection like any other such fence, instead
  of ending it as `cancelled` (#2195).
- d3841c7: Isolated model providers: a model listing's time limit (`models.listTimeoutMs`) leaves out the
  lane's cold start, as every other isolated call already does, so the first listing after a lane
  starts no longer fails as `agent.model_unavailable`; counted from the ready lane, a listing keeps
  its configured limit. A refusal by the isolated model provider names its bounded reason in its
  message and in a warning log (#1519).
- e391604: Isolated model listings: on a ready lane, a listing now ends at `models.listTimeoutMs` (it got
  the 5 min transfer limit, since a listing's result travels as a streamed transfer); the lane cold
  start budget covers only the lane start. The listing's limit is a required part of its resolution,
  and a listing without one is refused (#1519).
- 2c4773d: PostgreSQL connection traces: a cancel request is no longer traced as a closed connection, the
  docs list what `closed` covers, and the load harness counts no lease wait for a child that leased
  before connecting (#1519).
- 7bf9e9a: Isolation diagnostics: each child connection's handshake on a lane's PostgreSQL socket (socket
  accepted, startup read, lease token issued, token verified, ReadyForQuery sent) is published on
  `capybara.isolation.pgConnect`, and the isolation load harness splits it per call into startup,
  lease, auth and ready times (#1519).

## 0.1.0-rc.194

### Patch Changes

- 5d5f1bf: Add an internal, test-only host component for isolated loopback port listings. No runtime behavior changes: isolated extensions still cannot use device access.
- ef49498: Isolated extensions: a callback waiting only on its own principal's limits (its read limit or
  borrow bound) no longer pauses other principals' borrowing; only waiters a released callback could
  serve count (#1519).
- 8d9598a: Raise the default `net.maxConnectionsPerOrigin` from 32 to 64: at 32 concurrent provider streams to one origin, a request could wait for a pooled connection while the previous stream released its own.

## 0.1.0-rc.193

### Patch Changes

- b3aecad: Document device access method requirements in a private inventory and validate loopback listings and access errors. Isolated extensions still cannot use device access.
- 5a11b9e: Let device owners enable outside-sandbox commands when reviewing auto mode for a conversation or task. Show when this turns on the device-wide switch and reject changes that would activate another grant.
- b739637: Record one durable decision per proposed local device replacement. Only the original computer
  can commit it, and only by revoking exactly the approved machine; resolve cancels or reads it.
  
  Show the exact reviewed and issued machine IDs during approval, sign-in recovery and sign-out.
- 6c16e0e: Prevent device settings and one-time approvals from activating existing outside-sandbox grants. Require active device consent before granting outside-sandbox access.
- 21bdc1f: Isolated extensions: each principal holds `extensionHost.capacity.callbacksPerPrincipal` brokered
  callback permits (new hot, platform-only field, default 8) per extension and replica at any
  event-loop utilization. A callback within them waits for a full extension instead of being
  refused. Beyond them a principal may borrow as many again, stream reads included (which take no
  permit), while no other principal waits; a released callback goes to the next waiting principal in
  turn. While the replica is saturated, the dominant principal's unary starts are spread evenly over
  each window on virtual time at about its recent rate, and other principals start at once; pacing
  waits are counted as `cap=paced` (#1519).
- e36dce8: Isolated PostgreSQL: a database lease carries the call's kernel-derived principal, and borrows
  waiting for a backend rotate between an org's principals at transaction boundaries, so a member's
  transaction no longer waits behind every queued borrow of a heavy principal (#1519).
- db1ac64: Isolated extensions: stream reads (`net.read`, `storage.read`, `models.read`) of all principals
  hold at most half of an extension's brokered callbacks per replica, and one principal at most half
  of that; a read over either waits (refused as `read_quota` past its wait), and a principal's
  waiting reads never hold up its other callbacks (#1519).
- 9e9acaa: Reduce the per-request cost of pooled extension HTTP egress (`ctx.net.fetch`) without changing its checks: one Response per request, no per-request dispatcher Proxy, wait stats read only when the pool is busy, remembered address checks and fingerprints of the plugin's own credential headers, and one linked signal per request.
  
  Count extension egress bytes for `capybara.extension.net.bytes` in-process and report them when the metric is collected, and add a response's received bytes once its body ends: org usage still counts every chunk as it arrives.
- afb7dcd: Retire public host catalog requests. Remove pending and decided requests of this kind
  while retaining historical audits, approved settings and other requests. Private host
  approvals and Browser port grants remain separate.
  
  Before migration, close the old filing and org decision routes on every replica,
  including direct access. Stop old writers, prevent automatic restart or rollback,
  and confirm all in-flight writes have committed or rolled back. Capture request counts,
  audit and settings for comparison. If the exclusive lock times out after five seconds,
  keep writers stopped, clear contention, confirm the drain and rerun the migrator.
  
  Before reopening on updated replicas only, verify zero retired rows, both validated
  catalog request checks, unchanged surviving requests, audit history and settings.
  Verify the removed POST and stale decisions return 404 and surviving requests still
  appear in the inbox.
- 6ef6ab7: Set public access for devices without an owner at the platform level and let
  organizations restrict it. Show the configured and confirmed networks separately.
  Remove per-device public network editing and administrative project reach and
  outside-sandbox settings. Keep owner consent and Browser port approvals separate.
  
  Use the offline cutover in docs/development.md for migration 0286. The database
  baseline denies public access by default. Verify the new publication and worker
  convergence before reopening traffic. After migration, use only the new code.
- 121a714: Exclude queued fetches cancelled before they start from the extension pool wait histogram.

## 0.1.0-rc.192

### Patch Changes

- 40bff55: Filter pending host service start approvals against the device enrollment and permission
  revision read when listing them, hiding requests that have become stale.
- 8ea3ac6: Release the sandbox lock when the idle sweep fails to count active streams so other workers can use the device again.

## 0.1.0-rc.191

### Patch Changes

- 4765304: Stage cloud cleanup during irreversible organization erasure, track bounded deployment recovery and expose the unconfirmed resource count before deletion. Super admins can inspect time-limited orphan candidates. Isolated cloud providers remain disabled.
- 58bf8f6: Add the one-shot `capybara devices withdraw-dated-directories` command for the
  protocol 10 maintenance window. Follow the device cutover runbook. Drain protocol 9
  work and host services, isolate all writers and producers, then require a signed
  inventory and exclusive deployment reservation. Keep traffic closed until independent
  checks confirm zero outstanding decisions in every organization.
- 200909c: Require the official API image's native `CAPYBARA_ROLES=api` for the one-shot
  directory cutover. Verify the pin release digest independently and replace the
  default `start` command with `devices withdraw-dated-directories`.
- b5f3600: Include the live device display name in private-host network approval views and show it on private-host approval cards instead of the raw device UUID (falling back to a localized generic device label when unavailable).
- 6cadd65: Recheck a required object store's grant when a sibling publishes during startup validation. A second epoch change or a revoked grant still blocks startup.

## 0.1.0-rc.190

### Patch Changes

- 9e00611: Recover verified device command stops independently of provider availability in the isolated
  device test harness. Production provider admission remains unchanged.
- d3d81ca: Add migration 0282 for durable cloud device cleanup obligations and retained credential versions. Expire unresolved orphan candidates 30 days after abandonment. Cloud creation and recovery remain disabled.
- cc1e8a6: Keep owner device grants and conversation directories active until withdrawn. Require device protocol 10 and drain outstanding stops before new dispatch. Drain timed grants before upgrading the kernel.
  
  **Do not deploy these images.** They still pin the protocol 9 provider `device-local` 0.1.0-rc.31. This release carries the protocol 10 SDK. Deploy only the following release that pins the matching protocol 10 providers.
- c219937: Bind isolated device fixture callbacks to one authenticated invocation and keep environment credentials and secure stdin on the host.
- 37bf94e: Bound isolated device transfers with single-use byte credits and release pending buffers when an invocation ends.
- 566ccc2: Add internal Docker request builders and scoped stop verification for isolated device providers. Keep provider activation disabled.
- 5728ea9: Prepare device grant and directory storage for future untimed decisions. Existing writers still require an expiration.
- 8f0a19b: Bind isolated E2B requests and stop verification to the original host allocation and authenticated route. Production dispatch remains disabled.
- 280b42c: Constrain isolated device-local requests and callbacks to the authenticated gateway connection. Verify stop receipts against the original enrollment and target before returning evidence.
- 83f61b7: Add reviewed mode tiers and native mappings for Claude, Codex, Antigravity, Copilot, Qwen and Kimi. Local agent admissions now require a mode digest. Upgrade the kernel, device and local-agents daemon together.
- 01dba97: Save device access and conversation permissions together when the owner confirms automatic mode. Reject stale decisions and show pending stops after access is withdrawn.
- 0626fa2: Refuse admission for an extension and organization with a malformed stored capacity override. Log and count invalid reads and allow a super admin to repair the row with a complete dedicated override.
  
  Isolated calls now receive a retryable overload if the organization capacity lookup fails or takes 200 ms. The read failure counter uses only plugin and reason labels.
- 3b1ae83: Withdraw device grants and directories when their target or policy changes. Block provider re-enablement until each organization finishes cleanup.
  
  Migration 0281 records each withdrawal generation and its progress so another worker can resume an interrupted page.
- Updated dependencies [a4d08b9]
- Updated dependencies [83f61b7]
  - @capybara-hq/plugin-sdk@0.1.0-rc.134

## 0.1.0-rc.189

### Patch Changes

- 49a5d8b: Skip validation of absent extension capacity overrides while continuing to read deployment and organization limits together on every lookup.
- 08e5ba0: Keep private Browser navigation available after an upgrade when every grant back to the original review still permits the sandboxed Browser service.
- d835d54: Expose isolated callback refusals by bounded method and source, lane initialization time, and admission policy wait to diagnostic subscribers. Keep callback limits and RPC errors unchanged.
- 32ec286: Reserve capacity for isolated device cancellation and stop requests when ordinary calls fill a lane. Limit foreground commands per account across organization groups and overlapping extension revisions.
- e175835: Add internal identity checks for isolated device calls and stop recovery. Reject stale allocations, mismatched engine inspections and replacement enrollments.
- 022bf8c: Add org-scoped storage for device allocation identities and stop evidence. Terminal erasure can discard the evidence without recording a verified stop.
- d0c30ab: Validate isolated device provider calls and outcomes against the registered methods and broker evidence. Keep host diagnostics private and validate command merge errors in both foreground and background results.
- 6beaba0: Record the original stop time for enrolled command and tree bindings. Keep retries on that clock and record verified stop receipts with their source transaction.

## 0.1.0-rc.188

### Patch Changes

- a067169: Fix an internal error when an owner denies or approves a command that also asks to enable
  outside-sandbox access. Denying the command leaves the device setting unchanged.
- 77bf303: Count extension HTTP response bodies once at their compressed wire size across isolated and in-process execution. Count in-process uploads by bytes sent, including streamed bodies.
- ef48bab: Reduce isolated extension startup work by keeping database services and host identity verification out of the worker's static imports.
- 7ea435a: Return the current local agent mode and explain device protocol mismatches during sign-in.
- 4bd48ab: Schedule isolated model calls by the account behind the run, including when member run limits are disabled. Keep accountless calls on the bounded service queue and preserve organization limits.
- 94e9184: Apply a device owner's remembered private destinations to new Browser conversations while keeping each login isolated. One-time approvals remain scoped to their original run.
- Updated dependencies [a4c1871]
  - @capybara-hq/plugin-sdk@0.1.0-rc.133

## 0.1.0-rc.187

### Patch Changes

- 050d857: Expose the public Telegram bot ID on brokered channel calls so plugins can keep existing conversation and button storage keys without receiving the bot token.
- f64d1e6: Count the HTTP request and response bytes the host transfers for isolated channels against the calling organization and plugin, including file uploads. Exclude the transformed RPC copy from network usage.
- e638423: Keep isolated extensions running when a Blob or multipart upload exceeds the request limit. Other calls on the same lane can finish normally.
- 94c930b: Preserve multipart fields and file metadata on outbound requests and meter encoded multipart bytes for in-process extensions.
- f463c94: Recheck the first private storage probe's grant when another replica publishes during startup, so a valid required store can start without retrying the backend request.
- Updated dependencies [050d857]
  - @capybara-hq/plugin-sdk@0.1.0-rc.132

## 0.1.0-rc.186

### Patch Changes

- 86cebe4: Bind Slack inbound command echoes and direct message checks to a verified command. The host derives the target and message and consumes the command reference once.
- 4279a90: Distinguish approval, input and general web links from account linking on channel cards.
- 0a83c2f: Pin a trusted source fixture and its exact sensitive permissions in a disposable test kernel or dual replica harness.
- d74e704: Allow test kernels and dual replicas to pin a source channel fixture to its local fake service.
- b001599: Bind isolated model gateway requests to the approved platform origin, base path and individual endpoint name. Changing the prefix or selecting another named endpoint requires separate consent. Organization copies and overrides cannot use the platform route. Model provider isolation remains gated.
- Updated dependencies [4279a90]
  - @capybara-hq/plugin-sdk@0.1.0-rc.131

## 0.1.0-rc.185

### Minor Changes

- eb508bb: Remove device signing helpers, permission templates and test authenticators. Host operations use kernel admissions and local machine consent. Remove signingTexts from extension manifests before upgrading.

### Patch Changes

- eb508bb: Report a confirmed background command timeout with `timedOut: true` on an exited status
  with a null exit code. The kernel records `timed_out` with task code 124. A command that
  exits with 124 on its own still counts as a failure.
- eb508bb: Show incompatible bootstrap plugins in the super admin inventory and explain why affected
  devices are unavailable on the device list and detail pages.
- eb508bb: Revoke local port grants and refresh Browser access when the owner withdraws permission to run outside the sandbox or lowers the machine limit. Turning access back on requires a fresh port grant.
- eb508bb: Record device commands before dispatch and recover their results by tag. Keep cancellations
  owed until the original device confirms an exact stop. Preserve outstanding work across the
  upgrade and never replay commands or file writes with an uncertain outcome.
- eb508bb: Require a signed-in device owner to confirm project paths, approve device access and retire uncertain work from older enrollments. Bind decisions to current device and task revisions and queue machine ceiling reductions durably.
- eb508bb: Keep outstanding tree and host service stops pending if device enrollment changes before the reply arrives.
- fe9b436: Centralize private endpoint consent, configuration masking and request validation for the Telegram channel's host-bound Bot API calls.
- c347cc0: Show public platform defaults in isolated local model catalogs without revealing org-overridable credential presence. Allow isolated org model calls to inherit a public endpoint and its matching overridable credential from the same confirmed platform configuration. Inherited calls cannot use private network exemptions.
- eb508bb: Limit private Browser traffic on owner devices to individually approved destinations in
  the requesting conversation. Renew the reviewed service's network lease and persist
  revocations for delivery across worker restarts.
- a2371af: Isolated deployments now validate numeric exclusive minima, two reviewed identifier patterns
  and whole-field secret string maps. **OpenAI-compatible endpoint names longer than 4096
  characters fail deployment validation in isolation.** Shorten any longer names and update
  their matching key entries before switching to isolation. Tool inputs and connector endpoint
  schemas keep their existing rules.
- eb508bb: Report truncated background output when the device retained only part of the command output,
  even if the entire retained portion fits in the HTTP response.
- eb508bb: Require an authenticated session for human tool approvals, external request answers and local agent mode changes. A channel account binding alone cannot approve a request.
- eb508bb: Require protocol 9 machines to settle outstanding work before reconnecting. Fence device
  requests and streams to the expected connection and bound deadline delivery with a socket ping.
- 6b63091: Bind the Telegram channel's self-hosted Bot API to the platform-configured private endpoint and require separate super-admin consent for its exact origin. Warn when HTTP carries the bot token in clear text.
- 6b63091: Allow one bodyless Telegram getMe request after the host authenticates a webhook, so a cold bot identity cache can be populated without exposing the bot token.
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
  - @capybara-hq/plugin-sdk@0.1.0-rc.130

## 0.1.0-rc.184

### Minor Changes

- a1622e5: Raise the default serving extension HTTP connection limit per origin from 8 to 32 within each
  organization partition. Configure it with `net.maxConnectionsPerOrigin` and observe queueing
  with the `capybara.extension.net.pool_wait_seconds` histogram.

### Patch Changes

- 1b41bde: Require an interactive session for HTTP actions reserved for people, including approvals and ownership transfers.

## 0.1.0-rc.183

### Patch Changes

- a2c8c04: Bind isolated network upgrades and their bidirectional streams to the active invocation.
  Add brokered channel registration, authenticated webhook projection, leased gateway callbacks,
  file transfer and login tenant verification to the isolated extension host. Show the reviewed
  Slack socket destination and heartbeat policy in permission reviews.
- 8a05a07: Prepare scoped model credential placement and bounded request uploads for isolated providers.
  Model provider placement remains unchanged.
- a2c8c04: Require separate super admin consent for organization calls that use platform credentials. Enforce field ownership and exact destinations at isolated admission and in the credential broker.
- 5faede8: Share deployment field ownership checks between manifest readers, config validation and the kernel.
  Existing unmarked placements remain readable. Isolated organization calls using platform-only
  credentials require an explicit platformCredential declaration with a fixed method and exact path.
- 9a844e4: Start isolated extension lanes with their guard-selected memory and CPU limits, including stream lanes and custom profiles. Upgrade the Engine guard and sandbox image together.
- fbed984: Keep an isolated object store available when a successful grant recheck spans publication of the same generation during reload. A denial or a stale grant epoch still fences the lane.
- Updated dependencies [5faede8]
  - @capybara-hq/plugin-sdk@0.1.0-rc.129

## 0.1.0-rc.182

### Minor Changes

- 87860ee: Super admins can read one organization's recorded extension workload in 24-hour UTC
  windows. The Platform operation limits reads to the conversation's organization.

### Patch Changes

- ccd35e9: Place agent rows in the global lock order (after the permission authority locks, before the tree root): an org agent dispatch now locks both agent rows `FOR SHARE` in its transaction's ordered prelude instead of after the parent conversation and run rows.
- 59b9303: Bind browser live viewing to the session that opened the embedded panel. Require its proof when opening a stream and close the viewer when the session ends.
- 05db08b: Declare scoped channel credentials, package channel connection schemas and review the
  Lark sign-in application's tenant lookup separately. These contracts reserve request
  budgets and review keys. Channels still require server full access. Isolated Lark
  sign-in stays unavailable until the host can perform both reviewed exchanges.
- 0addf6a: Limit device connection attempts and machine reports across replicas. Bound queued host service events and daily external conversation events.
  
  Expose external_event_limit when a conversation pauses mirroring until the next UTC day.
- 3fd8a21: Require interactive approval for automation tool grants and offer acceptance. Personal tokens can only narrow acceptance rules and connector tool policies.
- 60a93c7: Require interactive sessions for tool approval decisions. Send web review links for pending approvals and keep ordinary questions answerable inline.
- 1df62f8: Await canonical object URIs and define the brokered object store contract for deployment-scoped storage.
- a8addf0: Allow owners and org admins to sign out a specific machine. Revoke machine credentials on password changes, account disablement and global sign-out. Restrict code denial to the initiating reviewer.
- 1aec90c: Restrict device access through plugin UI actions and queries to interactive sessions. Require a session for personal inbox actions.
- 16ed45b: Fix the extension runtime image build: the viewer caller slot is typed with an optional value.
- Updated dependencies [05db08b]
- Updated dependencies [0addf6a]
- Updated dependencies [1df62f8]
  - @capybara-hq/plugin-sdk@0.1.0-rc.128

## 0.1.0-rc.181

### Minor Changes

- 4fc39b0: Await `ctx.conversations.streamExternalText` to observe publication or rejection.
  Drafts are disposable. Keep appending the final message through `appendExternal`.
- 4fc39b0: Exercise the isolated `conversation-target@1` adapter with the test-only
  `conversationTargetFixture` admission. Production catalog placement is unchanged.

### Patch Changes

- cb8b5e5: Remove superseded plugin updates from pending permission reviews, preserve newer updates and distinct Git builds, and keep temporarily unreadable packages visible for retry.
- b823a45: Declare reviewed credentials for model discovery, chat, embedding and image generation.
  Model call options carry cancellation for discovery and credential presence for isolated
  calls. The kernel reserves request budgets for these operations. Model providers still
  require server full access until the isolation rollout reaches this point.
- 811bc4b: Start owner-device conversations in Request approval and show when a grant has ended. Show device names with IDs, compact empty permission lists, and localize login guidance and runtime cache cleanup messages.
- 34f0baa: Refresh the grant epoch after recording replica status so a joining replica can prewarm isolated policy hooks before serving requests.
- Updated dependencies [4fc39b0]
- Updated dependencies [b823a45]
  - @capybara-hq/plugin-sdk@0.1.0-rc.127

## 0.1.0-rc.180

### Patch Changes

- d2a6591: Allow UI actions to return `tone: "error"` for refusal toasts in schema views and client components. Toasts without a tone still indicate success.
- 2b60f29: Keep updates that require full access pending until reviewed. Reject grants missing required execution realms and add the read-only `capybara extensions check-realms` upgrade check.
- 0e59b4b: Include private hosts covered by a live Full access delegation from the first command of each interactive run.
  Only acknowledge deferred approvals after their dedicated delivery succeeds.
- 0f6c947: Keep a refused remembered private host out of a command's grants while checking its other approvals.
  If the sandbox blocks the remembered host, show the replacement on the pending card and renew its proof on approval.
- 3208c4b: Queue a stop and refuse new host service starts when the plugin revision loses full access on the device or server.
  For revision-backed conversation targets, require a confirmed permission lease before appending events, changing state or streaming partial text.
- Updated dependencies [d2a6591]
- Updated dependencies [0e59b4b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.126

## 0.1.0-rc.179

### Minor Changes

- 5a9b479: Await dial-in close notifications after releasing the connection lease. Providers must return
  a promise from onClose. Tool handlers must await requestSiteAccess before returning or throwing
  so the kernel can record the report on the live call.

### Patch Changes

- 649b4e4: Read the grant epoch after an isolated upgrade is approved and record the reason when an upgrade stops.
- f055af7: Explain which replicas block an isolated plugin upgrade and report missing capacity when the serving and replacement lanes cannot fit together. The previous version stays installed.
- 03c2968: Check the current organization configuration revision before using cached credentials and read capacity limits directly from PostgreSQL. A lost cache invalidation no longer keeps withdrawn settings in use for new lookups.
- 814dbb0: Pace isolated policy requests released together during plugin upgrades to avoid preflight overload.
- a177838: Warm enabled isolated extension upgrades on participating replicas before publishing the new install. Keep the previous version active if preparation fails or review is still pending. The maximum revision drain is 600 seconds.
- Updated dependencies [5a9b479]
  - @capybara-hq/plugin-sdk@0.1.0-rc.125

## 0.1.0-rc.178

### Patch Changes

- 0f358b8: Avoid reporting a missing extension handoff table and scheduling a redundant login repair when another worker finishes registering the table during a relay scan.

## 0.1.0-rc.177

### Minor Changes

- a511bb4: Add device signing key enrollment, verified human approvals, remote machine consent, and ordered delivery of signed operations.
- a511bb4: Signed statements are bound to the machine's enrollment, exactly.
  
  - `SignedStatement.keysEpoch` (required): the machine's keys epoch (`DeviceKeysRevision.epoch`)
    the statement is for; `verifySignedApproval` takes the current `keysEpoch` and refuses another
    one as `revoked`. The enrollment time no longer carries a clock-skew margin, so a person can sign
    right after a `login` or `keys add`.
  - A revocation of a subject or key still refuses what was issued up to `CLOCK_SKEW_MS` after it.
  - `SignedAdmissionReason` gains `full` (`SIGNED_ADMISSION_REASONS`): the machine remembers as many
    signed approvals as it can.
  - Kernel: `SigningRequests.create` fills in the machine's mirrored keys epoch, and verification
    binds it.
- a511bb4: Require scoped, signed delegations for automatic approvals on owner devices. Owners can list and revoke delegations. Automations can use signed private hosts in either approval mode. Uncovered private hosts follow the task’s fail or wait setting. Switching back to Request approval revokes the conversation delegation. Automations still review sensitive commands separately.
- a511bb4: Ask owners to sign host service starts, calls and delegations with reviewed extension text. Activate tool delegations on approval and expose only the requesting service’s scope. Pass signed mode and answer choices to conversation targets.
- a511bb4: Require signatures for owner-device sandbox widening and add the provider option for passing a signed host-start approval. Retry project signing requests after re-enrollment and revoke every recorded signature when the last project alias is removed. Host-start enforcement follows in Tasks 8b and 9.

### Patch Changes

- 09c333e: Keep isolated lanes dedicated to one organization in both auto and dedicated mode. Reject pooled capacity overrides and preserve independent limits when reading an unsupported stored mode.
- a511bb4: Host service starts bind their arguments, and service verifications have a rate refusal.
  
  - `hostServiceArgsDigest` and `hostServiceStartSubject`: a `host-service` statement's subject is
    the digest of the start's files and arguments. A `MachineConsentSubject` for a service (alone or
    with the host-services switch) carries `argsDigest`.
  - `ServiceVerifyRefusal`: a service verification may be refused `rate_limited`; the
    `SignedAdmissionReason` `rate_limited` reports it.
  - Kernel: the machine consent offered for a refused host start binds the start's arguments, and a
    retry checks them.
- e38bcbd: Catalog 14 lets isolated revisions register policy hooks and tightens in-process checks too.
  In both modes only a successful `undefined` return allows the action. Return exactly
  `{ deny: string }` to deny with a reason. Verdicts must fit in 16 KiB. Missing, malformed, late or
  revoked decisions deny the action. Existing policy-only server grants move to isolation
  without another approval. The kernel retires those forcing reasons after all live replicas
  upgrade and preserves unrelated server permissions.
- 6f8fdf9: Warm isolated demand and policy groups before serving. Report degraded warm-up, release idle
  policy lanes and drain dispatched calls and streams on generation replacement and shutdown.
- 7807582: Add opt-in, credit-limited event streams to isolated RPC. Model provider registration remains unchanged.
- a511bb4: Verify deferred delegations and host approvals on delivery, preserving the passkey counter at verification without spending a call. Bundle pending verifications with direct operations so newer signatures cannot overtake them. Review subagent delegations against the root conversation and keep signed project prompts complete after reload.
- a511bb4: Add storage for signing keys, device delegations, and ordered signed operations, with tenant isolation and erasure coverage.
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [e38bcbd]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
  - @capybara-hq/plugin-sdk@0.1.0-rc.124

## 0.1.0-rc.176

### Minor Changes

- 471b38b: Review and revoke named device Engine grants independently in permission catalog 13.
  Review hashes change even for existing manifests. Regenerate pending reviews after the
  rollout. Device Engine transport remains disabled pending backend identity verification.
  Do not migrate providers or remove their existing egress permissions.

### Patch Changes

- dd54dad: Permission catalog 12 admits connector@1, web-fetch@1, declared HTTP routes and UI embeds
  to isolation. Other server full-access reasons still apply. Pause approvals of affected
  revisions while replicas run different catalogs. After all replicas upgrade, the kernel
  retires obsolete server full-access reasons. Rolling back may require a new review.
  
  Before upgrading the kernel, upgrade and review any independently managed Jina installation
  at 0.1.0-rc.16 or earlier, including extra pins, to 0.1.0-rc.17 or later. Without its reader
  credential placement, isolated web fetch fails with an authentication error. The shipped
  bootstrap already pins rc.17.
- 81c3457: Undeclared `ctx.kv`, `ctx.lock`, `ctx.bus` and `ctx.queue` are proven refused on both tiers (#1519).
  Each is refused with `ExtensionPermissionError` and audited. Regression tests use the new
  `isolation-undeclared` fixture, in process and isolated. The docs no longer say that these
  capabilities are granted automatically.
  
  An isolated extension's own `log.*` lines and the kernel's handler-failure warns now have separate
  per-org log windows, so an extension that floods its own log cannot suppress the warns. A refused
  callback list logs only the schema keys and indexes of its path: a key the child chose is written
  as `<key>`.
- 48ccbbc: Suppress unfiltered Engine metadata on non-200 responses from the isolation guard's info endpoint.
- 7387b83: Isolated extensions can call `ctx.bus.subscribe` inside a call (#1519 P3.2), so an SSE route that
  subscribes per request (example-board's `GET /ui/events`) works on the isolated tier instead of
  answering 500.
  
  - A subscription made inside a call belongs to that call: its events reach only the child and the
    call that hold the stream, and it ends with its unsubscribe, the call (the client went away, the
    request aborted or settled) or the lane (crash, drain, recycle, revocation or disable). Publishes
    still cross replicas through the kernel bus. Topics and the `permissions.bus` gate are those of
    setup subscriptions.
  - An isolated stream route whose client goes away while the stream waits for its next chunk now
    ends at once (its body is cancelled); before, the invocation outlived the kernel's cancel grace
    and the kernel ended the whole lane, failing the lane's other calls.
  - A call holds at most 32 such subscriptions (`ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL`) and a
    lane 256 (`ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE`); past either the subscribe throws an error
    naming the limit and what to do.
  - When an isolated call fails in the extension's own code, the kernel's warn log
    `Isolated RPC handler failed` now carries the child's error message (`childMessage`: first line,
    control characters removed, at most 300 characters), redacted and rate-limited as the
    extension's own log lines are (the call's secrets, the org's log window). It never reaches the
    caller, an event or an audit record; an identity source's refusals are never logged.
  - `@capybara-hq/testing`: the `isolation-http` fixture has member routes `GET /bus/events` (an SSE
    stream of topic `board`), `POST /bus/publish` and `GET /bus/many`.
- Updated dependencies [dd54dad]
- Updated dependencies [471b38b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.123

## 0.1.0-rc.175

### Patch Changes

- f14e5d4: Concurrent host-service starts for the same files and entry share the on-machine consent
  question. A request whose deadline elapses while the question is open reports `pending`.
  The kernel explains the Not now cooldown and logs start refusals with the service key, reason,
  and any queued prompt ID.
- Updated dependencies [f14e5d4]
  - @capybara-hq/plugin-sdk@0.1.0-rc.122

## 0.1.0-rc.174

### Minor Changes

- 3159e9a: Isolated providers no longer receive secret config values (plan task 3.3a, prerequisites (a)–(c)).
  
  - **Breaking for isolated extensions:** every config version and projection an isolated child
    receives has its secret fields removed. An isolated tool can no longer read a secret from its
    config; it needs a credential placement (`permissions.credentialPlacements` with
    `ctx.secrets.configReference`). No official isolated plugin reads one.
  - A revision whose secret deployment field no reviewed broker names (a credential placement, a
    push delivery endpoint or an identity policy) no longer runs isolated: the execution decision
    forces server full access with the new kernel key `execution.config.secret-unbrokered:<field>`
    (only when nothing else forces it, so revisions already in full access keep their review), and
    the isolated admission refuses it.
    - Third-party or private isolated plugins with a secret field no broker names now need a review
      for server full access after the upgrade (until now their children received the secret).
    - The key can also surface later: when another forcing reason of a revision is retired (for
      example a point becoming isolatable), an unbrokered secret then forces full access by itself,
      and the revision waits for a review instead of running isolated.
    - A deployment field marked secret in only one of the manifest and its compiled config schema
      is refused isolation with the field named (the kernel acts on the schema's marks, the review
      on the manifest's); `capybara-plugin check` reports it as `perm-secret-mark`.
  - SDK: credential placements accept the operation `web-fetch.fetch` (`CREDENTIAL_OPERATIONS`,
    `CredentialOperationName`); `WebFetchProvider.fetch` and `configured` take an optional
    `credentialPresent`, as `WebSearchProvider` does; a catalog row for the new kernel key.
  - Kernel: an isolated `web-fetch.fetch` gets the org's public config and `credentialPresent` in its
    request, like `web-search.search`; its key reaches a request only through its placement.
  - A config reference is still claimed within 30 s of issue, once; the credentialed request then
    runs for its operation's budget (30 s for directory and search, 600 s for web fetch), never past
    the invocation's deadline.
  - `@capybara-hq/testing`: the `isolation-web-fetch` fixture has an optional secret `apiKey`, placed
    through a `web-fetch.fetch` placement, one reference per request.

### Patch Changes

- 3593035: An isolated extension's request that `ctx.net` refuses (a private address, plain http, a redirect
  on a credentialed request) now reaches the extension as a refusal (`refused`), not as a kernel
  failure (`failed`). An isolated web fetch then fails as `unavailable`, a connector call keeps its
  actionable error naming the refused host, a tool sees the refusal; the kernel logs the reason
  with closed fields (plugin, org, host, code) as before. Any other error of the request is still a
  failure.
- Updated dependencies [3159e9a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.121

## 0.1.0-rc.173

### Patch Changes

- 64f37f9: An eval case stopped by shutdown no longer leaves an unhandled `WaitingError` rejection: the worker awaits the requeue inside its `try`, instead of returning the promise while its `finally` releases the org quota slot.
- 7ae3a75: An isolated extension's `ctx.queue.add` on its own queue needs only `permissions.queue`, as in
  process: the broker owes it through the outbox without requiring `permissions.outbox`. A staged
  effect on the isolated tier (`ctx.outbox.add`, `ctx.triggers.emit` or `ctx.inbox.post` with `tx`)
  now passes the checks of its direct form, declaration and grant, so a revoked trigger type or inbox
  refuses it at once.
- 31cfd9f: An extension effect staged in a transaction (`ctx.outbox.add`, `ctx.triggers.emit` or
  `ctx.inbox.post` with `tx`, in process or through the isolated broker) is checked again against
  the grant of the revision serving the extension when the kernel applies it after the commit
  (revocation takes effect within the 5 s grant epoch plus milliseconds). A key the super admin
  revoked between staging and the commit cancels the effect (`permission_revoked`, recorded, never
  retried; a retried handoff of a cancelled effect is never applied). A grant that cannot be
  confirmed keeps the effect owed without spending its attempts, retried every 30 s and parked 24 h
  after staging; the new `capybara.extension.effects.parked` counter reports parked effects by
  `reason` (`exhausted`, `invalid`, `grant_unconfirmed`).
- 2684d70: An agent's `connectors.preview` (the Platform tool) follows the agent's effective WebFetch policy:
  when the org or the agent itself (`disabledTools`, `toolPolicies`) turns WebFetch off or has it
  ask, the preview is refused with `connector.preview_web_fetch_off` before the connector sends
  anything; a person's preview on the web is unchanged. `ctx.net` drops a plugin's `Forwarded` and
  `X-Forwarded-*` headers on fetches, WebSocket and upgrade handshakes without a credential (fetches
  from isolated children too); the credentialed paths keep refusing them.

## 0.1.0-rc.172

### Minor Changes

- a03d862: Isolated extensions with database access can run on managed PostgreSQL (RDS, Cloud SQL) without a
  Unix socket: `extensionHost.isolation.postgresSocket` is optional, and without it the kernel's
  PostgreSQL multiplexer connects over TCP to the host and port of `db.url` with TLS and full
  verification (`sslmode=verify-full`, `sslrootcert`). Any other `sslmode` or an unreadable
  `sslrootcert` refuses isolated starts with an actionable error; plain TCP is only for a loopback
  host under `net.allowInsecureLoopback`. Cancel requests go over TLS too, with 3 s to be confirmed
  over TCP; a backend destroyed for an unconfirmed cancel counts in
  `capybara.isolation.pg_cancel_unconfirmed`. A certificate that fails verification after
  `sslrootcert` changed re-reads the file once and retries once (a CA rotation). `startTestPostgres` and
  `startPostgresContainer` take a `tls` option (`ssl=on` with a test certificate).

### Patch Changes

- 28c1564: A rolling upgrade that moves a bootstrap pin no longer unloads the plugin. A kernel now trusts a bootstrap install on its own pin or on a pin of the deployment's latest completed bootstrap run (checked against that pin's integrity), so replicas of the old and the new kernel both serve it on either pin; an earlier pin is not trusted. A bootstrap install on any other version is reported pending (`bootstrap_pin_moved`, shown on the platform plugin page with the CLI and web steps to the pin) instead of failed (`import_failed`). A run of `capybara bootstrap --manifest <path>` makes that manifest's pins trusted until the next run: run only a released manifest.
  
  The bootstrap step no longer moves an enabled install to a pinned revision that has no grant while the serving one has one: the install keeps serving, the pinned package is stored for the review, and the run is not recorded done. A start retries it after applying a matching `bootstrap.approvedReviews` preseed (or `autoApprove` outside production); `capybara bootstrap` exits 1 and says to approve the batch first.
  
  `@capybara-hq/testing`: `createDualReplicaHarness` takes `fixtureTrust: false` (the replicas run the kernel's own trust admission), and `startExtraReplica(roles, { bootstrap | bootstrapManifest })` starts a replica with another bootstrap manifest.
- 066eac3: Isolated connector egress is destination-bound (#1519). A connector session's calls (and an
  `inspect`) may reach the exact origins of the endpoint's URL fields, the credential-origin fields
  and the other `format: "uri"` fields, computed by the kernel from the endpoint it opened the
  session with. Before, connector-mcp and connector-openapi declare no network host, so every request
  of an isolated connector session was refused, silently. Every other destination stays refused: the
  broker now logs one warning per invocation (plugin, org and host only), and the call fails with an
  actionable ToolError naming the host and the endpoint field to set (an OpenAPI call to a document's
  `servers` asks to set `baseUrl`). `ctx.net`'s rules are unchanged: a private or metadata address in
  an endpoint is still refused, now reported with `ctx.net`'s reason.
  
  - `@capybara-hq/plugin-sdk`: `connectorEndpointOrigins(schema, endpoint)`, the origins of every URL
    field of a connector endpoint.
  - `@capybara-hq/testing`: the `fake-connector` fixture's `fake_fetch` tool sends one GET to any URL.
  
  Because the endpoint now decides where a connector sends requests, writing one widens the org's
  egress and is a person's (AGENTS.md "Platform tool"): an API token or the Platform tool can no
  longer create a custom connector (403 `connector.destination_widening_not_allowed`; the
  `connectors.create` operation is gone, `connectors.preview` hands the person the install wizard
  prefilled) or move a connector's endpoint, or a template connector's, to another destination
  (headers still change). The connector form, the endpoint card and the plugin review note that a URL
  field lets the connector send requests to that address. The warning's host keeps only the
  registrable domain and one subdomain label. A `format: "uri"` field inside a union branch no longer
  counts as a destination.
- 3d1b1d5: An isolated connector's credential origins are found through the kernel's wrappers of the provided
  connector (the provides gate and the in-flight tracker), so a connection with credentials no longer
  fails with "declares no endpoint field that may receive them". Schema marks are read through the
  schema instance: `connectorEndpointJsonSchema` and `configJsonSchema` keep `credentialOrigin`, `hot`,
  `ui` and `description`, and the kernel's config fields keep `secret`, when the schema comes from
  another zod instance than the one converting it.
- 23e24e9: The isolation test seam's `embedsFixture` (P3.2, prerequisite of 3.3a): a test kernel admits UI
  embeds (`ui` entries of kind `embed`, `ui.embed:*` keys) beside an isolated server, so plugins with
  embeds get isolated evidence before embeds are marked isolatable. Embed routes still need
  `httpRoutesFixture`; the kernel resolves the embed ticket before a route reaches the child.
  Production admission is unchanged: `ui.embed` stays server-only.
  
  - `@capybara-hq/testing`: `startIsolatedTestKernel({ admission: { <plugin>: { embedsFixture: true,
    httpRoutesFixture: true } } })`, and the `isolation-embed` fixture.
- Updated dependencies [066eac3]
- Updated dependencies [3d1b1d5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.120

## 0.1.0-rc.171

### Patch Changes

- 7aee28a: Tell the model what a background command's merge kept (device model #1556).
  
  - SDK: an exited background status (`SandboxExecutionStatus`) and an already-exited stop (`SandboxStopResult`) and a `stopped` one (a killed command's writes are merged too) may carry the merge report an exec result carries (`ExecWriteMerge`: `dropped` / `droppedCount` / `conflicts` / `conflictCount` / `mergeError`). The device protocol's `backgroundStatus` and `backgroundStop` answers accept these fields and validate them as the exec result does, now through the exported `parseExecWriteMerge` (bad paths dropped, counts kept, `mergeError` clipped to `EXEC_MERGE_ERROR_MAX`, counts clipped to `EXEC_MERGE_COUNT_MAX`). Same protocol major (7); a relay must parse with this SDK version or newer, since older parsers refuse the new fields.
  - Device: a background command's status and its already-exited or stopped stop report its overlay merge (Linux: protected paths not kept, paths not merged, a failed merge) instead of keeping it only on the machine.
  - Kernel: the merge report is logged with the task's finish (`background_task_finished.merge`); the completion notice ends with the same notes a `Bash` result ends with, and `TaskOutput` and `TaskStop` show them for an ended task (under a "recorded when the task finished" line when the notice carries them). Merge notes, for `Bash` too, quote each path and the merge error as a JSON string, and a rest over 100000 reads "more than 100000". Rendered from the log: no `DriftReason`.
- bdaeae9: Isolated codec result sinks share one 256 MiB budget per replica (core#1862 review L1). Past it,
  `codec.write` answers `overloaded` (logged once per sink with the plugin and org) and an isolated
  web fetch fails as `unavailable`, so concurrent fetches, or a provider filling every sink on
  purpose, cannot hold more memory than the budget.
- 6c3761d: Jobs handed back to their queue at once now go straight to waiting, where any replica takes them: a `usage.report` delivery, an eval case or a channel delivery stopped by shutdown, and a run that is interrupted or stopped by shutdown. They used to move to the delayed set due "now", which runs only after a worker promotes it: with the other replica busy, a job could wait about a minute. Requeues with a real delay (lock busy, quota full, plugin pending) are unchanged.
- Updated dependencies [7aee28a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.119

## 0.1.0-rc.170

### Minor Changes

- fff72ad: Connector credentials become one-use kernel references: connector code never holds a token or key.
  
  - SDK: `ConnectorOpenArgs.auth()` returns a `ConnectorCredential` (`{ secretRef? }`) to pass to `ctx.net.fetch(url, init, { orgId, secretRef })`; `AuthInjection` is gone from the SDK. `onToolsChanged` returns a promise. `credentialOrigin()` marks the endpoint fields whose origin may receive credentials; `connectorEndpointJsonSchema`, `credentialOrigins` and `credentialOriginFields` read the mark.
  - Kernel: every connector session's `auth()` (tool calls, tool listings and drift checks, prompts and resources) issues references bound to the connector's plugin, the org, the operation and the exact origins of the marked endpoint fields, claimable once until the operation's deadline (at most 60 s). `ctx.net` claims them for in-process connectors and the isolated broker for isolated ones: an org is required, the origin must match exactly, the plugin's own authorization, cookie and forwarding headers are refused, https is required unless the org allows the http origin (or loopback under `net.allowInsecureLoopback`, in process), redirects are refused and a reflected credential is removed from the response. A connection with credentials whose endpoint sets no credential origin gets an error naming the field to set. The reflected-credential filter of credentialed responses now holds back only a tail that may start a credential, so a streamed response (server-sent events awaiting an answer) is no longer stalled.
  - Kernel: an adapter runs `connector@1` on the isolated tier (not yet marked isolatable; tests admit it through the isolation test seam's `connectorFixture`): a session is pinned to the lane that opened it by a session lease (one slot until the operation's deadline, at most 60 s; revocation, lane death and retirement fail it `closed` at once), each call is its own invocation, the child keeps sessions under 32-byte handles bound to its lane and org, the session's callbacks (`auth`, `onUnauthorized`, `onElicit`, `onToolsChanged`) are kernel-issued IDs usable only within a live call of their session, lists are paged per handle under catalog caps, and large results are read in chunks.
  - Testing: `fake-connector` and `fake-openapi` pass the reference and mark `url` / `baseUrl` as their credential origin; `startFakeMcpServer` records each request's `url` (path and query). `fake-connector`'s `kind` config field is a refinement instead of a regex, so its config schema fits the isolated subset; the isolation harness accepts the `connectorFixture` admission.
- f98ac76: The `web-fetch@1` codec for isolated providers (plan task 3.2e). The point stays unmarked until
  3.3a; tests reach it through the isolation test seam's new `webFetchFixture` flag.
  
  - A codec method may declare `lease: true`: its call takes a stream slot and runs past the 60 s
    unary ceiling under an RPC lease the kernel renews: the lane start budget first, then the method
    limit from the ready lane, always capped by the caller's deadline. A unary method above 60 s is
    refused at registration.
  - A codec invocation may carry a bounded result sink (`codec.write`, chunks of at most 64 KiB, an
    absolute cap of 8 MiB). `web-fetch.fetch` sends the page's markdown through it, at most
    `min(web.fetch.maxPageChars, 2,097,152)` characters; the kernel checks it is valid UTF-8 of the
    length the reply states.
  - One `web-fetch.fetch` may make at most 10 `net.fetch` requests, redirect hops included. The
    eleventh is refused and logged with the plugin, org and hop count (never the URL), and the call
    fails with an actionable tool error.
  - `@capybara-hq/testing`: the `isolation-web-fetch` fixture, and the `webFetchFixture` admission
    flag.

### Patch Changes

- 8299b71: Truthful device write results and clearer consent text (device model acceptance #1556).
  
  - Kernel: a `Bash` result on a device that merges a command's writes from an overlay ends with notes for the paths the computer did not keep (protected paths such as a new `.git`), the ones it did not merge because they changed there meanwhile, and a merge that failed closed; long lists are clipped with "… and N more" and keep their counts. The notes are part of the logged tool result (no `DriftReason`).
  - SDK: `outsideSandboxConsentMessage` and `outsideSandboxConsentOf` give a device's outside-sandbox consent refusal a machine-readable head (`consent_needed[timeout prompt=0a1b2c3d]: …`) on an ordinary scope denial; `OutsideSandboxConsentReason` and `OutsideSandboxConsentRefusal` name its parts.
  - Device: an outside-sandbox consent refusal now crosses the wire as a scope denial (`denied`) with that head, instead of a generic error. Kernel: the model gets a text per reason (never, not now, no answer with or without a queued prompt id, dialog budget spent, consent file unreadable, allowed after the deadline) saying what happened, what the owner can do on the computer and not to retry in a loop; host service consent refusals say the same per reason.
  - Device: the `outside-sandbox on` text reads in plain English (and its Chinese text matches).
  - `capybara-device logout` gives its credential up at the deployment (`POST /api/v1/device/logout`): the machine is revoked and the device is shown as logged out (已登出), not offline, until a machine signed in to the same device connects; its owner can delete it. An unreachable deployment is said, with how to remove the device there. Migration 0262 adds `devices.logged_out_at`.
  - Kernel: a machine whose hello names another program run than its last one (the program ended, and stopped its host services) has the device's host service placements no stop is owed for forgotten, so the kernel no longer takes a service of the old run for running; the next ensure starts it again. Migration 0263 adds `device_machines.program_run_id`. Device: while the start-up sweep of a previous run's host services cannot read the process table, host services stay off (each launch tries the sweep again first).
- 80fe32c: A forced OAuth refresh after a 401 is skipped while the stored token is the refused one and was
  obtained less than 60 s ago, on every replica: the call fails with an actionable error (reconnect
  the account if it persists) and one warning, instead of refreshing again. Expiry-driven renewal is
  unchanged. A connector's `onUnauthorized` without a 401 now warns once per operation.
- 80fe32c: An OpenAPI connection with credentials must set its API base URL (`baseUrl`): since connector
  credentials became kernel references, the credential is sent only to the `baseUrl` origin, never to
  the document URL or the document's `servers`. An existing OpenAPI connection with credentials and no
  `baseUrl` now fails with an error asking to set `baseUrl`; set it in the connection's endpoint. MCP
  connections are unaffected (their `url` is the credential origin).
- b9312bd: Remove `extensionHost.capacity.adaptiveCapQueuedWeightPercent`. Plan task 2.7b measured it on prod: judging the adaptive cap's dominance on demand (reserved plus queued calls) served members worse than judging it on reserved calls, so the cap keeps the reserved rule and the setting is gone. Its default was 0, so nothing changes for deployments that never set it; a value set in config is now an unknown key.
- Updated dependencies [fff72ad]
- Updated dependencies [8299b71]
  - @capybara-hq/plugin-sdk@0.1.0-rc.118

## 0.1.0-rc.169

### Minor Changes

- a0de8b0: Declared HTTP routes (plan task 3.2a). `ctx.http.registerRouter({ "METHOD path": handler })`
  replaces `ctx.http.route`: the kernel builds its route table from the reviewed `permissions.http`
  declarations and binds handlers to them. A route may now declare `schema` (`params`, `query`,
  `body`, validated by the kernel before the handler), `body` (`json` or `raw`), extra request
  `headers`, lower-only `limits` and `response` (`unary` or `stream`); handlers get the validated
  input as a third argument. Path patterns are checked (escapes, mixed or misplaced parameters and
  wildcards, ambiguous patterns, privileged headers are refused).
  
  Behaviour changes callers can see:
  
  - A request handler receives only the default request headers (`accept`, `accept-language`,
    `content-type`, `content-length`, `user-agent`, `if-none-match`, `if-modified-since`) and the
    route's declared ones: no cookie, `authorization` (kernel, embed or other token) or forwarding
    header reaches it any more.
  - Response headers pass through an allowlist: `Set-Cookie`, `Access-Control-*` (CORS),
    `Strict-Transport-Security`, `Clear-Site-Data` and other origin-wide or hop-by-hop headers are
    removed; a `Location` outside the plugin's own `/plugins/<name>/` prefix (or absolute) answers
    502 `extension.bad_response`. The kernel adds `Content-Security-Policy: frame-ancestors 'none'`
    and `X-Frame-Options: DENY` (`frame-ancestors 'self'` under `/ui/`) and
    `X-Content-Type-Options: nosniff`.
  - HTML responses (and responses without a `content-type`) outside `/ui/` get
    `sandbox allow-forms` in the kernel's CSP (never `allow-same-origin`); `/ui/` pages keep the
    `/plugin-ui` proxy's embed sandbox.
    A relative `Location` is resolved against the request path and must stay in the plugin.
  - `req.url` has the fixed origin `https://extension.invalid`, never the client's `Host`.
  - A route declared but not bound by the extension answers 501 `extension.route_unbound`.
  - A request path with an encoded `/`, `\` or `.` answers 400 `validation_failed`.
  - A unary response is limited to 16 MiB (or the route's lower `limits.responseBytes`); routes that
    stream (SSE) must declare `response: "stream"`.
- 18b8959: Declared route rate limits, stream deadlines and WebSocket routes (plan task 3.2b, part 1).
  
  - A route may declare `response: "websocket"` (GET only) and bind `{ websocket: handler }` with
    `ctx.http.registerRouter`; the handler gets a kernel-owned `RouteSocket` (`send`, `close`,
    `onMessage`, `onClose`, `signal`). The kernel enforces `limits.messageBytes` (close 1009) and
    `limits.messagesPerSecond` (1008) both ways, pings the client, and closes with 1001 at the
    socket's longest life or shutdown and 1008 when its route is no longer served.
  - New lower-only `limits`: `perMinute`, `concurrent`, `streamSeconds`, `messageBytes`,
    `messagesPerSecond`, capped by the platform's new hot `extensionHost.routes` ceilings (a
    higher declared value is logged at load and the ceiling applies).
  
  Behaviour changes callers can see:
  
  - Every extension route request is rate limited per route and caller (the account, else the
    client IP the kernel's `http.trustProxy` resolves): GETs and authenticated routes included,
    300 / 600 a minute by default, 429 `rate_limited` with `retry-after`. The old per-extension
    limit on public writes is gone.
  - Open streams and sockets are limited per route and caller on each replica (4 public, 16 with an
    account), and a stream ends at its longest life (15 minutes public, 1 hour with an account) or
    an embed token's expiry.
  - An isolated route reached without an account answers 503 while the rate limit storage is down.
  - The WebSocket upgrade listener is shared by extension routes and the gateway's device routes; a
    device frame over `devices.dialIn.maxFrameBytes` still closes with 1009.
- 86273a3: Surface-scoped embed tickets with no kernel API authority (plan task 3.2c).
  
  Breaking changes:
  
  - An `access: "embed"` route must declare `surfaces`: the ids of the manifest's `kind: "embed"`
    contributions whose pages call it (1 to 16; another plugin's id, a view or an id that does not
    exist is refused at review and at load). A plugin built for an earlier SDK, whose embed routes
    lack `surfaces`, no longer loads: republish it with them. A ticket now works only on the routes
    of the surface it was minted for; another route answers 401 `auth.required`.
  - Embed tokens are now tickets: `cap_emb_` + claims (`v: 1`) + MAC, under a new key derivation
    (`capybara-embed-ticket/1`). Every token issued before the upgrade stops working at once; embed
    pages get a new one at their next renewal (within 300 s).
  - The kernel API, the git gateway and the device routes refuse a ticket by its type, valid or
    not, before any lookup: 401 `auth.embed_ticket`. The `/plugin-ui` proxy forwards only
    `Bearer cap_emb_…`.
  
  - Upgrade the web app and the kernel together (the official images ship them together): an older
    web proxy does not forward tickets, and a newer one does not forward old tokens. An open embed
    page holding an old token asks for a new ticket on its first 401 (the bridge's new child message
    `token-expired`, below) instead of waiting for its scheduled renewal.
  
  Also: the embed bridge gains the child message `token-expired` (`EMBED_EXPIRED_MIN_MS`): the host
  mints a new ticket at once and sends it as `token`, and the page retries its request once.
  `ctx.ui.verifyEmbedToken(token, { surfaces })` applies the same surface check for a ticket an
  extension verifies itself. The permission review shows each route's access, surfaces, response
  mode, extra request headers and limits beside it; these facts are bound to the revision and
  enforced by the kernel but, unlike a route's access, need no approval of their own.
- bdcd8b2: Isolated extensions reach PostgreSQL through a multiplexer instead of per-lane gates. Each replica
  keeps one transaction pool per isolated extension login (`extensionHost.capacity.backendsPerLogin`:
  dev 2, standard 4, large 8; idle backends close after `backendIdleMs`), so the login's sessions no
  longer grow with the number of lanes and orgs. A child connection authenticates with a single-use
  lease token for one invocation and serves only that invocation. Before each transaction the kernel
  runs `DISCARD ALL` and sets the org scope and the plugin's search path. Transaction pooling refuses,
  with an SQLSTATE and a hint, what would outlive a transaction: named prepared statements and portals,
  the function call protocol, `COPY`, `LISTEN`, session `SET` / `RESET`, `DISCARD`, SQL `PREPARE`,
  `LOAD`, cursors `WITH HOLD` and session advisory locks; use `SET LOCAL`, `ctx.lock` or
  `pg_advisory_xact_lock`. The kernel cancels transactions past the login's statement or
  idle-in-transaction timeout, and closes a connection that holds too much unfinished input (a batch
  past 1024 messages or 16 MiB before Sync, or not completed in time). Borrows queue per org in turn,
  at most 32 per org and 128 per pool, then are refused with `53300`; client input held in the kernel
  is bounded per lane (64 MiB) and per multiplexer (256 MiB), and a message must arrive whole within
  30 s. Size each login's
  `db.extensionConnectionLimit` to `replicas × backendsPerLogin + db.extensionPoolMax + 3`
  (docs/deploy/README.md); a draining revision shares that budget with its successor.
- c5c4f1f: Isolated extension routes serve large bodies, streams and WebSockets (plan task 3.2b, part 2;
  reachable only through the isolation test seam until HTTP is marked isolatable). A request body
  over 128 KiB is pulled by the sandboxed child in chunks, a large or streamed response is written
  by it with credit (each chunk waits for the kernel's consumer), and a `websocket` route drives the
  kernel's socket. Stream and socket invocations are leased past the 60 s unary call ceiling, up to
  the route's longest life, and count in the lane's stream slots.

### Patch Changes

- dabc30e: New hot, platform-only setting `extensionHost.capacity.adaptiveCapQueuedWeightPercent` (0–100, default 0): how much a principal's queued calls count when the adaptive in-flight cap judges which principal dominates an isolated extension. At 0, the default, dominance is judged on reserved calls only, exactly as before; at 100 on reserved plus queued calls (demand). For the 2.7b fairness measurement.
- 55ce04c: The cold lane start budget now reaches the callers of an isolated push provider again: the
  in-flight tracker's Proxy, which callers of a tracked extension point (push provider, among
  others) get from the extension registry, keeps the isolated mark of the implementation it wraps.
  Before, a device registration's coverage check or a push delivery to an isolated provider whose
  lane was starting got only the plain timeout.
  
  The same applies to what `ctx.provide` serves, which every caller of an isolated provider gets
  (sign-in, context, usage counters, directory sync, file previews and the tracked points alike):
  the provides gate (`gateProvider`, an `Object.create` shell of the implementation) and the push
  broker keep the implementation's isolated mark. Since #1824 the shell had none, so no caller of
  an isolated provider got the cold lane start budget.
- 9276f57: A dial-in frame whose handling fails now closes its socket (1011) instead of escaping as an
  unhandled rejection that could end the kernel process.
- fd9029b: The extension Engine guard sizes itself from its node: a sandbox memory budget (50% of the
  Engine's memory by default), `maxSandboxes` from that budget, and concurrent launches from the CPU
  count, each overridable in the guard's environment (`EXTENSION_ENGINE_SANDBOX_BUDGET` and others;
  see "Engine guard capacity" in `docs/deploy/README.md`). Sandboxes get the resources of their lane
  class (`stream` 384 MiB / 1 CPU; `standard` and `control` unchanged), each live kernel process is
  guaranteed a share of the node, and a launch that finds no free slot waits up to 5 s, demand before
  prewarm, instead of being refused, so two replicas warming up together no longer fail cold calls.
  Capacity refusals name their `kind` (`launches`, `sandboxes`, `budget`; `vaults` is now
  `sandboxes`). Kernels report the node's sandbox memory (`capybara_isolation_node_sandbox_bytes`)
  and skip scale-up lane starts while the node has no room.
- 24e0843: The isolated extension broker builds its option schemas once instead of on every `kv.set`, `kv.incr`, `queue.add`, secret write and storage upload callback.
- b6800e1: An isolated lane whose launch the Engine guard refuses at its launch limit starts again (one retry per lane, 250 ms doubling to at most 2 s, ±50%, and never during the hold after a node limit refusal) while calls wait on it, within each call's deadline and cold start budget; a call that runs out gets a deadline or its cold start error, never the guard's refusal. Limits that free only when sandboxes end (`sandboxes`, `budget`) still fail at once. New counter `capybara.isolation.launch_retries` (with a `reason` for `gave_up`). The Engine guard counts an owner as live only once a launch of it is admitted.
- 55ce04c: An isolated extension point call's method limit (for example the 2 s of a sign-in's authorize
  URL, or the 2.5 s of a usage counter read) now starts when its lane is ready. Before, the kernel's
  own work ahead of the lane (the preflight slot, the grant check, the admission queue) counted
  against it, so the first sign-in after a kernel start could answer `sso.unavailable` after about
  2 s without the plugin running. That phase, lane start included, now has the lane start budget
  (10 s, capped by the caller's deadline) and ends with a lane cold start error when it runs out;
  the extension still gets only its method limit. The admin overview gives an isolated usage
  counter source room for its lane start and both of its calls (`configured()` and the read)
  instead of one read limit, so a slow cold start no longer leaves the source `timed_out`. Isolated
  refusals of sign-in, context providers, push coverage and delivery, provider `configured()`
  probes and usage counter sources are logged with their closed error code, a lane cold start
  reason and the elapsed time (usage counters also with the budget and the call). The testing
  package adds the `isolation-identity` fixture.
- 3a7f9ae: Isolated `ctx.net` calls read their org's network policy from a per-replica cache keyed by the grant epoch instead of querying PostgreSQL on every call. A change to an org's network allowances advances the grant epoch (migration 0261), so every replica serves the new policy within the 5 s revocation bound, and no cached answer is used at a stale or unknown epoch. New counter `capybara.isolation.network_policy_reads`.
- 22b49cf: `ctx.net` reads an org's network allowances through the same per-replica cache keyed by the grant epoch as isolated destination checks, instead of querying PostgreSQL on every org-bound request. **Behavior change for in-process extensions:** a change to an org's network allowances (added or removed) now takes effect on every replica within the grant epoch's revocation bound (≤ 5 s), no longer on the very next request. A replica without a fresh grant epoch still reads PostgreSQL on every request.
- ac91b53: In-process extensions can open WebSockets and HTTP/1.1 upgrades through `ctx.net.websocket` and
  `ctx.net.upgrade`. The destination is authorized before any I/O as for `fetch` (an org's allowed
  internal endpoints, public addresses, or a `net.privateEndpoints` alias whose new `operations`
  include `websocket` or `upgrade` with its `upgradeTokens`), resolved once and dialed only at the
  checked addresses, through the egress proxy's CONNECT tunnel when it applies; the handshake is
  verified and times out; same-origin redirects are followed only on request (at most 3, each hop
  authorized and checked again) and a cross-origin redirect is refused. A handshake in flight is
  aborted by a revocation like a fetch. A connection belongs to its instance and closes on the caller's signal,
  `ctx.signal` (1001), revocation (1008), a message over the limit (1009) and the idle timeout (the
  kernel pings WebSockets). New `net.upgrades` caps (per connection, per instance and org, per
  extension, per org, a byte bucket per extension) apply to upgraded connections only, never to
  `fetch`; an alias's `limits` tighten them, and a super admin may lower an extension's share of an
  org with the capacity override `maxUpgrades`. Isolated extensions are refused with
  `egress.upgrade_isolated_unsupported`. In-process `ctx.net` egress made for an org (fetch bodies
  and upgraded connections) now counts in the `net_bytes_in` / `net_bytes_out` usage counters;
  egress without an org is measured by the `capybara.extension.net.bytes` metric. `ws` is now a
  runtime dependency of the kernel.
- 5067c11: Third-party sign-in starts are rate limited per client address: `GET` and `POST
  /api/v1/auth/sso/:plugin/start` share the named throttler `sso-start-ip` (120 a minute, 429
  `auth.rate_limited` with `retry-after`). An isolated identity source's sign-in calls (start and
  callback) queue under a principal of their own, `anonymous-identity`, so a flood of anonymous
  starts reaches `queue_full` there and no longer crowds out the deployment's other isolated calls
  (a push provider's). A context provider or sign-in call that the kernel's own time limit ended is
  logged as `caller_timeout`.
- Updated dependencies [a0de8b0]
- Updated dependencies [18b8959]
- Updated dependencies [86273a3]
- Updated dependencies [ac91b53]
  - @capybara-hq/plugin-sdk@0.1.0-rc.117

## 0.1.0-rc.168

### Minor Changes

- 50e2464: Devices with an owner follow the owner rules (device model simplification, phase 1). Every operation on a device whose provider serves dial-in carries the rules of one rule function: the working root and the device workspace, the conversation's approved directories and the device's remembered private hosts, with the internet open. Platform, org and device ceilings (network, project reach, outside-sandbox switches, the kill switch) no longer apply to such a device, never revoke its work and never reset a Full access consent given on it; a network PATCH on it is refused with `device.network_not_allowed`. A command stopped at a private address asks the device's owner instead of a public-host ask: Allow remembers the host on the device (table `device_private_hosts`, audited; its revoke kills the device's running commands and stays owed until the device acknowledges the kill; revoked rows are purged 30 days later), while Approve for me and Full access decide the ask automatically as a run grant. A write outside the write roots proposes the nearest git root (else the directory) for the conversation tree for 24 hours (table `conversation_device_directories`); the home itself, system directories, secrets and protected paths are never proposed, approved or bound as a project. At 256 remembered private hosts or 64 write roots the ask is refused with what to do instead. New routes `GET /devices/:id/private-hosts` and `DELETE /devices/:id/private-hosts/:hostId` with their Platform operations, the error code `device.private_host_not_found`, and the `device_rules_changed` DriftReason for the rules the model sees.
- 3d03cc0: Switching a device provider off (in an org, on the deployment, by uninstall or rollback, or when its
  revision grant stops serving) owes, in the same transaction, the stop of every host service on its
  devices, and every gateway replica closes the machines of those devices with 4004
  (`DEVICE_CLOSE_PROVIDER_OFF`): the program must stop every host service on it and keep
  reconnecting with backoff (not exit), so it can confirm the owed stops later. A machine that connects while its provider is off is closed with 4004 instead of
  answered 403; the connection's own checks (an event, the periodic credential check) close a machine
  whose switch-off notice was lost. Once the provider is on again, the machine's next connect gets
  the owed stops.
- cc024ad: The host gate follows the machine's consent (device model simplification, phase 1). The kernel
  records the consent a machine reports in its hello and in `consent` events (a higher revision, or
  any revision of a new consent file, audited `device.consent_reported`), refuses host services at
  once when the owner set them to never, and maps the machine's consent refusals to fixed texts. Platform and org ceilings, project reach and
  outside-sandbox settings no longer close the gate or stop host services. A host service's stop is
  now also owed when the machine's consent withdraws it and when the extension's revision grant stops
  covering it (revoked whole, its `permissions.deviceaccess.host:*` key revoked, or any other change
  out of a live grant, or a promotion to a revision whose grant drops it), only for a revision the
  plugin may be running. A delivered external conversation call (`start`, `send`, `answer`,
  `deleted`) gets at least 130 s (`EXTERNAL_CALL_TIMEOUT_MS`), and the stall sweep waits 5 minutes.
  `@capybara-hq/testing`: `setFakeHostRefusal` sets the reason a fake machine refuses a host start
  with; the fake conversation target's `setFakeTargetHold` holds a call.
- a99eb13: `PATCH /devices/:id` takes `keepAwake` (`off`, `while-busy`, `connected`) for a device with an owner: stored in `devices.keep_awake` (migration 0259), shown as `DeviceView.keepAwake` and sent to the connected machine as a `settings` request after each hello and on change. A device without an owner refuses it with `device.setting_not_allowed`.

### Patch Changes

- e24380c: An isolated extension call no longer spends its method limit waiting for its lane to start (after
  a deploy or an idle reap): the wait has its own 10 s budget, and the limit (for example the 2 s of
  `context@1` `provide`) starts once the lane is ready. Kernel callers with a short timeout add the
  same budget for an isolated provider only: run start's context providers, sign-in's `authorizeUrl`
  and `callback`, a device registration's push coverage check, push delivery, the overview's usage
  counter sources (`configured` and `readUsageCounters`), directory sync's member pages and file
  previews. The public `GET /api/v1/meta`
  keeps its 2 s per push provider: on a cold lane it lists no coverage for that provider this time,
  and the lane start it triggered continues, so the next request lists it. A lane that did not start
  in time is logged as `lane_cold_start`, apart from the provider's own timeout.
  
  The cost of not losing plugin context: on a cold lane, an org's run start may wait up to about
  12 s (the 2 s limit plus the 10 s lane start budget) for an isolated context provider, typically
  the first run of each org after a deploy or an idle reap. Prewarming those lanes is noted in plan
  row 2.2f.
- ee33362: The permission catalog marks `context@1` isolatable (catalog 10): a context provider runs on the
  isolated tier with no full-access grant. A context provider approved before keeps serving, now
  isolated, and its server full access is retired once every live replica runs catalog 10. The
  testing package adds the `isolation-context` fixture for the isolated plugin harness.
- 0c381da: An isolated `counter@1` provider now serves the admin overview's usage counters: the isolated codec
  bridges `readUsageCounters` (org lane, the overview's per-source deadline, at most 128
  observations) and `configured` (a probe that sees secret fields only as presence flags), beside
  `report`. A custom method on an isolated counter is refused at registration with the closed code
  `contract_refused`. A source whose reply is invalid or whose call fails is left out of the overview
  and logged (the error's class and code only), never failing the report.
- 0c381da: Permission catalog 11 marks `counter@1` isolatable: a usage counter runs on the isolated tier with
  no full-access grant. A counter approved before keeps serving, now isolated, and its server full
  access is retired once every live replica runs catalog 11. **A counter provider that offers a
  custom method (any function other than `readUsageCounters`, `report` and `configured` on the
  provider object, its prototype chain included) fails to load with `contract_refused` on a host with
  isolation, and once catalog 11's retirement has run it cannot go back in process**: publish a
  revision that offers only the SDK methods. The bootstrap review hashes are regenerated for
  catalog 11. The testing package adds the `isolation-counter` fixture.
- ee33362: The permission catalog marks `directory@1` isolatable (catalog 10): a directory provider runs on
  the isolated tier with no full-access grant, its vendor credentials placed by the kernel's
  credential broker. A directory provider approved before keeps serving, now isolated, and the forcing
  key it alone carried is retired once every live replica runs catalog 10. The testing package adds the
  `isolation-directory` fixture.
- ee33362: The permission catalog marks `file-preview@1` isolatable (catalog 10): a file previewer runs on the
  isolated tier with no full-access grant, reading the file only through the kernel's read grant. A
  previewer approved before keeps serving, now isolated, and the forcing key it alone carried is
  retired once every live replica runs catalog 10. The testing package adds the
  `isolation-file-preview` fixture.
- 0c381da: Permission catalog 11 also marks `identity-source@1` isolatable: a sign-in provider runs on the
  isolated tier through the kernel's identity broker, with no full-access grant. A sign-in provider
  approved before, including an extra-manifest pin admitted in process under its full-access grant,
  keeps serving: its provider forcing key, and with it the server full access, is retired once every
  live replica runs catalog 11, and the pin then runs isolated. An identity source outside the
  isolated sign-in slice (a reviewed identity policy, network access and setup checks only) that
  nothing else forces into the server realm (for example one that also declares kv, storage or ui, or
  has no identity policy) gets the kernel's forcing key `execution.identity.unsupported` and stays in
  process under a server full-access grant. **Such a revision approved before catalog 11 goes back to
  review after the upgrade, and so does one on a host that turns isolation on later (as for host
  services): a super admin approves the new key.** A channel that also signs people in
  and syncs the directory (Lark, Slack) is unaffected: its channel key already forces the server, its
  existing grant still covers it, and the retirement removes only the identity and directory keys. In
  process nothing changes. The
  isolated test harness no longer needs `identitySourceFixture` (still accepted, it changes nothing).
- ee33362: When the permission catalog marks an extension point isolatable, the kernel now retires that
  point's forcing keys (the provider's `execution.provider.unsupported:<point>`, a consumer's
  declaration key) from live revision grants, with the server full access whose last forcing key
  they were, audited as `extension.full_access_retired`. It waits until every live replica reports a
  catalog version at least the one that marked the point (`ISOLATED_SINCE` in the SDK; each replica
  reports its version in `extension_replica_isolation.catalog_version`): a live replica without a
  reported version, or a failed read, retires nothing, so a rolling upgrade never sends a revision
  back to review on a replica still on an older catalog. A version counts only when the replica's
  last row write reported it (`catalog_reported_at` equal to the heartbeat), so an older image that
  reuses a replica id does not inherit the newer version. A limit of that window: an older replica whose heartbeat has lapsed
  for longer (stalled, not stopped) counts as gone, and the keys may retire before it is replaced.
- ee33362: Permission catalog 10 marks `push-provider@1` isolatable: a push provider runs on the isolated tier
  with no full-access grant, its sends going through the kernel's push broker. A push provider
  approved before keeps serving, now isolated, and its server full access is retired once every live
  replica runs catalog 10. The bootstrap review hashes are regenerated for catalog 10. The isolated
  test harness no longer needs `pushProviderFixture` (still accepted, it changes nothing).
- 91106f4: The kernel's log of an isolated sign-in refusal names who refused with a closed field
  (`by: "allowed_tenants" | "plugin"`), never the plugin's message. `IdentitySourceRefused`'s
  documentation states that in an isolated revision its message stays in the child and the kernel logs
  no part of it.
- ee33362: The permission catalog marks `web-search@1` isolatable (catalog 10): a web search provider runs on
  the isolated tier with no full-access grant, its credentials placed by the kernel's credential
  broker. A search provider approved before keeps serving, now isolated, and the forcing key it alone
  carried is retired once every live replica runs catalog 10. A provider that also offers
  `web-fetch@1` keeps that point's full access. The testing package adds the `isolation-web-search`
  fixture.
- ee132bd: isolation-load gains the `capacity` ramp profile (plan 2.7a) and drops the declared `full` profile; the kernel's preflight diagnostics report the time spent in the grant check.
- Updated dependencies [0c381da]
- Updated dependencies [4a43f45]
- Updated dependencies [c45890e]
- Updated dependencies [50e2464]
- Updated dependencies [95983e5]
- Updated dependencies [57b1b88]
- Updated dependencies [ee33362]
- Updated dependencies [0c381da]
- Updated dependencies [ee33362]
- Updated dependencies [ee33362]
- Updated dependencies [0c381da]
- Updated dependencies [ee33362]
- Updated dependencies [ee33362]
- Updated dependencies [91106f4]
- Updated dependencies [ee33362]
- Updated dependencies [74bcdf3]
  - @capybara-hq/plugin-sdk@0.1.0-rc.116

## 0.1.0-rc.167

### Patch Changes

- d54449e: An isolated sign-in refused by policy answers `sso.account_not_allowed`, as in process, instead of
  `sso.provider_error`: when the kernel's allowed-tenants check refuses the verified account, and when
  the plugin throws `IdentitySourceRefused`, which crosses from the child only as the closed reply
  `{ refused: "account_not_allowed" }` (no message text, no other value). Any other child error stays
  `sso.provider_error`, and a refused account is never signed in.

## 0.1.0-rc.166

### Patch Changes

- a6be841: An isolated identity source whose deployment config is marked `platformOnly` on its root object (the
  SDK's documented form, e.g. Sign in with Google) is no longer refused at sign-in start and setup
  probes: the identity policy's client, secret and public fields count as platform only by their own
  mark or by their top-level key's level, as org levels read it.
- fb2fc49: `marketplaces.allowInsecureLoopback` and `tools.oauthAllowInsecureLoopback` are refused in the
  official images and with NODE_ENV=production, like `net.allowInsecureLoopback`. The private
  endpoint diagnosis counts `net.allowInsecureLoopback` only for an extension known to run
  in-process, so it never reports ok what an isolated extension is refused.
- 0c96950: `net.allowInsecureLoopback` is refused (the configuration does not load) in the official images and
  with NODE_ENV=production, like `extensionPermissions.autoApprove`: it is for local development and
  tests only. Wherever it loads it never applies to an isolated extension: an isolated extension's
  `ctx.net` and push egress never reach loopback addresses over plain http.
- d91493f: New hot, platform-only `extensionHost.capacity.adaptiveCapLoopTargetPercent` (default 40): the event-loop utilization above which the dominant principal's in-flight cap is lowered.
- d91493f: Isolated extensions: while a replica's event loop is saturated, the principal holding most of an extension's in-flight calls gets a lower in-flight cap, so other principals' calls are not slowed by its call-level kernel work.

## 0.1.0-rc.165

### Minor Changes

- 1cc7765: New config `http.host` (platform-only, default `0.0.0.0`): the address the kernel's HTTP server listens on; a gateway's default internal address uses it when it names one address. Kernels started by `@capybara-hq/testing` (`startTestKernel` / `testKernelConfig`, the dual-replica and isolation-load replicas) listen on 127.0.0.1 unless a test sets `http.host`.

### Patch Changes

- a851596: The admin extension isolation view reports a config-declared isolated archive as isolated, from the serving instance itself, instead of in_process (only installs recorded an execution tier).
- 73ec04a: Add `KERNEL_ISOLATION_TEST_SEAMS`, a `KernelAppOptions` symbol for the isolated plugin test harness
  only (like `KERNEL_FIXTURE_TRUST`: no config, environment or CLI form, never set by the kernel, and
  refused together with fixture trust). It can admit named config-declared archives to the isolated
  tier as fixtures (`push-provider@1`, `identity-source@1`, an in-page client beside an isolated
  server), which the execution decision then places isolated, never with wider access; and map
  reviewed hostnames to local fakes with a test CA for `ctx.net`, the identity broker and push
  egress, leaving every other destination to the ordinary checks. A kernel started without it
  decides, reviews and admits exactly as before.
- 6a12d64: The isolation test seam's `net.hosts` (`KERNEL_ISOLATION_TEST_SEAMS`, tests only, never config,
  environment or CLI) also maps one reviewed origin, `hostname:port`, to `{ address, port }`: the
  connection goes to a fake on a random port while the URL, the Host header and TLS SNI keep the
  reviewed hostname. Another port of that hostname is not redirected; https, redirects, body limits
  and the link-local refusal are unchanged, and a kernel without the seam behaves as before. A seam
  key's host part must be a DNS hostname (no IP literal, no bracketed IPv6 such as `[::1]:443`).
- cd67264: An in-process push provider with reviewed push endpoints no longer receives their credentials in
  any config the kernel hands it: `ctx.config`, setup checks, org and platform effective configs
  (tools, hooks, views, actions, routes, providers, previewers, directory sync) and lifecycle hooks
  omit the secret fields the endpoints take credentials from. Requires push plugins that no longer
  read raw credentials: push-apns 0.1.0-rc.7, push-fcm 0.1.0-rc.7, push-jpush 0.1.0-rc.6 or later;
  an older trusted release cannot read its credential when it runs in-process.
- 3891f61: A device registration waits up to 10 s (was 2 s) for the push provider's `apps()`, so an isolated
  provider whose deployment lane is still starting (after a deploy or an idle reap) no longer refuses
  the registration with `push.provider_unavailable`. The public meta's coverage listing keeps its 2 s
  budget per provider.

## 0.1.0-rc.164

### Patch Changes

- 2996a5c: `capybara bootstrap approve` (and a matching preseed or `autoApprove`) now makes a granted pin the install already runs its approved revision and clears its candidate, as an approval in the admin console does. The permission inventory no longer reports a pending candidate equal to the running revision. Migration 0256 repairs installs an earlier approval left that way.
- 08b960d: Revoking `push-provider@1` now also refuses an in-process revision's brokered callbacks (`brokered.apps`, `template`, `classify`), including when `brokered` is a class instance.
- 3803ea3: Add `ctx.net.probeIdentityPolicy()` for an isolated identity source's setup checks. The kernel
  checks the reviewed identity policy with the client credentials it holds, under the sign-in
  exchange's review key (no new review key): it posts a fixed invalid code with a fixed `.invalid`
  redirect URI to the policy's `tokenUrl`, so no token can be issued, and for an OpenID Connect policy
  compares `<first issuer>/.well-known/openid-configuration` with the policy's issuers, `authorizeUrl`,
  `tokenUrl` and `jwksUrl`. It takes no argument, is rate limited per revision (`rate_limited`), and
  answers only statuses, closed codes and the names of mismatched fields, never a body, header,
  token or message.
- 2075648: An isolated identity source may also declare reviewed outbound hosts (`permissions.network`) and
  setup checks (`permissions.setupChecks`) beside its identity policy. Its setup checks receive only
  the policy's projection of the deployment config (the client ID and the reviewed public fields),
  never a secret field, so the client secret stays with the kernel. Outside an organization its
  requests reach only the hosts it declares. Every other capability is still refused.
- 89ab23d: An in-process push provider with a brokered implementation and reviewed push endpoints delivers
  through the kernel's push broker, as an isolated one does: the plugin builds the template and
  classifies the response, and the device token and credential stay with the kernel.
- b823e05: Isolated extensions: when a replica's event loop is saturated, brokered callbacks are rate limited and split fairly between principals (`extensionHost.capacity.callbackLoopTargetPercent`, default 60). One principal can hold at most three quarters of an org's preflight slots.
- 26ffdc0: Tool calls, held sandbox operations, push deliveries, credentialed requests, dial-in streams and the isolated child's invocations and callbacks follow their long-lived signals through listeners that end with the call. A resolved request credential now names its bounds as `sources` with a `timeoutMs` instead of returning a composite signal. The AbortSignal.any baseline is empty.
- fcc2d55: Extension calls, ctx.models and ctx.dialIn requests, isolated invocations, cron runs, external conversation and service event deliveries, title and suggestion calls, channel file reads, blob puts, review and vision calls follow their long-lived signals through listeners that end with the call instead of AbortSignal.any composites, which kept weak references and finalizers on those signals until a major collection.
- Updated dependencies [3803ea3]
  - @capybara-hq/plugin-sdk@0.1.0-rc.115

## 0.1.0-rc.163

### Patch Changes

- ecbbf06: A channel's streaming draft and progress card count the edit interval from the completion of the
  previous send or edit, so the platform receives consecutive edits at least the interval apart.
- 882f768: Add the `stoppedCrons` test seam to the dual-replica harness: each replica stops the named cron jobs after it starts (through the kernel's `stopCronJobs`) and lists them on its handle, for tests that run those jobs themselves.
- 2af6166: Publish diagnostics-channel events for isolated callbacks and preflights (load harness only).
- c7d4d13: A browser client entry now requires `client.realm` (`inPage` or `isolated`). `validateClientSection`
  (and so `parsePluginManifest` and the kernel's import) refuses a section with an entry and no realm,
  `capybara-plugin pack` and `check` refuse it as `client-realm` instead of warning, and the kernel no
  longer defaults a missing realm to `inPage`. Every official plugin with a browser client declares
  its realm in the pinned releases. Republish a third-party plugin with a browser client after adding
  `"client": { "realm": "inPage" }` to its source `plugin.json`.
- fc338f1: The permission review shows an identity policy's `emailVerifiedRequireAny` rule under its identity
  exchange entry: each condition (an identity field with a value, or the email's domains), so the
  super admin sees the email authority rule they approve.
- 9dcdf1f: A plugin tool allowed without asking no longer fails as "no longer available" when an unrelated
  grant change lands during the call: the lease confirms again before dispatch, and a refusal says
  whether the permission was revoked, could not be confirmed, or the tool was updated.
- Updated dependencies [c7d4d13]
  - @capybara-hq/plugin-sdk@0.1.0-rc.114

## 0.1.0-rc.162

### Patch Changes

- 8356979: A connector disabled during a tool call is a tool error even when the connector wraps the
  refresh failure or an isolated connector's RPC drops the error's class.
- e3ba62c: An identity policy can narrow `emailVerified` with `mapping.emailVerifiedRequireAny`: conditions on
  a present claim (`claimPresent`) or the email's exact domain (`emailDomain`). The kernel reports a
  verified email for an isolated identity source only when the provider's `emailVerified` claim is
  `true` and one condition holds, so Google can keep `hd` or `gmail.com` as the authority. The rule
  is part of the reviewed exchange key; a policy without it keeps its key and behavior.
  
  The isolated identity broker now reads public list fields, and so an allowed-tenant list, of up to
  64 entries (was 48), so a Google source configured with its maximum of 50 hosted domains signs in.
- 6db68f8: Place isolated calls using per-principal lane reservations and recent CPU pressure. During a staged
  reload, revoke only the affected organization's lanes and keep other authorized organizations serving.
- 2fc094d: Reuse checked connections for the kernel's own catalog, marketplace, npm, provenance, Git
  source, bootstrap and CLI requests, each owned by its service or operation and closed with it.
  A connector disabled during a tool call's credential read is now a tool error, not a failed run.
- 4521fbc: Isolated calls, their broker callbacks and serving ctx.net requests follow long-lived grant, lane and pool signals through plain listeners that end with the call, instead of AbortSignal.any composites whose weak references and finalizers lengthened major collections and blocked the event loop after them.
- 8e1a71c: The run orphan check's pass bounds are a named test seam; production keeps 500 x 10.
- 5da1262: A push delivery answered 401 or 403, or classified as an auth failure, drops the derived provider
  token it used, so the next delivery signs or exchanges a new one.
- Updated dependencies [e3ba62c]
- Updated dependencies [90f82aa]
  - @capybara-hq/plugin-sdk@0.1.0-rc.113

## 0.1.0-rc.161

### Patch Changes

- 8bf9c23: A `ctx.net` request made after a revocation unloaded the extension instance now gets the
  revocation's `NetDeniedError` (or "ctx is closed") instead of a bare AbortError.
- Updated dependencies [cc5aaf7]
  - @capybara-hq/plugin-sdk@0.1.0-rc.112

## 0.1.0-rc.160

### Minor Changes

- d8f2200: Prewarm isolated serving lanes from recent demand and stage eligible replacements before local cutover. Exercise warm cutover and revocation during isolated load tests.

### Patch Changes

- a3d3271: Bound isolated admission override reads and count the fallbacks to preset capacity.
- b898a59: Reuse checked connections for serving Git and OAuth requests. Keep connector and credential
  ownership separate, and retire the affected connections when access is withdrawn.
- 1a3a9f9: Reuse checked connections for serving extension network calls while preserving per-request egress
  checks, tenant isolation, and revocation.
- 237d30a: Add a reviewed OAuth policy for isolated identity sources. The kernel exchanges the callback code, verifies external identity evidence, and retains control of account linking and session issuance.
- 31192e0: The entries of a config-managed marketplace name their source by the owner its marketplace.json
  names, as the marketplace list does, instead of the manifest key.
- 67799a4: Add reviewed push delivery endpoints, kernel-held device token and credential placement, and
  pinned reusable egress for the isolated push broker. Use the declared operation to identify
  directory and web-search credential exchange permissions.
- b7dcdce: Handle interrupted isolated reloads as normal lifecycle outcomes and require an exact installed revision match before warm staging.
- Updated dependencies [237d30a]
- Updated dependencies [67799a4]
  - @capybara-hq/plugin-sdk@0.1.0-rc.111

## 0.1.0-rc.159

### Minor Changes

- 9175109: Schedule isolated extension calls by organization, principal and conversation on each replica. Bound queue waits and return a retry hint when serving capacity is exhausted.

### Patch Changes

- e00581b: Allow standalone client styles without an extension process. Add browser realm declarations for
  executable client entries, and warn when a declaration is missing during the release train. Organization uploads can decorate a bounded workspace accent.
- 0f826de: Let isolated extension database connections finish checked-out work before rotating them. Use a live waiting invocation to authorize replacement connections.
- d67284f: Review member identity fields and personal connector credential use independently. Bind personal
  OAuth links to their approved destination, require reconnect when the binding is missing, and audit
  delegated use without storing credential values.
- 78b2c0f: Count plugin log calls suppressed during isolated web search without including their content.
- ecd02de: Add scoped isolation codecs for directory paging, web search, and file preview rendering. Directory
  and web search configuration probes can return a promise. Incomplete directory scans preserve
  unseen members, and isolated preview reads are limited to the selected file's declared size.
- a312fd7: Preserve the original RPC error code in deadline diagnostics and document the trigger subject link namespace.
- 2fd034f: Revalidate incomplete bootstrap publisher proof using alternate npm cache keys on retries, and report registry cache headers when the attestation counts fail.
- 21574c4: Add reviewed, invocation-scoped placement of configuration credentials for isolated directory and
  web search providers, including credential exchange. The kernel retains credentials and derived
  tokens and revokes their use through the grant epoch.
- 621b494: Let isolated extensions present an opaque reference for a single Bearer request to a reviewed HTTPS origin. The existing secrets permission grants writes. Reading a named organization secret as plaintext requires a separate reviewed permission.
- 3dc35f0: Add single-response extension codecs and preserve invocation deadlines across isolated lane admission and dispatch. Export the brokered push, trigger visibility, context, and usage counter types, and exercise asynchronous push coverage in conformance tests.
- Updated dependencies [e00581b]
- Updated dependencies [d67284f]
- Updated dependencies [ecd02de]
- Updated dependencies [a312fd7]
- Updated dependencies [21574c4]
- Updated dependencies [621b494]
- Updated dependencies [3dc35f0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.110

## 0.1.0-rc.158

### Patch Changes

- 7f8bbed: Retire the capability page prototypes and update documentation and model setup links to the current navigation.
- df0c3e6: Initialize missing Redis cache generations for extension org configuration and capacity overrides.
  Read PostgreSQL directly when Redis cannot supply a generation.
- 067c0e1: Keep zero swap for isolated extensions when systemd reapplies the container scope's limits.
- aee736c: Scale dedicated extension lane groups on each replica with separate unary and stream limits, and share frame budgets across the extension's lanes and revisions.
- 7fa911a: Move isolated extension RPC to an authenticated Unix socket for each lane and reuse the same
  connection for concurrent calls. Upgrade the kernel, Engine guard and isolation runtime together.
- c3eb2bb: Add super-admin APIs and Platform operations for storing isolated extension capacity overrides. Require recent browser authentication for changes that allow more organizations to share a process.
- c9b9cc6: Add organization capability pages, scoped extension inventory, an imported-package marketplace, and directory sync in Members. Expose saved trigger-source preferences and platform pauses to organization administrators.
- a0a0f91: Prepare and validate configuration once per version in each isolated extension lane. Callbacks
  reuse an invocation-local copy, and lanes discard superseded versions when their calls finish.
- 92c2cb0: Add the isolated codec framework with bounded framing, invocation deadlines, and scoped references.
- a5fa5ac: Add the opt-in counter usage reporting contract and an organization-scoped report for super admins. Extension counters are reported separately from platform billing totals.
  
  Add fixtures for counter reporting and trusted placement. Plugin checks now recognize that reporting receives the organization’s effective configuration.
- Updated dependencies [a5fa5ac]
- Updated dependencies [92c2cb0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.109

## 0.1.0-rc.157

### Patch Changes

- 6f07b33: Allow the bootstrap publisher check to retry partial npm attestation responses and report the observed predicate types and counts when publisher proof is incomplete.
- c2cc006: Clarify that the storage overview reports local provider registration and batch the platform policy read for push provider discovery.
- 8e86edf: Pause channel provisioning and dispatch independently of other extension capabilities, and preserve sign-in choices while their identity source is unavailable.
  
  Include the platform capability policy and push and storage controls in the kernel release.
- 1ac6b99: Honor platform capability pauses for new device provisioning and directory sync while retaining existing device bindings, directory members, and sync status.
- 777bab6: Expose reviewed tool defaults in platform plugin permissions, organization plugin permissions, and organization security settings.

## 0.1.0-rc.156

### Minor Changes

- ae5580a: Require recent session authentication to create personal or organization service tokens or authorize an app.
  Browser sessions can renew the authentication timestamp with a password or their linked
  single sign-on provider. App sessions inherit the browser consent time and expiry ceiling.

### Patch Changes

- 7881bdf: Let super admins contain a browser kill by signing out accounts, revoking listed credentials and shares, and expiring older account embed tokens.
- 7f4b2a5: Create a browser kill exposure report with build evidence and affected credentials for super admins.
- d5ec9d5: Require recent browser authentication before applying browser kill containment.
- 78e690f: Require recent browser authentication before destructive super admin actions or revealing an initial password. Existing super admin personal tokens and Platform operations remain available for account deactivation, extension permission revocation, and dead outbox discard.
- b79665a: Require a reviewed revision grant before an extension tool can default to allow in either execution
  tier. Undeclared and ungranted requests ask for approval, including tools from existing revisions.
- 7bd5c30: Name the sandbox isolation check that failed and report only allowlisted sandbox-local values.
  Use fixed RPC failure categories for worker initialization and setup. Worker stderr stays private.
- a7bec5b: Add bilingual declarations and sensitive permission keys for tools that need to run without asking. Include those keys in the kernel revision review.
- 2441f27: Show silent tool declarations and grant status in permission reviews. Treat silent invocation grants
  as individually revocable capabilities and check plugin tool defaults against the static manifest.
- Updated dependencies [a7bec5b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.108

## 0.1.0-rc.155

### Patch Changes

- 0e52dd3: Record platform audit events (`account.token_created` and `account.token_revoked`) in the same transaction when personal access tokens are created or revoked, with token metadata (`tokenId`, `name`, `scope`, `expiresAt`) and without token plaintext or hash, and add zh/en audit action labels in the web app.
- 0e4e57d: Record the first delivery of each client build's entry to an account for browser
  kill exposure reports. Account erasure and build deletion remove these records.
- 4300dd1: Report an incomplete offline bootstrap review (listing unavailable pin names and the `capybara bootstrap review` command) in `BootstrapReviewService.atStart` instead of logging a misleading stale-preseed warning.
- ebbf689: Isolated extensions whose tools ask to run without approval register again: such a tool gets the
  default policy `ask` (logged at info) instead of refusing the plugin, and a refused registration
  logs the descriptor and rule. Isolated tool schemas may use a nullable type, exclusive bounds and
  `pattern`; the kernel validates their input like a connector tool's and never compiles a pattern.
- 94cb9fb: Report isolation degradation by replica to super admins. A queued trigger event
  can wait up to two minutes from ingestion for a worker with isolation and the
  required grant without spending its retry budget on replica-local isolation
  failures. Synchronous calls continue to return an unavailable response when
  the receiving replica cannot provide isolation.
- 43fa060: Derive a dedicated key for replica report IDs. Rotating the deployment's active
  master key changes the replica IDs shown in status reports and isolation logs.
- 21ca43e: Abort in-flight setup checks, UI callbacks, and device service event deliveries when their
  registration is withdrawn. Other registrations on the same extension can continue serving.

## 0.1.0-rc.154

### Minor Changes

- 25c0a6b: Surface invalid kernel config values that fell back to their preset or default beyond the log warning: `capybara config check` loads the config read-only and exits 1 listing each path (or when the config is invalid), and the admin overview health section (`configFallbacks`) lists this replica's fallbacks.

### Patch Changes

- 70efe6a: Isolated extensions can keep `ctx.db` from setup, as in process: the handle resolves the lane's
  database on each use inside a call and names the cause outside one. A lane that fails to start now
  logs its mode, failure and the child's start output (bounded, before any call ran).
- a9b8a54: A failed isolated lane start is logged at most once a minute per plugin, names the organization of
  an org lane, and summarizes a thrown non-Error value too. The `ctx.db` handle kept by setup is a
  Kysely instance and can be inspected or logged outside a call.
- 7ab50c7: Refresh extension grants that age out during migration or setup before exposing synchronous
  provider methods.

## 0.1.0-rc.153

### Minor Changes

- 9ef99b2: Extension admission is enforced by revision grants (extension permission model plan task 1.5a,
  part 1). An extension loads only when its exact revision (version and package digest) has a live
  grant that covers it; the legacy permission snapshot no longer admits anything. A required
  bootstrap or config-declared revision without a serving grant stops the kernel from starting
  (`BootstrapStartGateError`, naming the revisions, the batch hash and the command to run), and so
  does a required plugin whose package cannot be read. An `auto` grant does not count in the official images or with `NODE_ENV=production`: it is shown as
  needing review, is no continuity source, and a person's review (or the operator CLI) retires it and
  records the next generation. `extensionPermissions.autoApprove` also grants a required install a
  super admin moved off its pin. A replica is bound to the grant of exactly the revision it serves
  (`extension_replica_status.serving_sha512`, migration 0244), so a replica still running an older
  package of the same version never borrows a newer one's grant. Isolated deployment config schemas
  accept the `purpose` annotation. `capybara extensions approve` requires `--review-hash`.
  
  Upgrading is a one-time stop-the-world step at this milestone: review and approve the bootstrap
  batch (`capybara bootstrap review`, then `capybara bootstrap approve --review-hash <hash>`) and
  re-approve any other installed extension in the admin console before serving.
  
  A grant revoked key by key keeps those revocations through a new review; a review that would
  reopen it with every key revoked is refused with the restore command, and a bootstrap entry in
  that state is named in the start gate's `--restore` list instead of reopening unaudited. The
  operator's `--restore` of a full-access key is copied into every affected org's audit log
  (`extension.permission_keys_restored`). On an isolation host (`docker/isolation-host`) init now
  has the isolation config, so it applies the isolation profile's bootstrap preseed and readies the
  granted extensions' database logins before the serving roles start.
- f88be7d: Revocation is enforced (extension permission model plan task 1.5a, part 2a): within 5 seconds on
  every replica a revoked key is refused, its handles close and its registrations are withdrawn, a
  revoked whole grant or server full access the remaining grant cannot run without unloads the
  extension, a browser kill stops the revision's client code, and a whole-grant revocation disables
  the extension's database login. A key serves only while the revision's grant serves it: a
  capability the extension did not declare (`ctx.kv`, `ctx.lock`, `ctx.bus`, `ctx.queue`,
  `ctx.outbox` included) is refused. A config-declared extension's permission lease follows its
  exact revision's grant. The revoke result drops its `enforced` field, and the
  `REVOCATION_ENFORCEMENT` test seam is gone.
- 93f0e45: Extension placement follows the execution decision (extension permission model plan task 1.5a,
  part 2b) instead of the trust tier. A revision runs isolated when nothing forces full access, and
  in the kernel process only under a grant covering every full-access realm the host forces; a live
  grant that does not cover them leaves it pending review. A replica whose isolation supervisor
  fails does not serve a revision that runs isolated (it reports it `isolation_unavailable`, logs an
  error naming it and never loads it in the kernel process): a call that replica takes gets a clear
  unavailable error (calls are not routed to the other replicas), while the replicas whose
  supervisor is ready keep serving it. The admin console shows the extension as degraded.
  The supervisor is probed before the first placement and once per reconcile period. Each replica
  records where it placed each revision for the isolation status page. Trust admission (integrity
  and publisher proof) still refuses as before.

### Patch Changes

- e1db28e: The bootstrap pins move to the official plugins that declare their `net.privateEndpoints` alias
  (plugins commit 10aec5c6b): object-store-s3 0.1.0-rc.16 (`object-store`), anthropic 0.1.0-rc.17,
  openai 0.1.0-rc.19, openai-compatible 0.1.0-rc.20, ark 0.1.0-rc.19, bailian 0.1.0-rc.20 and
  deepseek 0.1.0-rc.18 (`llm-gateway`), jina 0.1.0-rc.14 (`web-gateway`), and device-docker
  0.1.0-rc.39 (no change); the Compose sandbox build contexts follow the commit. The Compose
  quickstart's bootstrap review preseed is regenerated. On a deployment that already approved the
  earlier pins, the batch review changes: approve it with `capybara bootstrap review` and
  `capybara bootstrap approve --review-hash <hash>`.
- 9ade029: `extensionPermissions.autoApprove` (development and tests only) now also records an `auto`
  revision grant (source and authority `auto`, audited as `extension.revision_granted` with actor
  `auto`) for each enabled install whose revision has none, full access included, and promotes it;
  required (bootstrap) installs keep being granted with their batch by the bootstrap review. A
  revision without purposes is skipped with a warning. The grant store refuses an `auto` grant in the
  official images and with `NODE_ENV=production`, in addition to the config refusal. Shadow mode: the
  legacy snapshot still decides admission.
- 644f9ce: Operator CLI permission approval enforces the platform's publisher-proof policy for official catalog revisions. If publisher evidence changes during approval, review the extension again before confirming.
- 0dc0391: Browser kill switch (extension permission model plan task 1.5b). Once revocation is enforced (plan
  task 1.5a), a revocation that takes `execution.full-access:browser` from a revision stops its
  client code:
  - the revocation's transaction writes `extension.browser_killed` (deployment audit, copied into
    each affected org) and owes the `client-kill` outbox job;
  - the job sends `event: client-kill` (`{ plugin, sha512, generation, builds }`) on the org UI
    streams of every org running the plugin and on the platform stream;
  - the shell reads and the client delivery stop serving the killed build at once;
  - the component's kernel bridge (views, actions, queries) refuses within 5 s. The serving
    instance's permission lease is checked on the grant epoch, failing closed. When it differs, the
    page's own build is checked too: the web host sends it as `x-capybara-client-build`.
  
  A page running the build fences its calls, stops the plugin and reloads once. The shell reads list
  the killed builds (`killed`), and every client set read compares the document's builds with the set.
  That covers the stream's open and reconnects, a back-forward cache restore, a refused bridge call
  and the 30 s freshness.
  - A killed build stops the same way: a missed frame, a superseded tab, a guest without a stream.
  - A build that is only no longer served (an upgrade, a switch-off) gets one "a plugin was updated"
    notice with a reload action. It is never forced, because composer drafts and unsaved forms are not
    kept across a reload.
  
  In shadow mode a kill is only logged. Code with browser full access shares the page and the
  session, so the server fence covers component calls only.
- 5b291ed: Report private endpoint grant refusals consistently through `NetDeniedError` in replicas and the CLI. Show each undeclared alias once in deployment diagnostics.
- de0b410: Require a serving revision grant for each private endpoint alias used by an extension. Apply the same check to isolated setup probes and CLI object-store requests, and withdraw a revoked alias without disabling unrelated extension capabilities.
- 07dbc11: Serve an installed extension only in organizations covered by every active revision grant.
  The startup gate refuses to start while a required plugin lacks an all-organization grant.
  Check organization access again before running a plugin tool.
- 15fff5c: Wait for extension grant confirmation before calling asynchronous provider methods, including methods
  implemented as plain functions that return a promise. Keep refusing dispatch when permission cannot
  be confirmed.
- de5c36c: Refuse direct npm/file/git and cross-marketplace imports onto marketplace-owned catalog items (`409 catalog.marketplace_item`), and enforce `installedExtensionTier` trust admission in `ExtensionAdminOps.install` (`409 extension.admission_refused`) before advancing `extension_installs`.
- c1ae450: Enforce trust-tier admission (`installedExtensionTier`) in `ExtensionAdminOps.enable` and `enableUnlessOccupied`, returning `409 extension.admission_refused` without mutating state when `installedExtensionTier` returns `"refused"`, while letting revisions awaiting approval enable as pending until approved.
- 85af07b: Keep the acknowledged permission review when a replica automatically approves a marketplace
  update during installation. Recheck the original review before recording the reviewed grant and
  its verified publisher evidence.
- 10d5989: Every extension is configured on its own page (`/admin/plugins/extensions/<name>`,
  `/plugins/extensions/<name>`), whatever plugin ships it: the plugin pages lose their 扩展 tab, and
  an old `?tab=extension` link goes on to the extension page with its query and hash. The platform
  plugin page's tabs are 组件 · 权限 · 版本 · 范围 (the new 权限 tab shows where the version runs, its
  declared permissions and each version's approval; `?tab=orgs` reads as 范围). On an extension page
  a setup guide that names a capability sits in that capability's section, after its fields, and
  every other field is in one section named 配置 on both levels (共用设置 is gone). The platform
  plugin update's result names the plugin, and the Platform tool's handoff for a revision waiting
  for consent opens the extension page.
- 9645d32: Remove the legacy extension permission snapshots. Catalog and extension administration read
  revision grants, and the admin extension view batches its grant and scope reads. The inventory
  reports actual replica placements under `placements`, with the `placement` of each revision. Stop
  all serving replicas before running the migrations for this release.
- c2b89ae: Require the reviewed per-realm full-access acknowledgement before confirming a catalog import,
  applying a platform plugin update, or approving an installed revision.
- ba78f0b: Let super admins restore selected revoked permission keys from the installed extension's permission review.
- 06a3507: Require a new extension permission review before a plugin's catalog scope can reach
  organizations beyond its revision grant.
- 34a2385: A review that would reopen a revoked grant without the full access the host forces is refused
  with the restore command, like one that carries every key, and the bootstrap approval skips such
  an entry unless `--restore` names it. A generation the restore brings back to serving is granted
  and audited as an approval (`extension.permissions_approved`) with its database login wanted
  active. A confirm whose revision a replica granted and promoted automatically meanwhile binds
  the approval it was prepared against. On an isolation host, init refuses to start with an
  isolation-host overlay from an earlier release: rerun `docker/isolation-host/setup.sh compose`.
- Updated dependencies [f88be7d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.107

## 0.1.0-rc.152

### Minor Changes

- 8b436c3: Extensions declare the `net.privateEndpoints` aliases they may use:
  `permissions.net.privateEndpoints: [{ alias, purpose: { zh, en } }]` (at most 10 aliases; the
  purpose is required). Each alias matches the new `PRIVATE_ENDPOINT_ALIAS_RE`: lower-case words of
  letters and digits joined by single hyphens, at most 63 characters. The kernel config's alias rule
  is now the same, so an alias such as `a-` or `a--b`, which has no environment form, is refused
  there too. Each alias is one sensitive, isolatable, blocking permission key
  `permissions.net.privateendpoints:<alias>` (new catalog family; `PERMISSION_CATALOG_VERSION` is 3,
  so every review hash and the Compose bootstrap preseed change), shown as sensitive in the legacy
  approval views too (its own "privateEndpoints" group, reason `private_endpoint`).
  
  The permission review route and `capybara extensions review` show, beside the review, each
  declared alias with the origin this deployment's alias of that name grants the plugin, and every
  alias that lists the plugin without its declaring it (admitted in shadow mode only). That
  deployment config is not part of the review hash. The admin overview's private endpoint list
  reports such undeclared aliases too (kind `undeclared`, never blocking yet).
  
  Shadow mode: aliases still admit the plugins they list; the enforcing cutover (plan task 1.5a)
  admits only a plugin whose revision grant holds the alias key. The manifest fixes the alias name:
  configure exactly `object-store`, `llm-gateway`, `e2b`, `telegram-api` or `web-gateway`
  (docs/deploy/upgrade.md).
  
  Upgrade notes: a kernel without this release refuses a plugin version that declares an alias, so
  upgrade the kernel before such plugins. Upgrading a plugin that is not a bootstrap plugin to the
  version that declares an alias needs a new approval even when the deployment configures no alias:
  the new key holds the upgrade until a super admin approves it.

### Patch Changes

- 2517f96: Kernel consumers of approved extension permissions (lifecycle and usage hook subscribers, declared
  device services, isolated broker grants, the client build query, the disabled-extension inbox,
  storage's plugin list and erasure's extension history) read them through one module,
  `extensions/approved-permissions.ts`, which the enforcing cutover re-implements on revision grants.
  No behavior change.
- 31fc65b: A deployment config save or an org copy save no longer fails on fields that were already missing before it, at paths it did not touch (one capability section saved while another is incomplete): the save is stored and the extension stays pending configuration, or the org needs configuration, until they are given. A new org copy may be saved without the secrets the platform holds. A save never makes a config that loads unloadable, invalid values that are sent still fail, and an org whose effective config is incomplete still gets no call. A refinement over an incomplete object is checked once the object is complete.
- 9be6b61: Withdrawing a revoked registration now aborts only its own in-flight work: the tool, hook and
  provider calls entered under the revoked key (through the instance's in-flight tracker, ending with
  `RegistrationWithdrawnError`; channel webhooks and file previewers included) and the requests of a
  revoked route, whose connection is closed and whose late result becomes 503
  `extension.unavailable`. The extension's other in-flight work keeps running. Replacing or removing
  an instance keeps its behaviour: route requests see `req.signal` abort and a handler that still
  returns has its response sent. A request whose route stops being served while its body uploads
  answers 503 without reaching the handler. The model sees `PLUGIN_WITHDRAWN_TOOL_ERROR` for an
  aborted tool call. Takes effect once revocation is enforced (plan task 1.5a).
- cd5154d: Members can connect channels to agents they own: they see every channel connection of the org
  (others' without config or secrets), change and remove only their own, and never set the unbound
  policy or webhook inbound. The org switch `channelsMemberConnect` (on by default; an API token or
  the Platform tool may only turn it off) stops new member connections.
- b885a3a: From 600 up the search on every page with tabs leads the filter row under the description, left-aligned, and the tabs stand alone on their row with the divider across the whole content column (option A, #54 acceptance; it replaces the search at the tabs row's right end). The plugins page drops its pointer to 组织设置 → 外观, and 文件预览 moves to 组织设置 → 外观 as its own section: org admins reorder and switch previewers there, members read the order. Members may now read the org's file previewer order (`GET /api/v1/orgs/:orgId/file-previewers` and the Platform `extensions.previewers` need `ui.use`); changing it stays with org admins.
- Updated dependencies [8b436c3]
  - @capybara-hq/plugin-sdk@0.1.0-rc.106

## 0.1.0-rc.151

### Minor Changes

- 36e7bb4: The super admin manages extension database logins from the admin console in split database mode.
  The extension page says "Database login not ready" with the cause and a Retry while the login keeps
  the extension off, and shows the login's state among the facts. `POST
  /api/v1/admin/extensions/:name/db-login/retry` retries the login reconcile (Platform operation
  `extensions.retry-db-login`). "Uninstall and delete data" (`POST
  /api/v1/admin/extensions/:name/delete-data`, session only, body `{ "confirm": "<name>" }`) turns
  the extension off, then uninstalls it and writes the purge confirmation in one transaction; a
  failure after the disable returns `extension.purge_incomplete` and running it again resumes. It
  never deletes a catalog plugin: while a declaration, a required install or any catalog plugin of
  any owner still ships the extension it is refused before any write (`extension.purge_blocked`,
  each plugin listed), and `GET /api/v1/admin/extensions/:name/delete-data` lists those blockers for
  the web confirmation, which links each plugin to its own delete. The Platform operation
  `extensions.delete-data` returns the same check and only opens the confirmation. The extension
  list returns `dataKept`, the uninstalled extensions whose data is kept, which the Plugins page
  lists with their own page, and `extensions.platform-get` reads their login state.
- 58b6c8f: The one-shot schema transfer becomes the conversion from one login to split roles
  (`convertToSplitRoles`, run by `capybara migrate` with `db.extensionProvisioningUrl`, a superuser,
  and `db.provisionerUrl`). In one transaction under the schema migration lock it creates each known
  extension's login or adopts the existing `cap_ext_*` role whose comment marks it, grants it to the
  provisioner `WITH ADMIN TRUE, INHERIT FALSE, SET TRUE`, revokes other roles' memberships in and
  database privileges other roles granted an adopted login, transfers plugin schemas, hands handoff tables to the provisioner, writes
  `extension_db_logins` rows with owed reconciles and records the `split` marker; a database already
  in split mode is left alone. It never reads password files. The operator provisioning path
  (`provisionExtensionRole`, `createProvisionedExtensionSchema`, `provisionExtensionHandoff`) and
  `db.extensionEffectRelayLogin` are removed. `capybara extensions db-login reconcile` (new) reconciles
  every active login one at a time; it exits 1 only when a required bootstrap extension's login is
  not ready and warns about any other (that extension stays off). Compose `init` runs it after
  `bootstrap approve`. `capybara migrate` and the reconcile need `db.provisionerUrl` in split mode.
  Split mode's preflight also refuses any database of the cluster, the Capybara one included, that
  grants `CONNECT` to PUBLIC, naming the exact `REVOKE` statements. `capybara migrate` in split mode
  leaves extensions whose login is not ready to the host. `@capybara-hq/testing` revokes PUBLIC
  `CONNECT` on the test databases it creates. The reconcile refuses (`role_attributes`) a login
  another role than the provisioner is a member of, and `db-roles.sql` no longer grants `CONNECT` to
  extension logins.
- 86da5a5: The isolated tier's PostgreSQL gate authenticates upstream for the child, so a sandboxed
  extension never holds a database password. The child proves itself to its lane's gate with a
  single-use token the kernel issues over the private RPC (`gate.token`, only during a live call);
  the gate logs in by SCRAM-SHA-256 with the login's sealed password, verifies the server's
  signature, and refuses trust, cleartext, MD5 and other methods. `initialize` and the child's
  endpoint carry no password. A promoted password reaches the gate through the
  `extension-db-login-changed` hint (open sessions finish); a refused password re-reads the current
  then the pending one once. Split mode no longer refuses isolated extensions (`isolated_auth` is
  gone).
  `startPostgresContainer({ socketDir })` initializes local socket logins with SCRAM-SHA-256, so
  the isolation-load harness's isolated arm runs again through the gate.
- b4539d0: Provisioner operations for automatic extension logins (not wired up yet): through the non-superuser
  `capybara_provisioner` (PostgreSQL 16+), the kernel can create or verify an extension's login
  (marker, restricted attributes, connection limit and role defaults re-asserted on every run, a
  client-side SCRAM verifier), its schema and the append-only handoff table the provisioner owns,
  disable a login and end its sessions, and purge a login and its data once owed handoff rows have
  settled. `db-roles.sql` now also gives the provisioner `CONNECT` with grant option (it grants
  `CONNECT` to each login it creates and revokes it on purge) and `SET` on `temp_file_limit`, which
  needs a superuser bootstrap administrator, and validates both. Reruns no longer grant `CONNECT` to
  dedicated extension logins the provisioner administers.
- f1aa334: Split database mode now provisions extension logins itself. Approving or enabling an extension
  desires its login active; disabling it or uninstalling it while keeping its data desires it
  disabled. Each change bumps the login's generation and owes the `cap-extension-db-reconcile` job
  (`extension-db-reconcile-<name>-<generation>`) in the same transaction. The worker's reconcile
  brings the login, its schema and the provisioner-owned handoff table to the current desired state
  through `capybara_provisioner`, under the extension's lock. It records the handoff table's OID and
  owner, and only then marks the login ready. The worker role therefore requires `db.provisionerUrl`
  in split mode; `api` and `gateway` never need it. An extension whose login is not ready stays off,
  with the cause in its replica status (`reason: db_login`) and in the admin view's `dbLogin`.
  `capybara extensions db-login rotate <name>` rotates a password intent first and recovers from a
  crash before the promotion. The relay claims only from the recorded handoff relation; a missing
  or replaced table raises the health alert and owes a repair. A refused password retries at most
  once per extension every 30 seconds on a replica, and when neither password works the reconcile
  re-asserts the verifier (`extension.db_login.verifier_reasserted`). Data is purged only with a
  super admin's confirmation bound to the login's generation, after the owed handoff rows settle.
  Migration `0242` adds the reconcile and handoff columns. `@capybara-hq/testing` provisions test
  logins through the provisioner and returns its URL with the split-mode config.
- 04c2143: Groundwork for automatic extension login provisioning. New config `db.mode` (`single` or `split`,
  default `single`) is read by every process and checked against the mode persisted in the database
  (`capybara.database_mode`, written by the one-shot transfer to split roles): a mismatch is refused,
  and so is going back from split to single. An existing deployment with dedicated extension logins must
  set `db.mode: split` and run its first `capybara migrate` after upgrading with
  `db.extensionProvisioningUrl`, which writes the marker. New config `db.provisionerUrl` (secret) is
  refused in single mode. Split extension logins need PostgreSQL 16 or newer: `capybara migrate`,
  `init` and serving startup refuse split mode on older servers. On PostgreSQL 16+ `db-roles.sql`
  creates `capybara_provisioner` (`CREATEROLE NOINHERIT`, its own validator, password from
  `capybara.bootstrap_provisioner_password` / `CAPYBARA_DB_PROVISIONER_PASSWORD`); on 15 it keeps
  preparing only the owner and runtime logins and refuses a provisioner. It revokes
  `CONNECT` on the database from PUBLIC with explicit grants to the Capybara roles, and gives the
  runtime login SELECT only on `capybara.database_mode`. Migration 0241
  adds `extension_db_logins` and `extension_data_purges`; `capybara secrets rewrap` also rewraps the
  sealed extension database passwords.
- 5eff441: Split database mode keeps extension passwords sealed in PostgreSQL instead of operator files.
  `db.mode: split` alone declares split mode: `db.extensionsUrl`, `db.extensionCredentialsDir` and
  the shared `capybara_extensions` login are removed (`db-roles.sql` no longer creates it or takes
  `capybara.bootstrap_extensions_password` / `CAPYBARA_DB_EXTENSIONS_PASSWORD`). Each extension
  connects as its derived `cap_ext_…` login on the host, port, database and parameters of `db.url`,
  with the password of its `ready` row in `extension_db_logins`, sealed under the master keyring and
  bound to the extension, login and revision (`capybara secrets rewrap` covers it). An extension
  without a ready row is refused with `extension.db_login_not_ready`, never another login. Pools
  follow a rotation through the `extension-db-login-changed` hint, or on `28P01` retry once with the
  current then the pending password. `@capybara-hq/testing` provisions
  test logins as sealed rows (`prepareRlsTestDb(db, inspect, { masterKey })`, `TEST_MASTER_KEY`).

## 0.1.0-rc.150

### Patch Changes

- 7c8f92c: The bootstrap pins move to the official plugins that declare a purpose for every permission, route their egress through `ctx.net` (or declare `permissions.fullAccess.rawEgress`) and carry provenance (plugins commit 77336d5; object-store-s3 0.1.0-rc.15, file-preview 0.1.0-rc.8, device-docker 0.1.0-rc.38, device-local 0.1.0-rc.25, todo 0.1.0-rc.21, the model providers, connectors and jina). The Compose quickstart's bootstrap review preseed is regenerated and now grants the whole batch on a fresh `up`. object-store-s3 0.1.0-rc.15 reaches its endpoint through `ctx.net`, so the bootstrap preflight now refuses a private object-store endpoint without an `object-store` alias (the Compose files ship it), and the CLI's object store (`capybara bootstrap`'s second pass, which stores the builtin plugins' skills) gets the kernel's guarded `ctx.net` for the platform. device-docker defaults to gVisor (`runsc`): the Compose files set `runtime: runc` (override with `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc` once gVisor is installed). See docs/deploy/upgrade.md.

## 0.1.0-rc.149

### Patch Changes

- 03fb824: Add the `capability` config UI hint: a top-level deployment field names the extension point (or
  points) whose capability reads it, so the extension page can draw one section per capability.
  `validateConfigUi` takes `{ provides }` and refuses a point the extension does not provide, and
  `fieldExtensionPoints` maps each top-level field to its points. A `plugin.json` `extension-deployment`
  setup guide may name the `capability` it sets up. `capybara-plugin pack` and `check` refuse a hint
  or guide naming a point the extension does not provide; the kernel drops such hints at load.
- 2d8badf: Record each org's directory sync state per extension (`directory_sync_state`, RLS): when a run
  started, its trigger and outcome (synced, partial, removal blocked, failed), its counts, the
  kernel's reason code and the extension's message with the org's and the platform's secret config
  values masked, the last success and the failures in a row. A crashed run's "running" lapses with
  its lock; a run that loses its lock stops and records partial with the reason `lock_lost`, and
  never overwrites a newer run's state.
  `GET /api/v1/orgs/:orgId/extensions/:extension/directory` returns `{ state }` and
  `GET /api/v1/admin/extensions/:name/directory/orgs` the orgs where the extension is enabled.
- 409027d: The admin extension view lists `provides`, the manifest's extension points in declared order.
  `GET /api/v1/admin/extensions/:name/channel-connections/summary` counts an extension's channel
  connections across orgs and lists the failing ones, those not switched off whose last error is set
  (Platform operation `extensions.platform-channel-summary`).
- 339fa5c: A caller waiting for a fresh grant epoch is answered by the fence deadline (4 s after the last
  successful read) instead of the read timeout, so a hung epoch read never holds an isolated
  admission's refusal at the 5 s revocation bound; past the deadline it is refused at once while the
  read it starts lets the next caller recover.
- Updated dependencies [03fb824]
  - @capybara-hq/plugin-sdk@0.1.0-rc.105

## 0.1.0-rc.148

### Patch Changes

- 45bdb51: Accept `permissions.fullAccess.rawEgress` in extension packages and legacy approval. The approved
  snapshot records it with its purpose as one sensitive, blocking key (`raw_egress`, its own
  "fullAccess" review group), `capybara extensions review` / `approve` print it with the purpose, and
  the execution decision forces the server realm into full access with it. `capybara-plugin pack`
  and `check` accept it with a purpose.

## 0.1.0-rc.147

### Minor Changes

- e20fb64: Isolated extension capacity is now configurable through `extensionHost.capacity`: a `preset`
  (`dev`, `standard`, `large`; `standard` keeps today's limits) with every limit overridable, and
  invalid values falling back to the preset. The isolated host exports its metrics
  (`capybara.isolation.*`: queue time, call overhead, lanes, utilization, lane starts, cold waits,
  rejections, streams, grant epoch lag) with per-org labels only for the largest orgs
  (`metrics.orgLabelMinMembers`, `metrics.orgLabelMaxOrgs`), and each replica flushes usage counters
  per org, plugin and hour into `extension_usage` every 10 s. The isolation-load harness reads its
  queue, saturation, lane start, cold-wait and rejection figures from these metrics and takes
  `--capacity`.
- ef971e9: `net.privateEndpoints`: named private destinations a super admin grants to plugins. An extension's
  `ctx.net.fetch` made outside an organization may reach an alias's exact origin, under its path
  prefix and with its methods, when the alias names the plugin. The host is still resolved, checked
  and pinned. Link-local and metadata addresses stay closed, loopback needs `allowLoopback`, and the
  isolation Engine API is never reachable. Alias requests bypass `net.httpsProxy`, and redirects are
  not followed. Organization requests keep their own allowances. A refused platform request names the
  alias variables to add. `capybara bootstrap` and a starting kernel warn (and, once object-store-s3's
  pin is its `ctx.net` build, refuse before installing) when object-store-s3's private endpoint has no
  alias. The admin health overview shows the same gap. The compose file ships the `object-store` alias
  for the bundled SeaweedFS.
  
  `configUrlFetch` (plugin SDK) no longer returns the global `fetch` for the platform's own URL: it
  routes it through `ctx.net.fetch` without `orgId`, so a `net.privateEndpoints` alias granted to the
  plugin can admit a private platform endpoint, while an org's own URL keeps its `orgId`. The plugin
  egress lint (`capybara-plugin check`) accepts `configUrlFetch(ctx.net, { url, platform, orgId })` as
  routed; a global `fetch` fallback is still reported.

### Patch Changes

- 97c0c0b: Bootstrap review and approval (extension permission model, shadow mode). `capybara bootstrap review [--print-review]` shows the permission review of every bootstrap pin and config-declared extension with its batch hash, and `capybara bootstrap approve --review-hash <hash>` exchanges the hash for the revision grants in one transaction, refusing a stale hash. A matching `bootstrap.approvedReviews` preseed (the hash binds each revision's previous approval on this deployment, so a published hash matches fresh installs; others recompute it) is applied by `bootstrap approve` and at start, audited as operator (config). The start logs a missing required approval with the hash and the command, without refusing. An extra-manifest npm pin, such as Google sign-in, runs in process under an explicit server full-access grant of its exact revision (#1371). `extensionPermissions.autoApprove` now grants with source `auto` and a startup banner. **Breaking for misconfigured deployments:** the setting is refused in the official images and with `NODE_ENV=production`, so such a deployment with `autoApprove: true` no longer starts (its configuration does not load). Fix: remove `extensionPermissions.autoApprove` (or `CAPYBARA_EXTENSION_PERMISSIONS__AUTO_APPROVE`) and approve the bootstrap batch with `capybara bootstrap approve --review-hash <hash>` from `capybara bootstrap review`. The testing package adds `grantPackageRevision` and `approveBootstrapReview`.
- eb0be64: The Compose quickstart preseeds the bootstrap review: `docker/compose.yaml` sets `bootstrap.approvedReviews` to the batch hashes a fresh deployment of the release's pins has (without and with the isolation host settings, recorded in `docker/bootstrap-preseed.json` and recomputed by `pnpm version-packages`), and init runs `capybara bootstrap approve`, so a fresh `docker compose up -d` needs no approval step. A deployment where a pinned plugin was approved at another revision has another hash: init reports it and goes on, and the start logs the hash and the command (see docs/deploy/upgrade.md). Set `CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS='[]'` to turn the preseed off. The start reports a preseed that matches nothing (a warning while something is pending or missing). The bootstrap review's previous approval falls back to the newest live grant of another revision of the plugin, so an upgraded pin never reviews like a fresh one. On an isolation host init leaves the preseed to the kernel start (`CAPYBARA_INIT_BOOTSTRAP_APPROVE=false`). The kernel exports `freshBootstrapReview` and `bootstrapPinInputs` to compute a fresh deployment's batch hash without a database.
- b8ff1ca: Device permission support may carry the current connection's project reach facts
  (`projectReach: { owner, enforces }`), and `projectReachNeedsUpdate` decides whether a device
  program must be updated for a platform or org project reach ceiling. The member permission
  preview reports such a device as unavailable with the `device-update` cause, and the web shows an
  upgrade notice.
- df905ac: Full-access audit in the affected orgs (plan task 1.4c). A full-access approval, continuity,
  revocation, retirement or browser kill is written once to the deployment audit and copied, in the
  same transaction, into each org it reaches: the grant's named orgs for a named scope, otherwise the
  orgs where the plugin is on. An org enabling an optional plugin with full access records
  `extension.full_access_enabled` in that org and in the deployment audit. An org's copy carries an
  allowlisted detail only, so no reason text, hash, publisher identity, secret, session or payload.
- c42dfe2: Wire the execution-realm decision into extension admission (plan task 1.3b, shadow mode). Isolated
  admission reads the catalog's isolated points and admits a client entry beside an isolated server
  under a browser full-access grant. Each replica computes and logs where every install would run,
  including whether its grant covers `host.no-isolation`, without refusing anything. Once the
  isolation supervisor answers a readiness probe, `host.no-isolation` is retired from live grants in
  an audited, epoch-bumping write with one writer per grant generation. A proofless official revision
  is admitted under pin-only through its human-reviewed grant (#1368).
- 8512d2c: A run's `git.fetch` audit summaries are owed through the outbox in its terminal transaction (the
  `git-fetch-audit` maintenance job) instead of written after the commit, so a crash after the run
  ends no longer loses them; a redelivered job writes no second summary.
- c598596: Before a package has a stable version, `capybara-plugin release` publishes prereleases under the
  npm dist-tag `latest` (then `next` once a stable exists), so an install without a version gets the
  newest release candidate. The device upgrade hints no longer name `@next`.
- 96f5648: Review plugin permissions by risk, require a separate acknowledgement for each full-access realm, and move extension approvals to revision-bound reviews.
- 21edf63: Re-importing a plugin right after deleting it no longer fails with 500: the re-import's relink of
  the deleted plugin's connectors and the delete's owed uninstall locked the same connector rows in
  opposite orders and deadlocked. Every writer that changes several connectors of a plugin now locks
  them in id order first.
- 7fc41c1: Remove the pre-rc.167 upgrade tails of the conversation event organization backfill: the
  migrate guard before 0219, the erasure checks for events without an organization, and the
  retention purge's join for the old event shape. Migration 0220 made `org_id` required.
  Also remove the 0210 history export script and the pre-release cleanup notes; every
  deployment is past them.
- 1c11032: An unattended run whose command review asks now records the held class on its task run
  (`review:command`, `review:write`, `review:read` in `missing_grants`). The automation page's run
  history shows it; it is never a grant: `addGrants` refuses it, and it raises no inbox attention.
- Updated dependencies [b8ff1ca]
- Updated dependencies [ef971e9]
  - @capybara-hq/plugin-sdk@0.1.0-rc.104

## 0.1.0-rc.146

### Minor Changes

- d98136d: Execution-realm and provenance primitives for permission review: the permission catalog says
  where each family runs (`PERMISSION_REALM_FIT`) and which extension points run isolated
  (`ISOLATED_EXTENSION_POINTS`); the kernel computes the execution decision (isolated, or full
  access per server, browser and device realm with its forcing keys and `host.no-isolation`),
  normalizes and classifies publisher evidence for any GitHub Actions publisher, and hashes the
  reviewed display. `capybara-plugin check` lints manifests on the shared catalog and prints where a
  plugin would run. The `config-source` and `secret-store` points leave the catalog's custodian list.
- 3cd208f: Revoking revision grant keys: the grant state and its audit change in one transaction that advances
  the grant epoch, then the replica fences locally and hints the others. Each loaded instance holds a
  permission lease on its revision grant that recomputes its decision within 5 s even when the hint is
  lost. Until the enforcing cutover the decision is computed and reported only (logs and the
  Partially revoked view); the legacy approval path keeps governing, and nothing is refused,
  withdrawn or unloaded.

### Patch Changes

- Updated dependencies [d98136d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.103

## 0.1.0-rc.145

### Patch Changes

- eeb00ef: The admin agent detail lists its connectors, pending connectors and sub-agents as compact one-line
  rows: the connector's icon (else its initial), its name linking to the connector's admin detail,
  its slug, and its state, with 停用 and 待配置 in the warn tone. The admin agent read returns each
  connector's `setup` and `icon`. ItemList plain rows take a mono `code` and a `warn` status tone.
- 1db2fa6: Official marketplace installs imported before the kernel recorded publisher proofs are no longer
  refused for good after upgrading across rc.165: a worker job verifies the npm publish and workflow
  attestations of the installed revision against the bundled trust root and recorded integrity and
  records the proof, so the revision is admitted to the trusted tier on the next convergence. A
  revision that cannot be verified stays refused with "Publisher proof missing for this revision;
  upgrade it from the official marketplace".

## 0.1.0-rc.144

### Minor Changes

- 8729ba1: Remove the unused configuration and secret-store extension points and direct provider lookup from the extension context. The kernel consumes extension points through its service APIs. Manifest dependencies control lifecycle ordering.
- 4fc9a2f: Isolated extension grants follow a deployment grant epoch instead of a 60 s TTL: a revocation
  reaches every replica within 5 s even when its bus hint is lost, and a replica that cannot read
  the epoch refuses new isolated calls. New settings `extensionHost.capacity.grantEpochMaxAgeMs`
  and `extensionHost.capacity.grantCacheEntries`; migration 0234 adds `extension_grant_epoch`.
- 79e815a: Add the revision grant store: migration 0235 creates `extension_revision_grants` (one admin
  approval per exact package revision, keyed by plugin, version and sha512) with its named org
  scope, and adds the approved and candidate revision to `extension_installs`. Shadow mode: the
  legacy permission snapshots still govern admission, and grant writes advance the grant epoch.
- 02187bb: Shadow revision approvals: each installed revision is resolved against its own revision grant and
  the enforcing start gate is computed and logged, while the legacy permission snapshots keep
  governing admission (nothing is refused). Package archives now record their sha512 at ingest, and
  a worker job backfills packages stored earlier. Promotion records a continuity grant under the
  grant store's rules.

### Patch Changes

- be0cffe: The grant epoch fences in-flight isolated grants at 4 s instead of exactly at the 5 s revocation
  bound, leaving 1 s for timer and event-loop lag under load; `extensionHost.capacity.grantEpochMaxAgeMs`
  now accepts at most 3500 ms.
- 96215d3: Page the remaining admin and org tables by number. The platform accounts, agents, connectors and
  orgs routes, the org's members, invitations, automations, trajectories, an eval set's runs, an eval
  run's results and the security page's tools take `page` and `size` (20, 50, 100) instead of
  `after` / `limit` and answer the total (counted up to 10,000); trajectories and an eval set's runs
  also take `asOf` (a snapshot that keeps pages still while rows arrive) and answer the rows newer than
  it. The admin orgs and members routes take `q` (empty or blank: no search). Pickers and name
  lookups read new compact whole lists instead: `GET /orgs/:orgId/members/directory`,
  `GET /admin/orgs/directory` and `GET /orgs/:orgId/automations/next-runs`. The pages draw pagination from 600 and infinite
  scroll below, keep the page and size in the address, and put the admin agents, connectors and
  trajectories filters in the shared filter row. DataTable no longer takes
  the load-more props: a table pages with `paging`.
- 6b86813: Run the public URL setup check on platform extension configuration pages.
- 5277601: Report extension admission refusals once per revision and diagnose missing provisioned handoffs once per outage across replicas.
  Keep one audit row when a worker replays a recorded policy denial.
- Updated dependencies [8729ba1]
- Updated dependencies [7a2ee68]
  - @capybara-hq/plugin-sdk@0.1.0-rc.102

## 0.1.0-rc.143

### Patch Changes

- 0965d02: The kernel's writers now publish account invalidation hints after their commit (a rollback
  publishes nothing): catalog requests (`requests` to the requester, the followers and the org's
  admins; a request the super admin decides also `platform-inbox`), tool approvals, personal inbox
  items, automation offers, org notices and their dismissal, and skill change requests (`inbox`),
  the org's extension, model and connector switches, catalog intent changes and settled plugin
  effects (`capabilities` to the org's members), and platform notices and their dismissal
  (`platform-inbox` to the super admins). Open `me/stream` connections refetch on them. The
  Redis-free CLI contexts publish nothing (no bus).
- 3eb9e9e: Cap each account's org UI, platform UI and conversation SSE streams independently per replica.
  The oldest stream receives a superseded close when a new stream exceeds its family's runtime
  limit. Web clients wait for the page to return to view before reopening a superseded stream.
- 94145a3: Refuse migration 0219 before applying pending SQL when conversation events need the rc.159 worker backfill.

## 0.1.0-rc.142

### Patch Changes

- 64ae8d1: New account invalidation stream `GET /api/v1/orgs/:orgId/me/stream` (SSE, any org member, a guest
  included): it forwards content-free hints (`event: hint`, `data: {"kind"}` with kind `inbox`,
  `requests`, `capabilities` or `platform-inbox`) addressed to the caller's account, its org role
  and, for a super admin, the platform. Topics come only from the authenticated account, the
  membership the kernel verified and the super admin flag. Every `runtime.sseRecheckMs` the stream
  re-checks the credential, membership, role and account status: a lost membership, a disabled
  account or a revoked session or token ends it with `event: error`, and a role change moves its
  subscriptions. New config `runtime.meStreamMaxPerAccount` (default 8, hot,
  `CAPYBARA_RUNTIME__ME_STREAM_MAX_PER_ACCOUNT`) caps an account's streams per replica; a new
  stream over the cap closes the oldest with `event: closed` (`superseded`). Nothing publishes hints
  yet; the kernel's writers and the web follow.

## 0.1.0-rc.141

### Patch Changes

- dcd9cbe: Org and admin extension views report `canonicalItemId` (the one live source plugin that owns the
  extension's tab) and `sourceItemIds`, so the Plugins surface no longer guesses an extension's plugin.
- 2485066: Give super admins the Extension tab on the platform Plugins surface: a plugin's detail holds the
  extension's deployment status, permission review and deployment configuration, and extensions
  without one plugin get their own page under Plugins. The Plugins list is a table with locked
  builtin rows and a Deployment extensions section. The platform nav has four groups (Operations,
  Access, Capabilities, Settings), `/admin/extensions` redirects permanently to `/admin/plugins`, and
  Platform operation handoffs link to the new pages.
- 827f84b: Members can ask their org admins to turn on what a picker entry needs
  (`POST /api/v1/orgs/:orgId/catalog-requests/enable`, Platform `plugins.request-enable`): the
  kernel resolves the owning switch (a plugin, an extension, a skill, agent template or connector
  template, a model or a connector), returns the pending request on a duplicate, checks the target
  again at approval and calls that switch's ordinary writer. A switch change cancels a stale
  request and tells the requester. The model, connector and component lists carry
  `requestable` and `pendingRequestId` on entries a member may ask for.
  
  Migration 0233 needs no maintenance window: it backfills the target of existing enable requests
  (idempotent) and rebuilds two small indexes on `catalog_requests` with a bounded lock wait.
  Split-role deployments run it as `capybara_owner` as usual. Its new check requires every enable request to name
  its target, so during a rolling deploy an older replica's item enable request is refused until
  that replica is replaced; upgrading with the writers stopped avoids it (acceptable before 0.1.0).

## 0.1.0-rc.140

### Patch Changes

- ccc541e: A `conversation-target@1` target can close an `external_request` it no longer needs an answer to
  with the new `external_request_closed` event (`cancelled`, `expired` or `superseded`): the kernel
  resolves the request's inbox item, refuses later answers with 409 `conversation.request_closed`,
  and the web shows the request as closed. The kernel also recognises a provider's
  `DeviceAccessError("capability_missing")` from another SDK copy by name and code.
- a76c916: Keep selective `OUTBOX_DISPATCH_FAILS` test seams scoped to matching queues so other queues in the same outbox relay pass are still delivered.
- d725c0c: The dial-in gateway drops a device's host service events (`service.event`) beyond its cap of
  events waiting for the provider, logged once per connection, instead of closing the connection:
  capybara-device keeps every unacknowledged event and sends it again, so nothing is lost.
- Updated dependencies [ccc541e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.101

## 0.1.0-rc.139

### Patch Changes

- 5d52f5d: Retire the old extension enablement column and plugin scope failure table after the rc.166 data conversion.
  Migration 0232 allows a rolling upgrade from rc.166 and guards against unconverted legacy writes.
  See the [plugin schema contract instructions](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md#plugin-schema-contract).
- cc8f2c4: Refresh official plugin and Compose pins for the supervised extension promotion.

## 0.1.0-rc.138

### Minor Changes

- b17fcaa: Run third-party extensions through a supervised Linux host with dedicated PostgreSQL sessions and bounded private RPC. Trusted bootstrap and verified official marketplace extensions continue to run in the kernel process.

### Patch Changes

- 9d4532c: Sweep abandoned extension Engine bind vaults after verifying the startup inventory, and cap live vaults and launches.
- 73a342b: Release the isolated extension runtime image and ship the private restricted Engine API proxy.
- d74f31e: Refresh isolated extension grants after catalog access changes, reuse the caller's resolved configuration, and bound sandbox cleanup retries to the supervisor lifetime.
- f02131b: Provision the kernel's durable handoff table and grants for registered extensions in disposable RLS test databases.
- 41149bb: **Maintenance window required for migration 0231.** Stop the API, worker, gateway, and any
  other kernel writers. Take and verify a full PostgreSQL dump before running migration and
  bootstrap with the new image. Split-role deployments migrate as `capybara_owner` and retain
  `capybara_runtime`, their dedicated extension logins, and enforced RLS for serving. Keep Redis
  and object storage in place. Start the new roles together after init succeeds. A rollback to
  the previous images requires restoring the pre-upgrade PostgreSQL dump. Follow the
  [plugin effect delivery upgrade procedure](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md#plugin-effect-delivery).
  
  Record plugin effect delivery by organization and generation.

## 0.1.0-rc.137

### Patch Changes

- 8d7a4ae: Page the audit logs by page number and filter them. `GET /api/v1/admin/audit` and
  `GET /api/v1/orgs/:orgId/audit` take `page`, `size` (20, 50, 100) and `asOf` (a snapshot that keeps
  pages still while events arrive) instead of `after` / `limit`, filter by `from`, `to`, `actor`,
  `action`, `q` (and `orgId` on the platform route), and answer the total (counted up to 10,000), the
  events newer than the snapshot and each target's display name. New routes list a log's actors.
  The platform and org audit pages get the filter bar and pagination, and DataTable a `paging` prop
  (pagination from 600, infinite scroll below).
- c859550: Apply the same organization visibility rules to the plugin catalog, icons, and setup guides. Check client assets and client listings against the same extension enablement query.
  
  Store organization extension switches separately from configuration. A catalog extension follows its bundle unless the organization explicitly stops it, and platform scope changes preserve that choice. The upgrade requires a maintenance window as described in the upgrade guide.
  
  Evaluate declared plugin dependencies from the selected catalog versions. A valid enabled root keeps its dependencies usable before setup effects settle.
- a82166d: Preserve pending extension handoff rows when splitting a legacy database login into dedicated roles.

## 0.1.0-rc.136

### Minor Changes

- 27fcc44: Run external conversations through `conversation-target@1` providers (local agents spec, Part 2):
  `GET …/conversation-targets` lists what serving providers offer per personal device; a first
  message with a `target` creates a conversation of kind `external` (migration 0227: `external`,
  `external_state`, `external_delivered_seq`; `agent_id` nullable) bound to a device the target lists,
  with start options checked against that device (`conversation.target_fields`) and messages limited
  to the external text limit. The kernel never runs it: `start`, `send`, `answer`, `stop` and
  `deleted` are owed through the outbox (`cap-external-calls`) and delivered in order under a
  per-conversation lock with a stall sweep; the provider mirrors through `ctx.conversations`
  (`appendExternal`, `setExternalState`, `streamExternalText`). A target's request posts a personal
  inbox item. External conversations appear in lists, groups (one per target), search, `@` mentions,
  retention and the Platform tool, with their activity taken from the reported state.

### Patch Changes

- Updated dependencies [5a1a152]
- Updated dependencies [32508f2]
  - @capybara-hq/plugin-sdk@0.1.0-rc.100

## 0.1.0-rc.135

### Patch Changes

- 2b7245e: Provision individually authenticated database logins and scoped schema ownership for extensions.
- 838306d: Migration 0226 enables and forces row-level security on kernel tables with an org ID during
  the normal upgrade, including Compose init. Stop API, worker, and gateway replicas before
  running the upgrade. A non-superuser schema owner can still serve requests with
  `db.rls=off` or `scoped`, which admit every row.
  
  For backups taken as an owner subject to RLS, use `pg_dump --enable-row-security`. A
  superuser or a role with `BYPASSRLS` and the required grants can take a full dump and
  restore data through `COPY FROM`. For a restore as a role subject to RLS, use an
  `--inserts` dump and enable row security during restore.
  
  After upgrading, configure separate database roles and set `db.rls=enforce` explicitly.
  The expected schema owner defaults to `capybara_owner` and is configurable with
  `db.rlsOwnerRole`. Enforce startup checks the serving login and the installed policies.
- de8ff1c: Refresh the official marketplace and sandbox build pins to the published Collab durable-effects
  release. Verify the exact bootstrap packages and rehearse the enforcement cutover.

## 0.1.0-rc.134

### Minor Changes

- 134b9fd: Add durable extension effects for inbox posts, triggers, and queued work. Pass a stable `idempotencyKey` and the extension database transaction to stage an effect with its domain write. Existing one-argument `ctx.triggers.emit(event)` and `ctx.inbox.post(item)` calls remain available for one release. The kernel derives a key from the validated effect and logs a deprecation warning on first use of each method by an extension instance. Update callers to pass an explicit key before the next release.

### Patch Changes

- Updated dependencies [134b9fd]
  - @capybara-hq/plugin-sdk@0.1.0-rc.99

## 0.1.0-rc.133

### Minor Changes

- 31980aa: Run host device services for platform plugins (local agents spec, Part 1): `ctx.deviceAccess`
  `ensureHostService` / `hostRequest` / `stopHostService` / `personalDevices`, admitted only for a
  declared host service of an enabled platform plugin, on the owner's own personal machine, under
  the host gate (outside-sandbox work allowed and project reach `machine` under the platform and
  org caps) and the machine owner's consent to the files digest; each new process is audited
  `device.host_service.started`. Placement is state (`device_host_services`, migration 0222): the
  stop is owed in the same transaction when the plugin is switched off or disabled, the gate
  closes, the device is deleted, the person is removed from the org or their account is disabled,
  and delivered by the `device-host-services-stop` maintenance job, again on the machine's next
  connect and by a 5-minute sweep while it stays connected. Device service events
  (`ctx.devices.serviceEvent`, `ctx.deviceAccess.onServiceEvent`, migration 0223 and the
  `cap-device-service-events` queue) are stored once per device seq and delivered in order, at
  least once, with a stall sweep. Host services are not counted for the conversation-deleted
  notice.

### Patch Changes

- 5b81d4c: Keep authenticated dial-in hello callbacks in the device organization and provide verified ownership.
  Capture extension queue scope in kernel-owned job options and ignore scope claims in job data.
  Deliver extension lifecycle hooks under the organization scope carried by their existing job payloads.
  
  Recognize the exact host-installed tenant predicate in plugin migration reviews.
- 84ae525: Pin device-local rc.20 and todo rc.17, which stage dark org-scope row policies for their tenant tables.
- 5bb1128: Exercise kernel row-level security in disposable integration databases through the split database
  identities and bind org scope at the application entry points covered by the enforced tests.
  
  Determine split-role migration ownership from the kernel schema in the current database. Before
  the schema exists, the migration preflight admits a login with database-level `CREATE`, even if
  another database on the cluster already uses `capybara_owner`. Once a split-role schema exists,
  the migration login must own it.
- dbfb9a7: Lock `devices` (`FOR KEY SHARE`), `device_service_events`, and `device_service_event_cursors` in parent-to-child order inside `ServiceEvents.markDelivered` to prevent PostgreSQL deadlocks (`40P01`) against concurrent device deletion.
- 81644ba: Apply PostgreSQL row-level security scope within a transaction. Standalone queries send their
  scope and application statements in one round trip, and conversation and event policies read the
  scope settings once per statement. Reuse a bounded set of prepared reads on scoped connections
  and group related workspace reads in read-only transactions.
  Each transaction reasserts its enforcement mode and scope after session resets. A connection
  with missing prepared statements is discarded.
- b57c7dd: Verify official plugin publisher proof at bootstrap pin review and official marketplace admission.
  Official marketplace mirrors require signed evidence by default. A super admin can choose
  audited pin-only mode when the npm mirror cannot serve attestations. Bootstrap startup uses the reviewed SHA-512 with mirrored or cached artifacts.
  The kernel requires Node 24.15 or later in the Node 24 series, or Node 26 and newer.
- Updated dependencies [354c5f2]
- Updated dependencies [f89ed4f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.98

## 0.1.0-rc.132

### Minor Changes

- 0201d75: Use the configured extension login for plugin migrations, journal reads and scoped runtime pools.
  The one-shot migrator transfers known plugin schemas to that login without rewriting their journals. Set `db.extensionPoolMax` to tune the connection limit per active extension instance.

### Patch Changes

- a999b74: Require an owning organization on every conversation event after the previous release's backfill
  finishes. Validate the conversation ownership foreign key, retire the backfill worker, and remove
  the unused connector tool declaration-policy column.

## 0.1.0-rc.131

### Minor Changes

- 67c86b1: Add opt-in monthly model token and spend budgets and an optional member run concurrency limit.
- 9b94a7a: Export kernel operational metrics over OpenTelemetry and apply a shared default request quota to authenticated principals and anonymous public API clients.
- 69ca45e: Add opt-in retention for conversations, audit records and standalone usage, and process recoverable conversation deletion through bounded purge jobs. Keep settled budget totals independent of retention.
  
  The retention migration (0217) builds indexes on `audit_events`, `model_usage` and `conversations`.
  These builds block writes to the affected tables for the duration of the build transaction.
- 9fa8212: Add default-off org purge and account erasure. Track cleanup in bounded, replay-safe batches and expose incomplete work to super admins. Preserve other tenants, shared data, and surviving org budget totals.
  
  Account receipts report mentions in surviving conversation history. A super admin can record evidence for a specific external cleanup or ownership blocker from its web receipt.

## 0.1.0-rc.130

### Minor Changes

- cab3407: Expand `conversation_events` in migration `0215` with nullable `org_id`, `conversations`
  `UNIQUE (id, org_id)`, a `NOT VALID` composite foreign key to `conversations(id, org_id)`, and the
  dark `org_scope` RLS policy (short locks only). Populate `org_id` in event append and full-run
  replay insert paths, and add the worker-only batched `EventOrgBackfillJob` maintenance job to
  backfill existing and rolling-window `NULL` rows in committed 5,000-row batches.
- c3eac84: Prepare separate PostgreSQL owner, runtime and extension logins. Support a migration-only owner URL
  and read-only migration readiness for serving and administrative commands using split roles.

### Patch Changes

- 423a15a: Remove the retired organization policy storage and its write fences. Keep the active organization
  tool and Git rules, automation settings, and connector declaration defaults.
- 762ccd5: Capture model rates and currency when recording usage. Historical reports group cost by recorded currency and show distinct token counts for unpriced and historical usage.
- 6c9dab8: Preserve the authorized organization scope across conversation stream callbacks and resolve
  idle compaction and evaluation worker scopes from their persisted runs.

## 0.1.0-rc.129

### Patch Changes

- b45719c: First-start fixes (#1226): the org settings open in the setup frame while the org is not ready
  (automations stay disabled in the settings nav with the reason); joining from an invite no longer
  reads the used invitation again (a 409 in the console); /channels/new says the platform has no
  channel plugin yet and who adds one; the setup home's model step tells the org to add its own API
  key unless the platform configured a connection (readiness reports `needsOrgConfig` per fixable
  provider); plugins, components and extensions share one on-state vocabulary; a first visit follows
  the system color scheme until the visitor picks one.
- 45b34c4: Apply organization tool policies and platform and organization ceilings for permission profiles and project reach.
- 8437e50: Pin device-local rc.19, which also fences a negotiated generation when a response frame is malformed.

## 0.1.0-rc.128

### Patch Changes

- 1c57317: A plugin version pinned in the bootstrap manifests is the super admin's consent to its permissions:
  the preinstalled plugins of a fresh deployment no longer wait in 待确认 or the platform inbox, and
  existing deployments' items of that kind clear on upgrade. A version off the pin that asks for more
  still waits for confirmation. The admin plugin list labels bootstrap installs 部署预装 / Preinstalled
  instead of 手动安装.

## 0.1.0-rc.127

### Patch Changes

- 745a78a: Pin device-local rc.18, which forwards negotiated project reach ceilings and fences a generation whose device acknowledgment is missing or mismatched.
- 2678a74: Contract the retired pre-release schema with migration 0211. Existing deployments must complete the pre-release cleanup cutover, including the verified 0210 export and a full PostgreSQL backup, before upgrading. See the pre-release cleanup release notes for the in-place upgrade and rollback sequence.

## 0.1.0-rc.126

### Patch Changes

- 40fd88a: Normalize retained conversation history before replay uses only current permission and device-path schemas. Migration 0210 removes incompatible histories and their descendants after the operator exports them. Follow the 0210 maintenance instructions in the upgrade guide before applying the migration.
- 9292dd0: An org's extension switch now starts or stops the extension only and no longer uninstalls its
  plugin. Switching on an extension whose plugin is not installed in the org is 409
  `extension.plugin_not_installed`; the Plugins page installs it. The org's Extensions and Models
  pages list only the extensions of installed plugins (plus those without a plugin path), switching
  one off asks for a plain confirmation, and the Models page links to the Plugins page when more model
  services are offered.

## 0.1.0-rc.125

### Patch Changes

- df1eca8: Count an agent's own skills toward the organization's getting-started checklist.

## 0.1.0-rc.124

### Patch Changes

- 5770323: Remove the release-candidate startup template connector reconciliation, directed event sweep replay, and sandbox tier grant handling. Keep queued connector convergence, transactional directed dispatch, and current automation grant rules.
  
  Report refused directed routing to the source plugin through the transactional `offer_declined` notice with reason `undelivered`.
- d9d7935: Allow plugins to declare localized model purpose descriptions. Serve those descriptions and
  the kernel's built-in descriptions to model settings, with a fixed introduction on both tabs.
- 88a420d: Distinguish organization model services that need configuration from failed connections and
  give each enabled service a detail page with its configuration and model catalog.
- 816eb71: Pin the preinstalled plugins to the releases with admin-facing localized descriptions
  (plugins#378), and move the marketplace and device-docker build refs to that plugins commit.
- 279c500: Scope identity and catalog queries at verified tenant boundaries and explicitly mark
  deployment-wide operations. Remove the integration scope exceptions covered by the fixes and
  make direct configuration test calls use their expected tenant or platform scope.
- a486928: Configure conversation sandboxes by default in Docker Compose and log unconfigured optional preinstalled extensions at info level.
- f03ceab: Scope automation, directory, channel and device work to its owning organization. Warn when an
  old maintenance job has no remaining owner, and remove the verified integration scope exceptions.
- 0768c21: Use verified organization scopes for public shares, OAuth callbacks, extension routes and push
  fanout. Read deployment health in platform scope and tighten the integration scope ratchet.
- 3179f31: Resolve the org for queued usage and maintenance work from persisted records. Scope orphan repair
  and direct runtime test fixtures to their verified orgs, and remove the integration scope
  exceptions covered by these changes.
- e01f219: Track optional setup progress and keep a dismissible onboarding checklist in ready workspaces.
- Updated dependencies [5770323]
- Updated dependencies [d9d7935]
- Updated dependencies [cacb766]
  - @capybara-hq/plugin-sdk@0.1.0-rc.97

## 0.1.0-rc.123

### Patch Changes

- a4bcdc0: Pin device-local rc.16, which drops the retired local device retirement proof.

## 0.1.0-rc.122

### Patch Changes

- 84628a3: Restrict organization plugin uploads to declarative packages. A super admin can import packages with server extensions or browser client code as platform plugins.
- 1d72888: Remove release-candidate sandbox retirement, cloud snapshots, and device retirement proof.
  Keep managed task recovery on exact operation references and confirmed instance destruction.
  
  Treat `device_instance_destructions` rows created before migration 0206 as unconfirmed. The 0207
  confirmation migration also leaves every existing row unconfirmed. Revocations supported only
  by those rows stay unverified and cannot settle until exact provider evidence is available.
  
  Stop automatic managed revocation retries after the delivery budget is exhausted. A dead letter
  preserves the exact revocation for operators, and affected tasks show an unknown end status with
  a prompt to check the device directly.
- 6e3f0ce: Check scope on org-owned queries in kernel integration tests. Scope session membership reads, personal tokens, org creation and selection, invitation acceptance and deployment config loading explicitly.
  
  Limit deferred queries to their observed test files, prevent additions to the temporary baseline, and report unused entries after the full main run.
  
  Carry the org scope through run, title, prompt suggestion and channel delivery jobs, background wake events, and catalog scope sync.
- b2abd56: Enforce model request policy at the provider boundary, including eval judges and replays. Eval policy hooks receive an organization-scoped request with purpose `eval`.
- d4253c8: Sweep eligible file blobs without a backfill marker, keep current share references fenced, and
  remove pre-release file, share, attachment, and org extension config compatibility.
  
  Remove the integration scope exception for the retired share cleanup handler.
- daad799: Use current device sandbox settings in configuration, stored policy, and the org settings API.
  Reject unknown startup keys through ordinary config validation and retain the validated permission
  publication barrier and transactional revocation.
  
  The database migration preserves restrictions from stored permission settings and inherited
  device allowlists before the current readers start.
- be24e4e: Remove the release-candidate permission cutover commands and their kernel entry points.
- Updated dependencies [1d72888]
- Updated dependencies [b2abd56]
  - @capybara-hq/plugin-sdk@0.1.0-rc.96

## 0.1.0-rc.121

### Patch Changes

- d516b5e: Expose each conversation's current `title` (`string | null`, generated or user-set) on
  `SubjectConversation` returned by `ctx.conversations.bySubject`, within the existing visibility
  rules.
- Updated dependencies [d516b5e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.95

## 0.1.0-rc.120

### Patch Changes

- 79c3018: Pin device-local rc.15 so an owner can verify the durable receipt for a quarantined local device.

## 0.1.0-rc.119

### Patch Changes

- 084aad8: Add owner-approved browser site actions with exact-call approvals and revocable, origin-scoped session grants.
- Updated dependencies [084aad8]
  - @capybara-hq/plugin-sdk@0.1.0-rc.94

## 0.1.0-rc.118

### Patch Changes

- deb5324: When a newly attached text file is shown as a reference, tell the model how to read it by file ID
  without a device. Existing conversation history retains its original wording.
- 17deb8e: Let super admins set per-lifetime prompt cache write prices and use them in usage estimates.
- 8aa8cb2: Let the owner of a quarantined local device check for durable proof that its earlier instance ended and recover the existing device when the machine confirms it.
- acf56b7: Show organization admins the total storage used by the org's file library and shared snapshots.
- d99b8e5: Refresh a template connector's stale tools when it is re-enabled. Keep a template switch
  on while its connector provider is unavailable and let reconciliation create the connector.
- Updated dependencies [b68a913]
  - @capybara-hq/plugin-sdk@0.1.0-rc.93

## 0.1.0-rc.117

### Patch Changes

- a32cd64: Channels: a delivery failure recorded on a connection is no longer cleared when the connection has
  held for a lease period; only the connect failures it recovered from are.
- 8f54d57: Keep extension configuration buttons from triggering the row action, and show the endpoint
  schema's field titles in the connector editor.
- 67a4c60: Devices: an instance its provider reports gone is now destroyed with confirmation, and that
  destruction recorded, before it is rebuilt (a limits recreate records its destroy too). A revoked
  background start on the old instance then settles instead of quarantining the device with
  `device.recreate_required`. A device that a retirement obligation blocks now says so in the device
  view (`retirement`), on the web ("Needs attention" with what helps) and in the Platform tool. The
  tool text of that refusal also says that attachments can still be read with Read and file_id.
- 216d868: Record the rerun point on `permission_reviewed` when a browser tool call reruns under an existing loopback port grant, so a crash before attempt 2 resumes the rerun instead of ending as `Result unknown`.
- 9480909: Show the connectors that agent templates need in the org plugin enable review and plugin detail. Show an unavailable state for built-in connector templates without a connector.
- a8604f0: Support `ctx.ui.query` for `platform.page` contributions (`POST /api/v1/admin/ui/query/:plugin/:id`) with `UiPlatformQueryArgs`.
- Updated dependencies [a8604f0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.92

## 0.1.0-rc.116

### Patch Changes

- b41536f: Deleting a plugin from the platform catalog switches off the connectors its connector templates
  made, as an uninstall does (endpoint and credentials kept). Importing the same plugin again moves
  those connectors to the new catalog item, so they show their icon and description again, and the
  new item's install switches back on the ones the delete switched off; one an org admin disabled by
  hand stays off.
- 7651f27: Channels: a connection's last error is cleared once the connection has held for a lease period, so
  a failure it recovered from (such as a network error while it first connected) no longer stays on
  its page next to "running".
- 3b6a67c: A connector named with an inline token loads its tools under tool search: request building adds the
  mention's recorded `loadedTools` to the loaded set, from that message on.
- c94a643: A message may carry `tokens` (connectors, connector resources, library files, project files,
  conversations), each marked in `text` with U+FFFC, beside the older reference fields (not both).
  The kernel resolves them as the sender before writing: each marker becomes an English placeholder
  (`[connector: Slack]`, `[resource: … from …]`, `[file: …]`, `[project file: …]`,
  `[conversation: …]`), a named connector adds a mention block (a connector of at most 20 tools
  records its tool keys, loaded from that message by steps that run with tool search), and
  `payload.inline` / `payload.connectorMentions` record them. Every file block, uploads included, is
  now preceded by a `[file: <name>]` line, which conversation bubbles never show, and a resource block
  says "from the connector". New refusals: `conversation.connector_unavailable`
  (`not_found`, `needs_config`, `not_offered`) and `connector.resource_unreadable` (`ui_template`,
  `empty`), with zh / en copy.
- 87a51b6: Breaking: the message body (send, create's `message`, first message) no longer takes
  `attachments`, `projectFiles` or `conversationRefs`; references are `tokens` only. Text may be empty
  only with a skill, or with uploads and no tokens. `GET /orgs/:orgId/connectors/resources` requires
  `connectorId` and lists that one connector's resources (the all-connectors listing is gone).
  That listing answers `{resources}` only (no `unavailable`). A message's resource refusals
  (`connector.resources_disabled`, `connector.not_found`) name the connector in `details`, and
  `conversation.project_file_unavailable` names each missing path whole. The queue takes no `@`
  resources any more (only leftover rows carry them).
- 40cf427: Run a plan-only networkBlocked pass for other refused hosts when a browser tool call creates a loopback port ask, so their notes and `network_blocked` event are kept on that attempt.
- 4ee14be: Keep the opening message (including its event block) when manually compacting an `automation_event` run.
- ecfef5f: Add `GET /api/v1/orgs/:orgId/agents/:agentId/mentionable-connectors`: the connectors the web input
  box's `@` menu offers for an agent (live, active connectors the agent has tools of, plus the
  `needs_config` ones), with the caller's credential state; it opens no connector session.
- 9ed473c: The outbound fetch error hint names the real proxy variable, `CAPYBARA_NET__HTTPS_PROXY`.
- 3702282: Pin file-preview rc.5: the file previewer paints no ground of its own before the host's `init`, so
  it no longer flashes white in the dark theme.
- 901b2ed: A connector session's `listResources` items may carry `size` (bytes). The kernel's resources
  listing takes an optional `connectorId` (one session on that connector, refusing one that is not
  active or has `read_resource` off). With `connectorId` it also hides MCP app UI templates (`ui:`
  URIs, `text/html;profile=mcp-app`) and resources of size 0.
- 588cfd2: Prompt suggestions share the prompt cache with the run again: tool definitions read back for a
  rebuilt request keep the key order they were sent with (`tool_specs.spec_text`, migration 0201;
  jsonb had reordered the input schemas, so every suggestion re-wrote the whole history), and the
  suggestion's usage event keeps the provider's per-lifetime cache write split.
- Updated dependencies [901b2ed]
  - @capybara-hq/plugin-sdk@0.1.0-rc.91

## 0.1.0-rc.115

### Patch Changes

- 0b25581: Pin bailian rc.15, deepseek rc.14 and openai-compatible rc.16: a `toolChoice: "none"` request (the
  in-context summary and the step-limit wrap-up) no longer drops the tool definitions on DashScope
  and DeepSeek, so it reads the conversation's prompt cache instead of rewriting it in full.
- 6992dd1: A `compaction` model purpose: a platform or org admin can map a cheaper summary model for
  compaction (kind `chat`); an unmapped or unusable mapping falls back to the conversation's model.
  With a compaction model, idle compaction gains a transcript mode that does not need a warm cache:
  it runs after `idleDelayMinutes` of inactivity (default 30). Cache mode keeps its timing from the
  cache and has no delay field.
  
  Data residency: with a compaction model, the conversation transcript is sent to that model's
  provider, not the conversation model's. Choose a provider the deployment may send it to.
  
  Measured transcript recall of the compaction model (idle spec quality gate, 20 seeded
  conversations): `qwen4-max` 97.1%, `qwen3.8-flash` 90.0%, `deepseek-flash` 87.5%,
  `claude-haiku-5-5` 81.3%, `deepseek-v4-pro` 80.4%, `claude-sonnet-5-5` 73.8%. OpenAI `gpt-5-nano`
  keeps only 19.6% (8/20 constraints) and is unsuitable as a compaction model.

## 0.1.0-rc.114

### Minor Changes

- 1f54362: Loopback port grants for device services. Grant records (`device_loopback_grants`) last 24 hours,
  with at most 32 live ports per service. Every ensure of a device service sends its live set. A
  grant, a revoke, the expiry pass, a deleted root conversation, a deleted device and every
  narrowing outside-sandbox ceiling refresh the running service, and a failed send is retried until
  it reaches the device.

### Patch Changes

- Updated dependencies [4e1a201]
  - @capybara-hq/plugin-sdk@0.1.0-rc.90

## 0.1.0-rc.113

### Patch Changes

- 9d1f819: A new conversation with a device project picked lists that project's skills in the `/` menu (as
  last read in one of your conversations, without asking the device), and its first message can
  invoke one; a bound conversation whose first run has not read the project yet does the same.

## 0.1.0-rc.112

### Patch Changes

- 45f62d4: A message can reference up to three of the sender's own conversations (`conversationRefs: [{id}]`
  on the send, create and first-message bodies): each is read at send time into a bounded English
  quoted block (its latest summary and the messages after it, or its last messages) logged in the
  `user_message` with `payload.conversationRefs`; refusals are `conversation.reference_unavailable`
  and `conversation.reference_self`. A partial index speeds up the latest summary lookup.
- 87d22ce: Light cards step toward the middle (layered shell rule 3): `panel` `#F9F8F5`, `panel-2` `#FBFAF8`,
  light `fail` `#C42E28`; menus, dialogs, sheets, the palette, tooltips and toasts sit on `raised`; a
  new `field` token (white in light, clear in dark) grounds inputs, selects, textareas, steppers, the
  segmented track and checkbox / radio boxes. The theme token report gains `field` and the new
  contrast and separation pairs. A theme scheme that recolours `panel` without naming `field` keeps
  clear fields (`themeSchemeFallbacks`, used by `mergeThemeSchemes` and the kernel's theme stylesheet).
- 23d3e04: `ctx.inbox.post` takes `title` and `body` as a single string or as `{ zh, en }` (like action
  labels); a bilingual text is stored as given (migration 0197) and the inbox, the push preview and
  the Platform tool's dismiss confirmation show it in the reader's language. The acceptance
  automation's prompt now states the mechanism for any directed event instead of "this work was
  assigned to you"; migration 0198 updates unedited acceptance prompts.
- b0a9f97: Log redaction no longer slows down with many secrets that share a prefix: the matcher probes one set per distinct secret length instead of scanning every secret in the prefix bucket.
- Updated dependencies [87d22ce]
- Updated dependencies [23d3e04]
  - @capybara-hq/plugin-sdk@0.1.0-rc.89

## 0.1.0-rc.111

### Patch Changes

- b217214: `POST …/conversations/first-message` now forwards `projectFiles` (checked on the device and
  logged as project file blocks, or refused with `conversation.project_file_unavailable`) and the
  request's abort signal, like `POST …/conversations`.
- 1f75908: `run.lifecycle` `offer_declined` payloads name the declined event: `eventId` (the kernel's id) and
  `dedupeKey` (the key the plugin passed to `ctx.triggers.emit`), for every reason, so a plugin can
  tell a stale decline from one for its latest event of the subject.
- Updated dependencies [1f75908]
- Updated dependencies [b43b201]
  - @capybara-hq/plugin-sdk@0.1.0-rc.88

## 0.1.0-rc.110

### Patch Changes

- bf47be9: Idle compaction: a conversation that goes quiet is compacted in the background from the prompt cache
  before the cache expires, so the next message neither waits for a compaction nor re-reads the long
  context at full price. Three settings (platform and org): `idleEnabled`, `idleMinTokensFloor` and
  `idleMinWindowRatio`; a person can opt out with a personal preference. It is on by default
  (`idleEnabled`), but it does not fire in the default config: it runs only where a model's cache
  lasts at least 30 minutes and its in-context summary is gated, which with the default
  `promptCache.longTtl: false` is no model today. Turning on the long cache tier (Sonnet, Qwen4-max)
  enables it and costs every cache write the long tier's price (Anthropic about 2× instead of 1.25× of
  input). Gating an OpenAI model waits for OpenAI credits.

## 0.1.0-rc.109

### Patch Changes

- 14e987a: Directed events and acceptance (collaboration spec §4.4): an extension's directed event (work
  assigned to a member and their agent) follows the member's acceptance rule for its source, else
  the org's `automations.directedDefault` (default `auto`). `auto` makes the member's acceptance
  automation once (subject mode, no grants, asks the member on anything outside them) and runs the
  work; `confirm` posts a work offer to the member's inbox (accept runs it, decline tells whoever
  assigned it; an offer left unanswered for seven days expires and the trigger event sweep closes
  it); `off` runs nothing. Members set their rules on `/account/automations` (`GET`/`PUT
  automations/acceptance`, Platform operations `automations.acceptance-get`/`-set`); offers are
  accepted or declined only by the member on the web (`POST automations/offers/:id/accept|decline`).
  Directed events stored before this release are dispatched again by migration 0194.
- 0a86a3c: Add personal inbox items (collaboration spec §4.9). Extensions with `permissions.inbox` post
  items for one member with `ctx.inbox.post` (title, body, a link to their own `/p/<plugin>/` pages,
  up to three buttons naming their UI actions, an expiry, an optional dedupe key) and close them with
  `ctx.inbox.resolve`. The kernel stores them in `inbox_items` (migration 0192), lists them in the
  person's inbox only, calls a button's UI action as the person who clicks
  (`POST /orgs/:orgId/inbox/items/:id/actions/:actionId`) and resolves the item, or dismisses it
  (`POST …/dismiss`, also the Platform operation `inbox.item-dismiss`). New items push under the new
  category `inbox`. A trigger event stopped at the chain depth now posts a kernel item to the owner
  of the chain's last automation. The review shows `permissions.inbox` (blocking, not sensitive),
  `capybara-plugin check` reports `perm-inbox`, and the `fake-trigger-source` fixture gains
  `ctx.inbox` and an `org.page` view with a recording UI action.
  
  `ctx.triggers.causeOf(call)` returns a handle (24 hours, bound to the call's org and run and to the
  extension; table `trigger_cause_handles`, migration 0193) that a `ctx.queue` job passes as
  `emit({ cause: { handle } })`, so a queued event keeps the call's chain depth and self-trigger
  check. The trigger event sweep no longer flushes a window the dispatcher just opened, backs off
  re-owing a lost window and gives up after a day, deletes expired handles, and deletes inbox items
  closed or past their expiry more than `inbox.retentionDays` (new platform config, default 30) ago.
  
  `ctx.agents.usableBy`, `ctx.conversations.bySubject` and `ctx.people.get / search` give pages
  read-only org facts, each behind its own permission (`permissions.agents: { read: true }`,
  `permissions.conversations: { subjects: true }`, `permissions.people: { read: true }`; blocking,
  not sensitive). `usableBy` lists the agents an active member may use; `bySubject` returns the
  metadata (state from the latest run, never content) of the live conversations of the extension's
  own subjects; `people` returns members' names and avatars (at most 200 ids per `get`, `search`
  limit 50), never email. A call needs the extension enabled in the org (`CtxReadError`
  `org_disabled`). `capybara-plugin check` reports `perm-agents`, `perm-conversations` and
  `perm-people`.
- f1a8d71: Add the observe hook `run.lifecycle` (`RunLifecyclePayload`, `RunLifecycleDeclineReason`;
  collaboration spec §4.8). The plugin named by a conversation's subject hears, durably and at least
  once, each phase of the conversation's runs: `started`, `waiting` (on a person: `waitingOn`
  `approval` or `input`), `resumed` (that wait cleared and the run continues), `finished`, `failed`
  and `aborted`; compact runs are never reported. A directed event's source plugin hears
  `offer_declined` when the work was not run, with a `reason`: `off` (the person's rule),
  `declined` (the person declined the offer), `paused` (their acceptance automation is paused),
  `expired` (the offer stayed unanswered for seven days) or `undelivered` (the kernel gave up
  routing the event). Only a plugin that declares the hook in `permissions.hooks` and is enabled in
  the org is told, checked when the change commits and again at delivery.
- Updated dependencies [0a86a3c]
- Updated dependencies [f1a8d71]
  - @capybara-hq/plugin-sdk@0.1.0-rc.87

## 0.1.0-rc.108

### Patch Changes

- 73516ef: Pin the model provider plugins that declare prompt cache support (anthropic, ark, bailian,
  deepseek, openai, openai-compatible) and the plugins marketplace commit they were released from.

## 0.1.0-rc.107

### Patch Changes

- d3e9ad6: The start loads the extensions the second bootstrap pass installed on its own replica before it
  plans template connectors and serves, instead of waiting for the `kernel.plugins.changed` message.
- 5aaf693: Media refs name a file id: `MediaSource`'s `ref` variant is `{ kind: "ref"; fileId }` (was
  `attachmentId`), checked by `validateMediaBlock` and the new `isFileId`.
  `FilePreviewConversationArgs.conversationId` is optional: it is absent for a library file previewed
  outside a conversation. The kernel logs new refs as `fileId` and reads a ref logged before the
  rename (`attachmentId`, the same id) as an alias, so old logs rebuild unchanged.
- efaf3e7: Compaction summaries reuse the prompt cache: every compaction first summarizes from the
  conversation's last request (its cached prefix) plus a summary instruction, for models that pass
  the in-context quality gate, and otherwise summarizes the transcript as before;
  `compaction_summary.method` records which path ran.
- ca30a43: Component queries for plugin pages: `POST /api/v1/orgs/:orgId/ui/query/:plugin/:id` runs a
  component's `ctx.ui.query` handler (params ≤ 16 KB, result ≤ 1 MB, 10 s timeout); component
  actions take payloads up to 64 KB and may name queries to refetch; `ctx.ui.invalidate` carries
  `queries: true`. The `fake-client-page` test fixture; `perm-ui` checks `ctx.ui.query` ids.
  
  Plugin pages in the primary navigation: the org setting `navigation.pluginPages` (per contribution
  key the section `primary` or `more`; at most 3 primary, else 400 `org_settings.nav_primary_limit`)
  through `PATCH /orgs/:orgId/settings` and the Platform operation `org-settings.update`; the
  contributions list names an `org.page` component's `nav` suggestion.
- 6332845: Full plugin pages contract: `ctx.ui.query`, the `usePluginQuery`, `usePageParams` and
  `useNavigate` hooks, `frame` / `nav` on `org.page` components, the `params` prop of `org.page`,
  new `UI_LIMITS` for queries and page params, and fake-host support in `/testing`.
  
  `@capybara-hq/plugin-client` forwards the page templates (`ListPage`, `DetailPage`, `FormPage`,
  `FormSection`, `SettingsPage`, `ActionRow`), data components (`DataTable`, `CellTitle`, `ItemList`,
  `ItemListItem`, `Markdown`, `EmptyState`, `Avatar`, `PersonName`, `FilterChip`), inputs (`Input`,
  `Textarea`, `Field`, `Tabs`, `Segmented`, `PrincipalPicker`), overlays (`Dialog`, `DangerConfirm`,
  `Sheet`, `Menu`, `Popover`) and `Board`, with behaving stand-ins in `/testing`; the web host
  prepends its scope crumbs to a forwarded template's `header.path`. The density of `Select`,
  `Input`, `Segmented` and `FilterChip` is typed as the design's own steps.
  
  The web renders full plugin pages: an `org.page` component with `frame: "page"` draws its page on
  `/p/<plugin>/<id>` without the host's DetailPage and must render exactly one forwarded template
  (dev and tests throw, production logs once); its params come from the query string (2 048 bytes),
  `useNavigate` changes them or opens another page of the plugin or a conversation, and
  `usePluginQuery` reads through the query cache, refetched on `ctx.ui.invalidate` and an action's
  `invalidate`. The host drops links in forwarded components other than same-origin paths and
  http(s) URLs. The contributions list names a component page's `frame`. The `/testing` DataTable
  stand-in draws `empty` / `noResults` and its `state`.
- 48e8860: Add the `promptCache.longTtl` setting to the platform and org settings.
- a5b4a02: Ask for the long prompt cache tier per request when `promptCache.longTtl` is on, record it in the
  model call and replay it with zero drift.
- Updated dependencies [5aaf693]
- Updated dependencies [6332845]
  - @capybara-hq/plugin-sdk@0.1.0-rc.86

## 0.1.0-rc.106

### Patch Changes

- 5937a95: Scheduled tasks are renamed to automations in the kernel, with no change in behavior. Migration
  0188 renames the tables (`automations`, `automation_runs`, `automation_grants`) and rewrites the
  stored values that name the feature. The HTTP API moves to `/api/v1/orgs/:orgId/automations`, the
  builtin tools become `AutomationCreate`, `AutomationUpdate`, `AutomationList`,
  `AutomationTargets` and `AutomationDelete`, the Platform operations `automations.*`, the error
  codes and audit actions `automation.*`, the roles `automations.use` / `automations.manage`, the
  org settings group `automations`, the push category `automations` and the inbox kind
  `automation_attention`. The kernel config group `schedules.*` becomes `automations.*`: a
  deployment that sets `CAPYBARA_SCHEDULES__*` must rename those variables to
  `CAPYBARA_AUTOMATIONS__*`, and rename the `schedules` group in its config file and in Nacos too:
  the kernel refuses to start while the old key is present. Stop old replicas before migrating
  (0188 cannot run beside them); `sched-fire` and `sched-settle` jobs already in Redis are dropped
  and the ticks they carried are lost (pending runs settle when the automation next fires; a `once`
  automation may stay pending). See the upgrade guide.
- 92469e2: Lists a device project's files for the composer (`GET …/projects/:name/files`, read roots narrowed to
  the project) and accepts `projectFiles` on a message send, logged and shown as project file blocks.
- 995fd1d: Add the event automation tables and columns (migration 0189): trigger events, event deliveries,
  one conversation per subject, the `subject` mode, and runs keyed by `trigger_key`.
  
  Serve `ctx.triggers.emit`: the kernel validates the event against the approved
  `permissions.triggers.emit`, verifies its cause (a pipeline-made tool call context of a run in the
  event's org, which sets the chain depth, or an active member), stores one `trigger_events` row per
  (org, plugin, dedupe key) and owes a `trigger-dispatch` job through the outbox. The review shows
  the declared event types as a group of their own (`permissions.triggers:<type>`, blocking, not
  sensitive). `@capybara-hq/testing` adds the `fake-trigger-source` fixture; `capybara-plugin check`
  reports `perm-triggers` when `ctx.triggers` is used without `permissions.triggers`.
  
  Dispatch and coalesce event automations: a stored event fires the org's active event automations
  on its source and type whose filter matches (filterable facts only), except the cause run's own
  owner and agent, for the owners the source's `visible()` admits. Events of one (automation,
  subject) within `automations.coalesceSeconds` become one run keyed by the first event; past
  `maxEventRunsPerSubjectPerHour` the run is skipped with `subject_rate`; past `maxEventDepth` the
  event is `depth_stopped`; a source in `eventSourcesOff` or one not serving the org leaves it
  `undelivered`. New org settings `maxEventDepth`, `coalesceSeconds`,
  `maxEventRunsPerSubjectPerHour`, `eventSourcesOff`, clamped by the kernel config caps
  `automations.maxEventDepthCap`, `coalesceSecondsCap`, `maxEventRunsPerSubjectPerHourCap`.
  
  Create and edit event automations: `trigger: { kind: "event", source, types, filter }` on the
  automations API, the Platform operations and the `AutomationCreate` tool, checked against the org's
  trigger sources (`automation.event_source_unavailable`, `automation.event_type_unknown`,
  `automation.filter_invalid`; filters use filterable facts of the selected types with a value of the
  fact's type). An event automation has no next run time and no time zone; mode `subject` needs an
  event trigger and `chat` a time one (on PATCH too). `unattendedAsk` (`fail`, `wait` or null for the
  org's default) is a field of create and update. New route `GET …/automations/event-sources` and
  Platform operation `automations.event-sources` list the sources that serve the org with their event
  declarations. Resuming a paused event automation no longer fails for lack of a next run time.
  
  Fire event automations: an event run's message carries the `automationEvent` marker (the automation,
  its run, the source and the coalesced events in order), rendered for the model as a block before the
  prompt that says the events are reported by an extension and may have been written by other people
  (at most 20 events per message: the first 5 and the latest 15, with a line counting the ones left
  out, `omittedEvents` on the marker) (new drift reason `automation_event_block`, recorded as
  `model_call.request.automationEventSeqs`). Mode `subject` keeps one conversation per subject: the
  first run creates it with `conversations.subject` and maps it in `automation_conversations` (a
  deleted or missing mapped conversation is replaced), later runs queue into it. Event runs skip the
  overlap check in every mode (`new` gets a conversation per run, `conversation` and `subject` queue
  into theirs), so no event is lost to an overlap skip. The run records `runs.trigger_event_id` (the
  last event) beside `automation_run_id`, sub-agent and wake runs inherit both, `run_started.trigger`
  is `automation_event`, and an automation's own `unattended_ask` overrides the org's default.
  Conversation views list `subject`.
  
  Event automations have no "run now" and no trial run: both are refused with the new error
  `automation.run_now_unsupported` (409), and the web hides both actions on an event automation.
  Their `expires_at` is enforced: the org's `defaultExpiryDays` applies to them too, the dispatcher
  passes an expired one over and the scan ends it (`expired`). The skip reason `not_visible` is gone
  (a subject the owner cannot see gets no delivery). The org setting `maxRunsPerHour` now counts per
  person (the runs of the owner's automations), time automations included. A sub-agent of an
  automation's own run counts as that run for the self-trigger guard (the root conversation's
  agent). A trigger source whose `events()` fails or does not answer within `tools.timeoutMs` is
  left out of the event sources and refuses an event trigger on it
  (`automation.event_source_unavailable`). New platform config `automations.eventRetentionDays`
  (default 30) and the `trigger-event-sweep` job (every five minutes): settled trigger events older
  than the retention whose deliveries all have a run are deleted with their deliveries, and a
  coalescing window whose job was lost for good gets a new one.
- 72d4c06: Add `ctx.triggers`, the `trigger-source@1` extension point and `permissions.triggers` for event triggers.
- Updated dependencies [72d4c06]
- Updated dependencies [5e7c6bb]
  - @capybara-hq/plugin-sdk@0.1.0-rc.85

## 0.1.0-rc.105

### Patch Changes

- d05a120: A connector created from a template takes its default slug even when a loaded extension has the
  same name: re-creating the Slack connector is `slack` again, not `slack_2`. Connector tools are
  `mcp__<slug>__<tool>` and extension tools `plugin__<plugin>__<tool>`, so the names never meet; an
  explicit slug already worked this way.
- 252bdfa: A manual compaction (`/compact`) now summarizes every turn before the latest one, whatever
  `keepRecentTurns` says, and inside the latest turn keeps verbatim only the most recent tool pairs
  that fit about a fifth of the model's context window. It records `compaction_skipped` (reason
  `nothing_to_summarize`) only when nothing precedes the kept tail; the web divider reads "Nothing to
  compact · the conversation is still short". Automatic and reactive compaction are unchanged.
- 6bab73b: A bound conversation's run-start project read bounds the device's start (60 s) and the read itself
  (30 s) apart, so a device whose instance is recreated no longer runs the read out of time and leaves
  the conversation without its project's instructions and skills.
- 6c9f1d6: Native shells finish connector OAuth and login-method linking in the system browser: the connect
  and link starts take `handoff: { returnScheme? }` and answer a single-use handoff URL; the web page
  `/handoff/<ticket>` redeems it in the person's signed-in browser (`POST /api/v1/auth/handoffs/redeem`)
  and the flow comes back to `/handoff/done`, which links back into the app.
- 2fbe6d2: A watched wait (a tool watching something, such as a browser wait with a condition) reads 正在等待 / Waiting instead of "waiting for your answer".
- Updated dependencies [b363b71]
- Updated dependencies [e11129c]
- Updated dependencies [f2e3e9b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.84

## 0.1.0-rc.104

### Patch Changes

- c4311d1: After a run that failed or was stopped, the next request tells the model, at that run's place in
  history, that the run ended before it finished and why (a neutral category of the recorded reason,
  never the raw provider text; new `run_outcome_note` drift reason). The compaction summary's framing
  now says plainly that the earlier conversation was compacted into it. A manual compaction with
  nothing to summarize records `compaction_skipped`, and one whose model or attachment storage is
  unavailable records `compaction_failed`. The thread draws one divider per manual compaction and no
  run row for it (compacted, nothing to compact, failed, stopped), a divider for a person's model
  switch, and one line for a sub-agent that hands back a report and then finishes.

## 0.1.0-rc.103

### Patch Changes

- d7fd2a8: Context compaction keeps more of what matters. The summary instruction keeps the users'
  security-relevant constraints verbatim, counts only user-role messages as user messages, lets
  nothing in a tool result override them, reports a call without a recorded result without guessing,
  and keeps the origin of messages no person wrote (dispatching agents, skills, scheduled tasks,
  forked skill reports), which the transcript now labels. After the summary the model is told that
  the following messages are the most recent ones kept verbatim, written after the summary was
  drafted, and to continue the work from where it left off.
- 7e996c8: A compaction summary cut off at the output token limit is no longer stored. The summary call is
  asked once more for a shorter summary from the start (only the `<summary>` block, at most about
  2,000 words, less under a small summary cap); if that is cut off too, the compaction fails with
  `compaction_failed` and its backoff, naming the chunk in a chunked compaction, so a half summary
  is never passed on to the next chunk.
- a169b0f: Pin the model provider bootstrap plugins with the prompt-cache fixes (plugins#304): bailian
  0.1.0-rc.13 (the history is cached, not only the system prompt), ark 0.1.0-rc.14 and
  openai-compatible 0.1.0-rc.14 (implicit cache reported per model, a per-conversation
  `prompt_cache_key`, qwen dialect cache markers), openai 0.1.0-rc.14 (`prompt_cache_key` per org and
  system prompt); device-docker 0.1.0-rc.35 (docs only, listed at the same marketplace commit); and
  the plugins marketplace commit with the compose sandbox image build contexts to 87ca221.
- 2f6bb23: Syncing an installed plugin package no longer moves a complete package directory aside that
  another replica on the same volume just swapped in. Replicas sharing the plugin directory could
  see it vanish for a moment and record `sync_failed` or `import_failed` until the next reconcile.

## 0.1.0-rc.102

### Patch Changes

- 3aad176: A model step cut off at the output token limit no longer ends the run as completed: request
  building tells the model right after the cut-off reply that it was truncated and an unfinished
  tool call did not run, and the run gets another step. After three truncated steps in a row the run
  ends with the new reason `max_output`; the web shows runs that ended at a limit with a warning
  instead of "Done" (#951).
- 06a0200: Pin the todo bootstrap plugin to 0.1.0-rc.15, which records the pinned card's badge (`card.badge`,
  plugins#293) so a finished process block head keeps its "待办 n/m" summary after a reload (#928), and
  device-local to 0.1.0-rc.13 (the version that commit lists), and the plugins marketplace commit with the compose sandbox image build context to ff7f845.
- 803bcc4: A `Read` under a permission profile is recorded as a read: `allow.read` inside the workspace and the
  tmp root (never `allow.workspace-write` / `allow.tmp-write`), no write finding for a git hook or a
  path outside, and credential and device-file reads state that they read.

## 0.1.0-rc.101

### Patch Changes

- 9615f3c: A streaming `Write` from a model that sends `content` before `file_path` now gets a live diff: the
  kernel guesses the file from the conversation's recent unchanged files, the row marks the path as a
  guess until the path confirms it, and a wrong guess is withdrawn at once. `Write`'s `file_path`
  description asks for the path first, and each streamed `Write` logs its input order.

## 0.1.0-rc.100

### Minor Changes

- 7238964: Watched input waits (plugins#207, browser long waits spec): an extension tool's `InputRequired`
  may carry `watch: { deadlineMs }` and its registration a watcher (`ctx.tools.register(spec,
  handler, { watch })`, `ToolWatcher`). The kernel parks the run as a question (no model turns, no
  worker held) and polls the watcher every 10 s on the new `cap-kernel-tool-watch` queue; a settle
  wakes the question (new status and card state `woken`), and `ctx.resume.outcome` tells the handler
  how the round ended (`answered` / `woken` / `expired`). `ctx.deviceAccess.request` gains
  `ifRunning` (`DeviceAccessError` `not_running`), forced for watchers, which never resume or start
  anything. New config `tools.watchConcurrency` and `tools.maxWatchedWaitsPerAccount`; a watched
  wait skipped by a message reads `WAIT_SKIPPED_TEXT`; the web draws a wait card with one end button.
  The testing package gains the `fake-watch` fixture.

### Patch Changes

- 18cce4b: A channel delivery no longer advances `last_seq` past a run's end event before the failure message
  (or the closing of a draft) that event owes has been sent: a replica that took over after a crash
  in between used to skip the message.
- 4ccde8f: Deleting a conversation now tells its device's services right away: the kernel owes a
  conversation-deleted notice in the deleting transaction and delivers it to every running extension
  service of the device (an offline device gets it once it is back; a stopped service once it runs
  again within the restore window). The SDK's device service protocol gains the notice
  (`encodeConversationDeleted`, `parseConversationDeleted`) and `DEVICE_SERVICE_RESTORE_MAX_AGE_MS`,
  the window within which a service may restore saved state. The browser plugin uses it to close a
  deleted conversation's tabs at once.
- Updated dependencies [7238964]
- Updated dependencies [4ccde8f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.83

## 0.1.0-rc.99

### Patch Changes

- 523c1fb: Builtin tool handlers take the device conversation from `rootConversationId` of the call context;
  `BuiltinCallContext.sandboxConversationId` is gone and the Platform file reference reads the root from
  the context instead of querying it.
- 77170f1: Marketplace manifest, archive and git downloads retry transient failures (a connection error or HTTP
  502 / 503 / 504, three tries with backoff) and their errors name the URL, the upstream status and, for
  a connection failure, the `net.httpsProxy` setting (core#886).
- 00a3e35: A sandboxed `Bash` result blocked at the address layer now carries one instruction about running
  outside the sandbox: the kernel's private-address network note replaces the trailing `[sandbox]`
  line when it says how to retry escalated (or why that is not possible), and the line keeps only its
  retry part when the note states just the fact; without a network note the line is unchanged.
  `Grep` and `Glob` also skip `.cache` directories while walking (a docker device's HOME is the
  workspace); a path passed explicitly is still searched.
- 47275d2: Bootstrap pins device-docker 0.1.0-rc.34 (plugins 1f142e1): an instance's egress proxy is replaced
  when its image id differs from the configured image's, so a rebuilt image under the same tag reaches
  existing instances on resume or next use.
- af68d0f: Pin the model provider bootstrap plugins that stream tool call input (anthropic 0.1.0-rc.11, openai
  0.1.0-rc.13, openai-compatible 0.1.0-rc.13, ark 0.1.0-rc.13, deepseek 0.1.0-rc.12, bailian 0.1.0-rc.12:
  `tool_call_start` / `tool_call_delta`, plugins#279), todo 0.1.0-rc.14 (pinned card, plugins#280) and the
  plugins marketplace commit with the compose sandbox image build context to 8a89f4b.
- 7dbb9b4: `ToolResult.card.badge` (pinned cards only, at most `CARD_BADGE_MAX` = 32 characters): the card's state as its view's badge, recorded on `tool_result.card` (display only). A finished process head shows the pinned summary ("Todos 3/5") after a reload from it, without reading the card's view. A running process head now times the run from `run_started` (its working time, waits for a person left out, as the status bar counts it) on the run's latest block only.
- Updated dependencies [7dbb9b4]
- Updated dependencies [e5f20e2]
  - @capybara-hq/plugin-sdk@0.1.0-rc.82

## 0.1.0-rc.98

### Minor Changes

- ba80ae7: Conversation process blocks, kernel side: `ToolInfo` gains `icon` (the step kind the web draws
  on the process rail); a tool result's card records its `placement` and Markdown `text`; channel
  connections gain `process_display` (`detailed`, `brief`, `off`; migration 0185), and a run shows
  in IM as one progress card edited in place (narration on its status line, the answer and blocking
  cards as new messages, handoffs merged after the answer), or as text edited in place on a channel
  that does not declare `features.progress`; a channel without edits gets a start message and
  throttled milestones (none in `brief`). A run that finishes with no answer after its last
  narration sends that narration as its answer. The fake-im fixture declares `features.progress`.

### Patch Changes

- ace1b2b: Streaming tool input (spec 2026-11-26): the kernel forwards a provider's `tool_call_start` /
  `tool_call_delta` as display-only `tool_start` / `tool_input` stream deltas and keeps them in the live
  draft (`tools`, capped at 512 KiB per step); every stream event re-arms the idle watchdog, so a long
  tool call no longer times out. For a builtin `Write` over a file the conversation already read
  unchanged, the kernel reads a display-only base (`tool_base`) through a new `write_base` kernel read
  that never wakes a device. Tool info returns each tool's `inputView`. `@capybara-hq/testing` gains
  `checkToolStream` in the model conformance suite; model-fake streams every tool call's input and adds
  the `streamtool:<ms>:<name>:<json>` directive.
- Updated dependencies [fbb7a13]
- Updated dependencies [9105e1e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.81

## 0.1.0-rc.97

### Patch Changes

- 6f19220: Step 3 of the runtime change for #907: `SANDBOX_RUNTIME_SOURCE.files` is the current
  `native-files.py` again (it answers `NOT_REGULAR_FILE` for a FIFO, device or other special file)
  and the staged copy is gone; `accepted` keeps the earlier helper's digest for one revision so
  device containers made from an earlier device-docker image stay available until they are
  recreated. The bootstrap manifest pins device-docker 0.1.0-rc.33 at plugins 5cb8d1f (the restaged
  image), the compose sandbox build contexts follow, and capybara-device's docker mode pins the
  sandbox image 0.1.0-rc.33.
- Updated dependencies [6f19220]
  - @capybara-hq/plugin-sdk@0.1.0-rc.80

## 0.1.0-rc.96

### Patch Changes

- bd6dd67: A `/name` skill invocation renders `${CLAUDE_SKILL_DIR}` and its files line under the conversation
  device's skills root (`renderSkillInvocation`'s new `skillsRoot`), not always `/skills`; `Skill`
  after an inline invocation copies the files without repeating the instructions (#904).
- bc6d7b1: A device provider's own `ToolError` answer is a definite outcome, not an unknown one (#903): a read
  (`readFile`, `stat`, `list`, `scan`) answered with any `ToolError`, and an effectful operation
  answered with an ordinary one (`kind: "error"`) on its first dispatch, complete their recorded
  intent with the failure and reach the model as the provider wrote them; the same identity replays
  that answer. A transport loss, an `unavailable` answer to an effectful operation and any answer to
  a reconciled effectful operation stay unknown. A background start answered with a `ToolError` is
  refused with the kernel's reason.
- Updated dependencies [bd6dd67]
- Updated dependencies [506de30]
  - @capybara-hq/plugin-sdk@0.1.0-rc.78

## 0.1.0-rc.95

### Patch Changes

- 98658ac: Pin the device-docker bootstrap plugin to 0.1.0-rc.31 (rebuilds a missing or stale egress proxy before use,
  reports and rolls its device services on new files, an empty /run no longer reads as an outdated image) and
  the plugins marketplace commit with the compose sandbox image build context to 2b69fe6 (sandbox images
  0.1.0-rc.31: ripgrep in the sandbox image, egress proxy refusals reported with their reasons).

## 0.1.0-rc.94

### Patch Changes

- 7c691af: `ctx.deviceAccess.ensureService` and `request` hand an extension the device and provider failures
  as the sandbox tools say them (an actionable `ToolError`: the provider cannot be reached, the
  machine is offline or needs an update, the outcome is unknown, ...), instead of the raw error that
  extensions could only report generically. A browser tool on a device whose provider is down now
  says what a Bash call says.
- f10820e: `Grep` and `Glob` no longer walk into `.git` or `node_modules` directories, and on a device that has
  ripgrep they also skip what `.gitignore` / `.ignore` / `.rgignore` files ignore, so searching a
  repository root finishes instead of timing out. A skipped directory is still searched when it is
  passed as `path`.
- 086129e: Login sources (which `identity-source@1` extensions the login page offers, in which order, and
  their trusted tenants) are a deployment setting read from PG (`LoginSourcesService`), no longer
  the startup keys `auth.loginSources` / `auth.trustedIdentitySources`, which are removed. The
  testing package adds `seedLoginSources(db, entries)`.
- 6984d37: Refused network hosts carry the layer that refused them end to end.
  
  - SDK: `ctx.deviceAccess.reportBlockedHosts(call, hosts)` takes `ServiceBlockedHost[]`
    (`{ host, layer }`) instead of host names, and `sandboxProxyRefusalLayer(reason)` reads the layer
    from the device sandbox proxy's refusal reason (a closed address is `address`, a host off the
    allowlist `device`).
  - Kernel: a device service's refused host gets the note of its layer: a host refused for its
    private or local address gets the address note, never a network ask or the "an organization
    admin adds it" note. A host reported twice keeps its most restrictive layer, and an IP literal is
    always `address`, so a report never makes a host grantable.
  - capybara-device: a restricted command on macOS reports the hosts its operation proxy refused
    (`network.blocked`, which the protocol 2 removal had left unwired), so a sandboxed `curl` to a
    name resolving to a private address gets the address note instead of nothing.
- 7d032f0: `extensions.platform-config` lists the extension's platform setup guides (`guides`: id and title,
  in the optional `locale`) and, when a guide exists and the deployment config is invalid or leaves a
  required field without a value, a `next` step naming `extensions.platform-guides`. An agent reading
  the config now learns that the extension ships a setup guide instead of guessing the operation.
- e0a320f: Device service rolls (an extension upgraded while its service runs), follow-ups:
  `deviceServiceFilesDigest` caches per files object, and `DEVICE_SERVICE_FILES_DIGEST_VECTOR` pins the
  digest for every implementation (capybara-device now uses the SDK's). The kernel never rolls a
  service to the files of a draining instance, of another package than the replica runs or than the
  deployment enabled, and keeps a service that answers the new roll check (`DEVICE_SERVICE_ROLL_CHECK`,
  `parseRollCheck`, `isRollCheck`) busy. A provider that keeps the old files after the start is
  refused with the cause instead of every later call being reviewed again. The
  `device.service_started` audit row says `reason` (`start` or `files_changed`), the files digest and
  what a roll replaced, and a call that finds the row of the same start writes none.
  A busy answer holds a roll onto the same files for at most an hour, and the holds apply at the
  re-check after the review too.
- Updated dependencies [70d42b5]
- Updated dependencies [6984d37]
- Updated dependencies [e0a320f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.77

## 0.1.0-rc.93

### Patch Changes

- 449d337: A device service keeps running after its extension is upgraded no longer: the provider reports the
  files a running service was started from (`DeviceServiceStatus.filesDigest`, the new
  `deviceServiceFilesDigest`), and `ctx.deviceAccess.ensureService` treats a service running other
  files like a stopped one: the start is reviewed, then the provider restarts it on the new files.
  capybara-device restarts a running service whose ensure names other files (its `filesDigest`, or
  the digest of the files sent) and reports the digest in its status. Providers that report no digest
  keep the old behaviour; device-local passes it through from its next release.
- 58a6a91: Pin the device-local bootstrap plugin to 0.1.0-rc.12 (reports the running service's files digest, so an
  extension upgrade restarts its device service; core#874) and the plugins marketplace commit with the
  compose sandbox image build context to a48ecd8.
- Updated dependencies [449d337]
  - @capybara-hq/plugin-sdk@0.1.0-rc.76

## 0.1.0-rc.92

### Patch Changes

- de210cf: Browser tabs owned per conversation, core part. `ToolCallContext.rootConversationId` gives every
  tool handler the root of its conversation tree (set by the kernel). A viewer stream on a device
  service now starts with a kernel-written viewer context message (`DeviceServiceViewerContext`,
  `encodeViewerContext`, `parseViewerContext`: the ticket's conversation and its root); a later
  `{"kind":"viewer"}` from the panel is never context. `ctx.deviceAccess.answerHandoff` takes
  `handoffConversationId` and answers a sub-agent's handoff from the root's panel, only within the
  scope conversation's tree. `@capybara-hq/testing`: `FakeDialInMachine.streamOpenGate` holds a
  `stream-open` answer for ordering tests. During a rolling upgrade, viewer tickets minted by an older
  replica are refused (a ticket lives 60 s; reopen the panel).
  The browser plugin's panel Done / Cancel needs the browser release that passes
  `handoffConversationId`; upgrade both together.
- 016a74a: Questions can be answered with buttons. `InputForm` gains `body` (longer text under a short title)
  and, on its single field, `choices` (labelled values). When that field is required and a single
  choice (a `boolean`, or a string `enum` without `multiSelect` / `allowOther`), it renders as one
  button per choice, the first primary, and pressing one answers at once. Examples are a confirm
  (完成 / 取消) and a one-value wait (结束等待). `validateInputForm` checks the rule, and the
  kernel keeps `body` and `choices` in `question_asked`. The conversation's question card shows the
  body. When the plugin tool's `InputRequired` names a panel (`open`), the card also offers an action
  that opens that panel.
- Updated dependencies [de210cf]
- Updated dependencies [016a74a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.75

## 0.1.0-rc.91

### Patch Changes

- 2c09b84: Pin the bootstrap device providers to the releases that take namespaced device service ids (core#840):
  device-docker 0.1.0-rc.30 (services as their own user, pinned read-only Chromium in the sandbox image)
  and device-local 0.1.0-rc.11 (sealed service install directory, gone at once after a machine restart),
  plus the plugins marketplace commit and the compose sandbox image build context at 44fa9a1. The kernel
  and these providers move together: deploy them in one step, together with device-e2b 0.1.0-rc.30 and
  browser 0.1.0-rc.5 where installed, and capybara-device 0.1.0-rc.37 on machines.
- e6a1fb9: A run stopped while a tool's images are being stored keeps the tool's own result: the remaining
  images are named as not stored because the run was stopped. Without an object store, a block that
  is not an image still says it is the wrong type.
- aa535be: Images in tool results reach the agent and the person. The pipeline stores every image block a
  tool returns (a browser screenshot, an MCP image) as a copy of the conversation and names it in the
  result (`file_id`); a model with vision sees it after the step's results, a model without vision is
  told it was not shown and how to read it, and an image that cannot be stored says why. The web
  shows the images as thumbnails on the call's row (opening the image viewer), and `Deliver` takes a
  `file_id` to hand such an image (or any attachment or artifact of the conversation) to the person
  without a device.
- Updated dependencies [aa535be]
  - @capybara-hq/plugin-sdk@0.1.0-rc.73

## 0.1.0-rc.90

### Patch Changes

- c245a0d: A background task's stop is durable intent. The kernel records it (`cancel-pending`, who asked) before the device is asked and gives one attempt at most 20 s; when the device's machine is offline or does not answer, the stop stays owed and the poller delivers it once the device answers. `TaskStop` and the stop button return promptly: the tool says the stop is requested, and the panel says why the recorded stop still waits ("停止已记录，等待设备执行", "等待设备响应后停止", "设备未能停止，将自动重试"; `stopWaiting` and `stopFailure` on the task view) instead of spinning. The poller delivers owed stops per device side by side, so one silent machine never delays another device's stops. On the device, an operation's private supervisor whose sandbox runtime teardown hangs (a proxied connection the remote never closes) is killed 5 s after its stop, with the command's process group, so the machine answers the stop.
- dd481a3: An owed background stop is labelled unreachable for every connectivity failure, including a request that was never sent and a restart wrapped as the cause of an unknown outcome. The device kills a late supervisor's command group only while the command may still hold processes, never after its leader was seen to end.
- e2ca2ff: A device's first tool call no longer hangs in silence until the tool's time limit:
  
  - `ToolSpec.timeoutMs`: an extension tool can declare its own time limit, from 1 s to 10 min
    (`TOOL_TIMEOUT_MIN_MS`, `TOOL_TIMEOUT_MAX_MS`). It replaces `tools.timeoutMs` for that tool and is
    cut to the new deployment setting `tools.maxTimeoutMs` (default 10 min). It is not part of the
    tool's definition fingerprint.
  - A tool call that times out while `ctx.deviceAccess.ensureService` is still starting the device,
    before the call sent anything to a device service, says that the device was still starting and
    nothing reached the target. It no longer uses the generic "may or may not have completed" text.
  - The dial-in relay adds the reconnect grace only while the machine is disconnected. A connected
    machine is given up at the deadline plus a margin (at least the device lease TTL). It fails with
    `DeviceRequestNotSentError` when the request was never taken, and with the new SDK error
    `DialInAnswerTimeoutError` (`isDialInAnswerTimeoutError`, code `device.answer_timeout`) when the
    outcome is unknown. Tools show the outcome-unknown text for it. A slow machine is never reported
    as a refused open network or a failed create. `capybara-device` now answers an expired lifecycle or operation
    request with a typed `unknown` error instead of staying silent.
  - The sandbox logs each lifecycle step (resume, create, recreate) with its duration and outcome.
    It also logs relay give-ups and aborted lease or relay waits.
  - A device service launch is reviewed by its own rule, `allow.service` ("Starts a device service
    declared by the extension, from its code directory."), instead of `allow.dev`.
- c9a563b: Device services are namespaced per extension (core#817): a device provider now receives every service
  by its id `<extension>.<name>` (`DEVICE_SERVICE_ID_RE`, `deviceServiceId`) in `ensureService`,
  `stopService`, `serviceStatus`, `serviceRequest` and `openStream`, never by the extension's bare name,
  so two extensions declaring the same service name never start, stop or reach each other's process.
  `ctx.deviceAccess` keeps the extension's own names and maps statuses back. `capybara-device` accepts
  service ids only (a machine on an older version refuses them: update it with the deployment), and the
  device service conformance starts `conformance.echo`.
- 5a8031d: Dial-in stream data can travel as binary WebSocket messages. A machine's hello offers `transport.binaryStreamData` and the kernel's `ready` agrees; from then on both sides send `stream-data` as one binary message (`encodeDialInStreamData`: tag, stream id, the raw bytes) instead of base64 inside JSON, which cuts a quarter of the bytes of every device stream (the browser live view). `capybara-device` offers it; a machine that does not offer it stays on JSON, and a `capybara-device` whose offer an older kernel refuses (4400 before `ready`) reconnects without it, so the device and the deployment can be upgraded in either order. `FakeDialInMachine` takes `binaryStreamData` to test both.
- 7a178bf: The conversation's right panel keeps an embed mounted across full mode: maximising or restoring
  the panel no longer reloads its iframe, so a panel's document and connections survive the switch,
  and a panel embed fills the panel (borderless) in both modes instead of sizing itself by `resize`.
  The embed bridge tells a `conversation.panel` embed the panel's mode: `EmbedParentMessage` gains
  `panel-mode { full }`, sent right after `init` and on every change, whoever made it (the embed's
  own ask, the close control or Esc, the host refusing full mode on a phone). A plugin tool's
  `InputRequired` may carry `open` (a `UiOpen` naming a `conversation.panel` of the same extension):
  the kernel writes it to `question_asked` after checking it, and the conversation page opens that
  panel when the question arrives.
- Updated dependencies [e2ca2ff]
- Updated dependencies [c9a563b]
- Updated dependencies [c9a563b]
- Updated dependencies [5a8031d]
- Updated dependencies [7a178bf]
  - @capybara-hq/plugin-sdk@0.1.0-rc.72

## 0.1.0-rc.89

### Patch Changes

- 04fb7d0: Pin the device-local bootstrap plugin to 0.1.0-rc.10 (a widened network applies in place, so the browser
  panel's allow restarts a running browser on the new network) and the plugins marketplace commit (with the
  compose sandbox image build context) to d03e463.

## 0.1.0-rc.88

### Patch Changes

- 7e5299a: The kernel serves a skill version's files with the visibility of `GET /skills/:id` (`skills.read`):
  `GET /skills/:id/files` lists them (`?version=`, default the current one),
  `GET /skills/:id/files/content` serves one file's bytes, checked against the manifest (409
  `skill.file_changed`; `?as=url` answers a short-lived presigned attachment URL instead, for a
  native shell's Download), and `GET /skills/:id/files/previewers` with
  `GET /skills/:id/files/previews/:plugin/:previewerId` list and render the `file-preview@1`
  previewers that take a file (never for HTML or SVG files, which show as source only). The embed
  token route also takes `{ skillId, version?, path }` for a skill file's embed previewer, and such
  a token stops verifying once the caller's current role may no longer read skills. Deliver now
  types `.sh` / `.bash` as `text/x-shellscript`, `.mjs` / `.cjs` as `text/javascript` and `.jsx` /
  `.tsx` as `text/plain` (they were `application/octet-stream`); the model sees these types only in
  new logs.
- 89099aa: `ctx.deviceAccess.addNetworkHosts` (the browser panel's allow) applies the device's new limits to
  its running instance at once, under the exclusive lease as a tool call does, instead of leaving
  them for the next tool call.
- Updated dependencies [b93ea83]
  - @capybara-hq/plugin-sdk@0.1.0-rc.71

## 0.1.0-rc.87

### Patch Changes

- 684ec6e: Pin the device-docker bootstrap plugin to 0.1.0-rc.29 and device-local to 0.1.0-rc.9 (device services and
  streams for browser use), and the plugins marketplace commit (with the compose sandbox image build context)
  to 5aaf638, the release that also carries the browser plugin 0.1.0-rc.1.

## 0.1.0-rc.86

### Patch Changes

- bace32a: `permissions.deviceAccess` is reviewed: each declared device service is a sensitive, blocking
  permission key (`permissions.deviceaccess:<service>`), so an extension declaring it, or an upgrade
  adding a service, waits for approval; the review lists the services in a "Device services" group.
  `capybara-plugin check` reports `ctx.deviceAccess` used without `permissions.deviceAccess`
  (`perm-device-access`).
- 612b262: `ctx.deviceAccess` works (browser use spec §7): an extension starts its declared device services in
  the conversation's device (a stopped service is launched only after the command review allowed the
  command as it runs, `env K=V … node <codeDir ?? stateDir>/<entry> …`: the entry in the service's
  code directory where the provider keeps code apart, the state directory as the working directory;
  the verdict is recorded with the tool call and a start is audited `device.service_started`; specs whose files or
  environment would escape the code directory or change what runs are refused), sends them requests,
  reports hosts the device's allowlist refused (an always-only network ask in the call's conversation,
  with the page's URL), mints single-use 60-second viewer tickets, adds hosts to the device allowlist
  (running services get the new limits) and answers its own tool call's handoff question. Every call
  is limited to the conversation's owner on their own personal device and to the services the
  extension declares. A `DeviceAccessError` an extension tool lets through reaches the model with its
  own message.
  `addNetworkHosts` takes exact host names only, as an approved network ask grants. A launch reviewed
  in a tool call round that then asks for input keeps its review record (and the hosts its service
  reported refused) for the call's result, which the resumed round writes.
- a66a83a: Network asks for extension service calls (browser use spec §7.1): hosts a device service reports
  refused during a tool call (the call scope) raise a network ask in the call's conversation, offering
  only "add to this device's list"; approving widens the device allowlist and runs the call again. The
  ask is recorded under the call's tool key; the web and IM cards name the agent's browser and say
  that open network mode stops the asks.
- cee3e9a: The gateway role serves the device stream viewer `GET /device/stream?ticket=`: it takes the
  single-use viewer ticket, checks its record again, holds the device for the viewer's life and pipes
  the device service's stream to the browser (close codes 4401, 4404, 4409, 1001, 1012). A local
  device's viewer that reaches another gateway replica hops once to the replica holding the machine
  (`/internal/device-stream/<ticketId>`, authenticated with an HMAC under the master key). Opens and
  closes are audited (`browser.view`, `browser.view_closed`). Stream holds move the device's last use
  when taken, and a hold ending for a lifecycle change logs at debug.
  Viewer messages over 256 KiB, or ones the device stream cannot carry, close the viewer (1009);
  sockets are pinged and a socket paused for 30 s closes (1013); viewer upgrades are limited per
  client address (`device-stream-ip`, 120 a minute).
  The web tier's upgrade proxy sends the client address as `X-Forwarded-For` on `/device/stream`
  only, so the per-address viewer limit counts each client; a valid ticket refunds its attempt.
  An open viewer checks its record again every minute and closes when the access lapsed: 4401 (the
  extension switched off, the service no longer declared, the conversation deleted or its owner
  changed), 4404 when the device's provider is off in the org.
- b6acad0: `DEVICE_SERVICE_WORKSPACE_ENV` (`CAPYBARA_SERVICE_WORKSPACE`): providers set it for every device
  service to the device's workspace root, and services confine the files they take in and let out
  (uploads, downloads) to it. `DeviceServiceStatus` gains optional `codeDir`, the directory the entry
  runs from when the provider keeps code apart from state (absent: the state directory); the kernel's
  launch review shows `node <codeDir ?? stateDir>/<entry>`, still in the state directory.
- 2fa4887: Device services and stream holds in the kernel's SandboxService: `DeviceServices` starts, requests
  and stops a device's named service process through its provider, and `holdForStream` keeps a
  running device from idle suspension while a stream to it is open. The idle sweep is refused the device's lease while a stream hold is live (a viewer that opened
  after its first look is seen under the lease). Every `ifRunning` ensure sends the provider the
  name-only spec, and a service spec may not set `OPENSSL_CONF` or `OPENSSL_ENGINES` either.
- 6ab55eb: Dial-in device streams: `ctx.dialIn.openStream` opens a credit-controlled byte stream to a machine
  straight over its socket on the gateway replica holding it (`stream-open` / `stream-data` /
  `stream-credit` / `stream-close`, never through Redis or PG); another replica throws
  `DialInStreamElsewhereError`. The holder records its internal address under
  `capk:device-holder-addr:<deviceId>` next to its lease (new config `gateway.internalUrl`, default
  `http://<hostname>:<http.port>`). `FakeDialInMachine.onStream` serves streams in tests.
- Updated dependencies [1969e4a]
- Updated dependencies [bac42c3]
- Updated dependencies [2a552bc]
- Updated dependencies [b6acad0]
- Updated dependencies [6034178]
  - @capybara-hq/plugin-sdk@0.1.0-rc.70

## 0.1.0-rc.85

### Patch Changes

- d5aa819: Editing a template connector's endpoint now treats a change to any editable field but `headers` as
  a new destination (not only `url`): OAuth tokens and members' own credentials are cleared, and so is
  an OAuth client registered there (`dcr`) or whose endpoints MCP discovery found at the old url (the
  connector turns `needs_config` until an org admin saves the client again). A manual client with
  fixed endpoints and the org's static credential stay. The `connector.updated` audit names what was
  cleared (`credentialsCleared`). Connecting a connector without its OAuth client now says that an
  organization admin must configure it. The fake connector fixture's endpoint takes an optional
  `apiUrl`.
- caf9873: Connectors can be created without listing their tools (`ConnectorsService.createDeferredIn`, for
  installs, scope syncs and upgrades): the row is written with no outbound call and the tool list
  follows through the outbox (`connector-tools-list` on the new `cap-connector-tools` queue, shown on
  the health overview). A `needs_config` connector gets the job when an org admin saves its missing
  input (its first OAuth client can now be saved on the connector), a personal one on a member's first
  credential; whoever writes the first snapshot (the job, a refresh, the drift scan) applies the
  template's default policies. A dcr connector created without a client registers it on the first
  connect, once across replicas. A connector the kernel creates has no creator (`created_by` nullable,
  shown as System on the admin pages). Agents get no tools from a `needs_config` connector, and the git gateway tells a member
  that an org admin must configure the connector instead of asking them to reconnect.
- aa5b99c: Connectors report a derived setup state (`setup: "ready" | "needs_config"`): a connector whose auth
  needs org input (an OAuth client or an org credential) that is absent is `needs_config`, and it is
  never called: credentials refuse it before any token is read or presented, on tool calls, prompts
  and resources, drift checks, refresh and the git gateway.
- 02f1b38: A platform plugin update creates the connectors of the templates it turns on (added ones, and ones
  no longer shipped off) in every org where the plugin is on and no connector from the template
  exists, inside the update's transaction and without an outbound call (builtin plugins excepted).
  A template whose connector plugin is not on in an org is deferred there: the update owes the org's
  template connector ensure, which creates it once the plugin is on. Its preview lists them per org
  (`connectorOrgs[].created` with display name and starting setup state, `connectorOrgs[].deferred`;
  `needsConfig` is gone) and names the orgs where the scope sync will try to install the plugin
  (`scopeInstalls`, `failing` with the last failure); all are part of `diffHash`. A template update that clears credentials and leaves a connector ready lists its tools
  again through the outbox.
- cd792a5: Installing, enabling and the scope sync of a plugin ask for no connector input: every connector
  template on in the org becomes a connector without an outbound call (its tool list follows through
  the outbox), one that needs an org credential or OAuth client waits as `needs_config` until an org
  admin configures it, a personal static one is ready for members to connect. The install and switch
  bodies no longer take `connectors`, `POST …/catalog/:itemId/connectors` and the Platform operation
  `plugins.configure-connectors` are gone, `plugins.install` asks for no secrets, and
  `plugins.set-enabled` switches on plugins with templates. The scope sync installs plugins with
  templates in every org; a plugin's own `needs_config` state comes only from an invalid effective
  extension config. An install's connectors take the first free name and slug, so an org connector
  of the same slug no longer blocks it. The import review gains each connector template's icon and
  the connectors each agent template needs.
- ff6aeb8: A connector template's setup guide read without a target (`setup.read`, the pending setup list)
  links an org admin to the 配置 of the org's connector made from that template (its credentials
  tab), else to the connectors page, instead of the removed install-with-input page.
- 33d0490: The connector templates on in an org that the org never had a connector from (none live or
  deleted, none recorded on an install) now get their connector without input. This happens after an
  install commits and after an org switches an extension on (a `template-connectors-ensure` job on
  the new queue `cap-template-connectors`, retried while the connector extension is not loaded on
  the replica yet), when the scope sync adds a plugin's dependencies, and once at the first start
  after this release (under `lock:bootstrap`, skipped by a replica that does not get it, marked done
  in `deployment_settings`); a five-minute sweep (`template-connectors-sweep`, once per tick across
  replicas) catches what none of these re-trigger, such as a kind loaded after the queued ensure gave
  up or an always-on connector extension. A connector an admin deleted is never made again. During a rolling
  upgrade, replicas of the previous version neither owe nor consume these jobs: the startup pass of
  the first upgraded replica covers what was waiting, and jobs owed meanwhile wait in the outbox until
  an upgraded worker takes them. The first start after this release runs that reconciliation pass inside
  the start sequence, before the replica reports ready: on a large deployment (many orgs with
  installed plugins that have connector templates) that first start takes longer. The health overview lists the new queue ("Template connectors" /
  连接器模板补建). The dual-replica harness takes `beforeStart` to seed the fresh database before the
  replicas start.

## 0.1.0-rc.84

### Patch Changes

- 6730339: A `source: "git"` bootstrap entry installed from the offline directory now records the tree oid of
  its verified files, as a git read does. Its plugin no longer shows "same version, content changed"
  after a commit elsewhere in the marketplace repository.
- 18b24bc: Remove the transition compatibility for plugins packed before core#720. The deprecated no-op
  `orgAccess` / `OrgAccess` exports are gone. `defineExtension` now throws on `config.org`, the
  plugin.json reader refuses `extension.manifest.config.org` and `extension.configSchemas.org`, and
  the kernel no longer drops `config.org` from a stored reviewed section. Repack a plugin built before
  core#720 (or install its current release) before upgrading.
- Updated dependencies [18b24bc]
  - @capybara-hq/plugin-sdk@0.1.0-rc.69

## 0.1.0-rc.83

### Patch Changes

- 0591382: A manual directory sync that cannot read the extension's state for the org (a transient failure
  such as a database error) now answers 503 `directory.unavailable` instead of 400
  `extension.config_invalid`; real configuration problems keep their 4xx (`extension.needs_config`,
  `directory.not_configured`). The skip reason of a scheduled sync is renamed from `config_invalid`
  to `state_unreadable`.
- c3475c6: The Platform tool's new `extensions.set-enabled` switches an extension that is not a catalog
  plugin's (config-declared, or brought by several plugins) on or off in an org. The Extensions page
  and Model services switch an extension that needs config on, then let the org configure it.

## 0.1.0-rc.82

### Patch Changes

- 2a87cde: Bootstrap plugins are pinned to the plugins release built on the unified plugin config (core#720):
  every pinned extension is repacked without the removed `config.org` list, model providers and
  web tools read org-overridable fields per call, and `marketplace.commit` plus the compose sandbox
  build contexts move to plugins `1abf9e6`.
- f0e1138: Pin the device-docker bootstrap plugin to 0.1.0-rc.28 and the plugins marketplace commit (with the compose
  sandbox image build context) to 727f62b, the release that carries device-e2b's read-only `appliedNetwork`.
- Updated dependencies [20e9817]
  - @capybara-hq/plugin-sdk@0.1.0-rc.68

## 0.1.0-rc.81

### Minor Changes

- 43eb3a1: RLS phase 2 (issue #115): the kernel carries an org scope from its entry points (org guard, super
  admin routes, extension routes, jobs, cron ticks, run claims, channel and dial-in events, the start
  sequence, CLI commands) and, with the new `db.rls` config (`off` by default, `scoped`, `enforce`),
  sets it on every PostgreSQL connection. No behaviour change while `db.rls` is `off`.
- c7b4dcf: RLS phase 3 (issue #115): migration 0182 creates `capybara.rls_admits` and one row level security
  policy per kernel table with an `org_id` column, truly dark: no table enables RLS yet (a later
  migration does), so nothing changes for any database role. With `db.rls: enforce` the kernel logs
  an error at start while RLS is not enabled on the tables or its role is a superuser or has
  BYPASSRLS, since PostgreSQL filters nothing then.

### Patch Changes

- 76f58f0: A background Bash start the kernel sent but could not confirm (a transport loss) no longer shows as
  failed in the thread while the kernel reconciles it. Its result keeps the same error text for the
  model and adds the display-only `launch_unconfirmed` view; the background tasks list gains
  `starting`, and reconciling a start announces `changed: background`. The row reads "正在确认是否已启动"
  / "Confirming whether it started" until the task is confirmed running or ends, and becomes a
  failed row only when the launch is given up, revoked or refused (#790).
- af84f8c: A provider whose `update` cannot honor the fence token (E2B) no longer leaves the instance wider than
  the kernel's record until the limits change again (#766). The SDK adds the optional
  `DeviceProvider.appliedNetwork(h, signal)`: the network the instance enforces now, as the provider's
  backend reports it. Under the exclusive lease, on a resumed instance, a running one the use holds
  exclusively, and a new instance of a provider whose limits are fixed at its file system, the kernel
  compares it with the recorded limits; a wider network (the open public network over a list, or a host
  the record does not cover), an unknown one or a failed read applies the desired limits again through
  `update` with the holder's token. Equal or narrower changes nothing.
- 3efbc4b: RLS (issue #115): queries marked deployment-wide run in the platform scope (`asPlatform`), and
  `check:org-filter` requires that and an RLS policy for every org-scoped table. No behaviour change
  while `db.rls` is `off`.
- Updated dependencies [af84f8c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.67

## 0.1.0-rc.80

### Patch Changes

- 36738ec: A background start's reference names the provider's own instance generation (device-local's bound
  machine generation), so the kernel no longer compares it with its own generation: it matches the
  ref by operation id and handle id and pins the task to the generation it recorded. Every
  background Bash on a device-local device was left unconfirmed ("its start was not confirmed; it is
  being reconciled") and never settled; scheduled recovery now acknowledges those starts. A start
  stopped before it was confirmed now ends `stopped` once the provider acknowledges its operation
  revoke, instead of running until its retention expires (#765).
- ab71de9: The plugin enable wizard opens on a 选择连接器 / "Choose connectors" step when the plugin has more
  than one connector template or a default-off one: every template with its icon, name, description
  and a mark saying what its step needs (nothing, an OAuth client, an address, a credential). Default-on
  templates start checked, default-off ones unchecked, one the org already has a connector for is kept
  (locked on); only checked templates get a step and a connector. The org install body
  (`PUT …/catalog/:itemId/switch` inputs, `POST …/catalog/:itemId/install`) takes `templatesOn`: the
  template ids to switch on with the install; the plugin's other templates are switched off in the org
  (audited `component.org_switched`) and stay available on /connectors. Unknown, disabled or not offered
  ids are refused (`validation_failed` at `templatesOn`); absent keeps the templates on in the org now.
  The Platform operation `plugins.install` takes `templatesOn` too. The design `CheckList` row takes an
  optional `mark` (a 24 px mark tile before the name).
- Updated dependencies [36738ec]
  - @capybara-hq/plugin-sdk@0.1.0-rc.66

## 0.1.0-rc.79

### Patch Changes

- b22a19d: Connector template descriptions in zh and en: component lists, the install wizard's templates
  (`OrgCatalogTemplate`) and the import review (`PluginReviewTemplate`) carry `descriptionZh` next to
  `description` (null when the template has one text). Connectors made from a platform template return that template's description
  (`templateDescription`, `templateDescriptionZh`; its current version, under the same visibility
  gate as its icon; null for a custom connector). A connector may also carry its own description
  (`description`, migration 0181 `connectors.description`, plain text up to 1024 characters): org
  admins set it in the create body or by PATCH (null or blank clears it; audited in
  `connector.updated`), and the Platform operations `connectors.create` / `connectors.update` take it
  too. The web shows the own description, else the template's in the page language, on the connector
  cards of /connectors and at the top of the connector's detail page; the add-connector wizard and the
  connector's 设置 tab edit it (the template's text as the placeholder). Template cards, the admin
  template page, the plugin page and the install wizard pick the text for the page language too.
- efdeb87: Rename the deployment config key `marketplaces.allowPrivateHosts` to `net.allowPrivateHosts`
  (environment variable `CAPYBARA_NET__ALLOW_PRIVATE_HOSTS`, was
  `CAPYBARA_MARKETPLACES__ALLOW_PRIVATE_HOSTS`). It is the one list of internal hosts for every
  outbound request the kernel resolves itself (marketplace, archive and git downloads, npm registry
  downloads, OAuth discovery, registration and token requests, git identity), so it now sits next to
  `net.httpsProxy` and `net.noProxy`. Refusal hints and the web's download error name the new key.
  A config file that still sets `marketplaces.allowPrivateHosts` fails startup as an unknown key:
  move the list to `net.allowPrivateHosts`.
- 2b2b48c: Kernel queries on tables with an `org_id` column now filter by it wherever the org is known (about
  270 queries), and a schedule approval card no longer shows the name of another org's channel
  connection when the tool input names its id (#115).
- Updated dependencies [b22a19d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.65

## 0.1.0-rc.78

### Patch Changes

- ff74e46: The bootstrap step retries each npm package download (registry lookup and tarball) up to three
  times with backoff when it fails transiently (a dropped connection, a timeout, HTTP 408 / 429 /
  5xx), never on a 404 or a package that differs from its pin; the final error still names the
  plugin. Docker Compose upgrades now run `docker compose run --rm init` before `docker compose up
  -d`, so a failing migration or bootstrap no longer takes the serving containers down.
- c0dc748: `openai-compatible` is an optional bootstrap preinstall, no longer required: only `object-store-s3`,
  `skills-core` and `file-preview` are fixed in every org. On an existing deployment the
  demoted plugin keeps scope `all`: the bootstrap owes its scope sync, which installs it in every org
  that has not switched it off, so it stays on there.
- 8bdbb9b: Device provider lifecycle calls carry a fence token (device update fencing design, #748). The SDK
  adds `DeviceFence` and `StaleFenceError` (with `isStaleFenceError`): `update` and `create` get the
  device's fencing generation as the calling holder last committed it, `destroy` and `destroyByName`
  get it too (`null` when the kernel holds no device lease). A provider that keeps per-instance state
  stores the highest token next to it and refuses a lower one, so a replica whose lease ended while
  its call was in flight can no longer apply an older network list. The kernel records the target of
  an `update` before sending it (`instance_limits.pending`), so the next exclusive holder applies the
  desired limits again even when the record of what succeeded already matches them; it handles
  `StaleFenceError` as a lost lease and never recreates for it; and a failed record write after an
  `updated` answer no longer falls into the recreate branch (it used to let a stale holder destroy the
  instance a newer holder was using).
- c55f359: The kernel drops the org-only extension config: an org's config of an extension is its copy of the
  overridable deployment fields. `PUT /orgs/:orgId/extensions/:extension` takes `{ enabled, force,
  confirm }` only, the org extension view loses `config`, `secrets` and `orgConfigSchema`
  (`configurable` now means "has an overridable field", `needsConfig` comes from the effective config
  alone), the install body loses `extensionConfig`, `extension.no_org_config` and the
  `extensions.set-org-config` operation are gone, and point providers, directory sync, web tools and
  setup checks get the org's effective config only. Deployment fields are org-overridable by default
  (`platformOnly` marks the rest). The testing fixtures move their org fields into `deployment`
  (fake-web's `token`, fake-im's `directoryUrl`) and mark the fixtures of points without org config
  platform-only. `plugins.set-enabled` switches a plugin on whose
  extension still needs the org's config (as the web does) and says so in `configNeeded`. A
  `platformOnly` mark below a top-level key (a hand-made package) makes that whole key platform-only,
  and a pipe or transform deployment root is read through to its input object.
  
  A config field's meta is merged across its default / optional / nullable / prefault / catch /
  readonly wrappers, and `secret` counts on any of them: a mark on a wrapper
  (`platformOnly(secret(x).optional())`) no longer hides the secret below it, which made the load
  fail as an unreachable secret.
- 1ae08aa: Load installed plugins packed before core#720 again: the reviewed static manifest stored with
  their install record still lists `config.org`, which the module's manifest no longer has, so every
  such plugin was refused with `manifest_mismatch`. The legacy list is dropped before the comparison.
  With the SDK's temporary `orgAccess` no-op and `defineExtension` dropping `config.org` (same
  release), modules such as deepseek, jina, ark, bailian, lark and slack import and load again; their
  org-only fields reach no permission set or view. Removed in core#720 plan Task 17.
- 2c45b54: An approval asked by a member's own tool policy no longer fails to record (`approval_requested`
  now takes `policy: "member"`). The web's API types now match the kernel routes they call
  (checked by `check:web-api-parity`): plugins with themes, an org's upload awaiting confirmation,
  migration-warning permissions, network grant refusals and skipped questions are typed and labeled,
  the account avatar upload no longer sends a field the route refuses, and an agent avatar of another
  image type is refused before the upload.
- Updated dependencies [8bdbb9b]
- Updated dependencies [5d3e31b]
- Updated dependencies [03fa6f6]
- Updated dependencies [94ed9ef]
  - @capybara-hq/plugin-sdk@0.1.0-rc.64

## 0.1.0-rc.77

### Patch Changes

- 4e207e4: The bootstrap step now moves the platform version of a pinned plugin with an extension along with
  its extension: once the extension runs the raised pin, a platform version that came from the
  bootstrap and is lower is applied through the platform plugin update, so the plugin's skills,
  connector templates, themes and org installs follow it. A platform version the super admin moved to
  is kept, a disabled plugin is left for the super admin, and a platform an earlier run left behind
  is caught up.
- b4c0d80: `Skill` on a project skill whose recorded root makes no clean absolute SKILL.md path now names that
  cause instead of claiming the path is outside what the device can read in sandbox mode.
- Updated dependencies [95d479c]
- Updated dependencies [608a3b4]
  - @capybara-hq/plugin-sdk@0.1.0-rc.62

## 0.1.0-rc.76

### Patch Changes

- c6d4a02: The bootstrap step now raises a pinned plugin without an extension (a theme, skills or connector
  templates) like one with an extension: when its platform version came from the bootstrap and is
  lower than the pin, the pinned version is imported and applied through the platform plugin update
  (`upgraded`). A version the super admin moved to (another source or a higher version) is kept, and
  the run reports the version actually in place instead of the pin.
- 99a2c5b: Deleting a device whose provider plugin is no longer installed no longer retries forever: the
  instance is marked abandoned (migration 0180), its provider-side names are kept on the row and in
  a `device.instance_abandoned` platform audit event, and the destroy job finishes.
- e71a6c5: A device report's limit value is text now: `DeviceReportLimit.value` is `DeviceText`
  (`{ en, zh? }`, at most 60 characters per language, checked by `parseDeviceReport`) instead of a
  string, so a provider can translate words in it; a string value no longer passes. Migration 0179
  turns the string values of stored reports into `{ en }`, and the device page shows each value in
  the UI language.
- 8e9fe85: Org readiness agrees with the agent form: the model step is ready only when the org has a chat
  model an agent can pick (the same cached lists and time limit as the agent form's model list).
  Providers that are on but give no model make the new state `no_models`, with each provider and
  why (its list failed, with the error kind such as `auth`, or it has no chat model on in the org).
  The setup checklist names the provider and the problem and links to `/admin/models` or
  `/settings/models`; the agent form says the configured model services list no usable model
  instead of asking to install a provider.
- 7cbe0e2: The kernel's legacy sandbox route is gone: `SandboxService.withSandbox`, the protocol-2 held
  provider, the builtin tools' legacy entry and `device_paths` writer, and the
  `PERMISSION_CONTEXT_ACTIVATION` test seam with every dormant branch behind it. Every use of the
  instance through the sandbox service's use entry is an operation invocation, a trusted preparation
  or a kernel read. Production already took only
  these routes, so nothing changes for a deployment; `device_paths` events already in logs still
  render and replay as before.
- Updated dependencies [e71a6c5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.61

## 0.1.0-rc.75

### Minor Changes

- ef9ac57: Desktop and native shells no longer manage local devices (maintainer decision 2026-11-23): local
  devices are connected only with `capybara-device`. The SDK drops the shell capability `device@2`
  (`SHELL_CAPABILITY_KEYS.device`, `DeviceCapabilityV2`, `ThisMachineConnection`, `DeviceRunningOp`,
  `DeviceCeilingRequest`, `KeepAwakeMode`, `DeviceConnection`) and the setup-guide directive
  `::shell-action` (`SetupGuideShellAction`, `SetupGuideShellActionLine`, the `shell-action` block,
  `SetupGuidePlaceInfo.shellActions`, `SETUP_GUIDE_LIMITS.shellActions`); a leftover
  `::shell-action` line is now plain text. `GET /api/v1/meta` no longer reports
  `features.localDevices` (`protocols.device` stays). The web drops the 本机 block on the device
  page, the 本机 mark in the device list and picker, and the 连接本机 button in 新建设备.

### Patch Changes

- d68c9fc: Device reports can say how to change a device's limits: `DeviceReport.changeHint` (`{ en, zh? }`,
  in the provider's words). The device page shows it under the limits, and the kernel appends it to
  the refusals that cite the report (an escalated call the device does not allow now, a network the
  device side keeps on the allowlist). A provider's permission support may name who keeps a closed
  crossing closed (`limitedBy: { outsideSandbox?: "owner", openPublic?: "owner" }`): the kernel then
  names the owner of the machine the device runs on instead of the provider.
- Updated dependencies [d68c9fc]
- Updated dependencies [21c1852]
- Updated dependencies [0eb3412]
- Updated dependencies [d649c6b]
- Updated dependencies [ef9ac57]
  - @capybara-hq/plugin-sdk@0.1.0-rc.60

## 0.1.0-rc.74

### Minor Changes

- 6aa42a6: Setup guides: a `connector-template` guide names one or more templates (`templates: string[]`,
  replacing `template`; a template still has at most one guide), so one guide can serve several
  templates of a plugin. `{{templateId}}` / `{{templateName}}` render the template the guide is shown
  for: the target connector's, the new `templateId` query parameter of the guide routes, or the
  guide's only template (else unresolved with reason `no_template`). The `extension-deployment`
  place now offers `{{signInCallbackUrl}}` (`<publicUrl>/api/v1/auth/sso/<plugin>/callback`), built
  from the same path constant as the SSO flow's redirect URI. `capybara-plugin pack` / `check` refuse a guide naming
  a scanned template the plugin lacks.

### Patch Changes

- a448d91: Bootstrap contract (migration 0178): a recorded run counts as done only while the latest completed
  run has the same extra-manifest part, so an extra manifest added back after its removal runs again
  and restores `required` / `builtin` (#534). A run records itself as started before its first write
  (`bootstrap_run_started`, with its extra entries), so a process without
  `CAPYBARA_BOOTSTRAP__EXTRA_MANIFEST` is refused from the first pass of an npm-only extra manifest on
  (#533). `BootstrapService.isDone` takes the manifest instead of its sha256.
- d837927: `capybara-plugin bootstrap --write` pins git entries whose tree is a Claude Code plugin or a
  skills-only directory: the version is read by the kernel's `readBootstrapGitPlugin` (newly
  exported), the reader the bootstrap import identifies the tree with: `.capybara-plugin/plugin.json`,
  else `.claude-plugin/plugin.json`, else the entry's own version (#535). A tree that is another
  plugin than the entry names is reported as `bootstrap-extra-path`.
- Updated dependencies [a284fac]
- Updated dependencies [6aa42a6]
- Updated dependencies [f99d11c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.59

## 0.1.0-rc.73

### Patch Changes

- 87ddef5: The device sign-in token response now names the device (`deviceName`, null when it has none) and
  the organization (`orgName`), so `capybara-device status` can show them.
- Updated dependencies [5d2b9f3]
- Updated dependencies [271d6d9]
  - @capybara-hq/plugin-sdk@0.1.0-rc.57

## 0.1.0-rc.72

### Patch Changes

- d0e209d: `GET /api/v1/meta` reports `features.localDevices` only while a dial-in provider speaking
  `capybara-device/<major>` (device-local) is loaded, and takes `protocols.device` from that
  provider's declared `permissions.dialIn.protocol`.

## 0.1.0-rc.71

### Minor Changes

- 9318195: `ctx.dialIn.capacity(deviceId)`: the negotiated `maxFrameBytes` of the machine's current
  connection (the value the kernel sent in `ready`: the smaller of the machine's announced cap and
  `devices.dialIn.maxFrameBytes`), or null when no machine holds the device. Read from the holder's
  Redis record under its lease, so any replica answers; only for the calling provider's own devices.
- d5d295f: `DialInHandler` callbacks name the machine and the connection: `onHello`, `onFrame` and `onClose`
  get a last argument `DialInConnectionInfo` (`{ machineId, connectionId }`): the authenticated
  machine's id and the connection id the kernel sends in `ready`. A `replaced` close carries the old
  machine's id, so a provider can tell a replaced machine from its successor.

### Patch Changes

- Updated dependencies [9318195]
- Updated dependencies [d5d295f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.56

## 0.1.0-rc.70

### Patch Changes

- 5f10f47: The org admin pages (settings members, tokens, schedules and audit, extensions, trajectories, evals)
  use the responsive compact rows, and join the responsive visual matrix.
  
  The conversation list counts its matches only when asked (`withTotal=true`, first page), so the
  compact drawer's 30 s poll no longer pays for the count.
  
  DataTable columns can be `compactOnly`: drawn only in the compact grouped rows, never in the wide
  table.
- Updated dependencies [a938c37]
  - @capybara-hq/plugin-sdk@0.1.0-rc.55

## 0.1.0-rc.69

### Minor Changes

- f761d8f: `bootstrap.json` entries that are optional preinstalls (neither `required` nor `builtin`) accept
  `scope: "all"`: the catalog item is created on in every org and an org admin may switch it off.
  The scope is read only at the first import.
- 5bef1fd: Local device semantics leave the kernel: the kernel-internal `@local` provider, its machine
  reports, owner reports, instance bindings and boot history are gone; the kernel knows only
  generic dial-in devices (a provider implementing `DeviceProvider.dialIn` and declaring
  `permissions.dialIn`), and the `device-local` plugin takes local devices over. Until it is
  installed, a deployment has no local device provider. Local devices registered before the upgrade stay
  bound to the removed `@local` provider and are unavailable (`device.unavailable`; their files stay
  on the machine); their owners delete them on the devices page and connect the machine again with a
  `capybara-device` that signs in to the `device-local` provider. Migration 0177 drops `device_machines`'
  `features`, `local_policy`, `owner_report`, `pending_policy_ops`, `home`, `roots`, `mode` and
  `session_isolation`, the tables `device_machine_boots` and `device_instance_bindings`, and
  `devices.source`; a machine credential is accepted for any device a machine signed in to, and the
  connection's provider check decides the rest. The error codes `device.policy_refused`,
  `device.policy_unsupported` and `device.owner_report_stale` are removed. The dial-in config moves from
  `devices.local.*` to `devices.dialIn.*` (`CAPYBARA_DEVICES__LOCAL__*` becomes
  `CAPYBARA_DEVICES__DIAL_IN__*`); rename any value you set.
  
  The SDK's `device-protocol` subpath drops the protocol 4 surface: `LEGACY_DEVICE_PROTOCOL_VERSION`,
  `LegacyDeviceHello`, `LegacyDeviceFrame`, `parseLegacyDeviceFrame`, `KernelReq`, `KernelCancel`,
  `DeviceRes`, the policy op types and constants (`LegacyDevicePolicyArgs`,
  `LegacyDevicePolicyResult`, `LegacyDevicePolicyStatus`, `DevicePolicyStatusArgs`,
  `DevicePolicyOpReport`, `DevicePolicyOpOutcome`, `isPolicyOpId`, `POLICY_ADD_REFUSED`,
  `MAX_POLICY_OP_ID_LENGTH`, `MAX_RECENT_POLICY_OPS`) and the `policyOp` / `policyOpId` features;
  `DeviceOp` no longer lists `policy` / `policyStatus`.

### Patch Changes

- c69c0f0: The device protocol frames (`parseDeviceFrame`, `DeviceFrame`, `DeviceHello`, ...) move from the
  package root to the subpath `@capybara-hq/plugin-sdk/device-protocol`. The `list` / `scan` bounds
  of the `device-provider@1` contract stay at the root: `MAX_DEVICE_LIST_ENTRIES` now lives with the
  scan bounds in the device-provider module (one definition, which the protocol subpath imports), so
  providers built against the previous SDK still load.
- 6265634: Dial-in channel contract: `permissions.dialIn = { protocol }` for a `device-provider@1` extension,
  `DialInHandler` (`DeviceProvider.dialIn`), `ctx.dialIn` (`DialInChannel`), `ctx.devices`
  (`DevicesCtx`), the frame envelope (`DialInMachineFrame`, `DialInKernelFrame`,
  `parseDialInMachineFrame`, `DIAL_IN_PROTOCOL_RE`), `DeviceOfflineError`, and
  `DeviceRequestNotSentError` moved from the kernel into the SDK.
- 76b2320: The device sign-in chooses a dial-in provider: `POST /api/v1/device/authorize` takes the program's
  `protocol`, `GET /api/v1/device/providers?orgId&userCode` lists the dial-in providers on in the org
  that speak it (each with the person's devices of it), and `POST /api/v1/device/confirm` takes
  `provider` (`device.provider_unavailable` unless it is on in the org and speaks the code's
  protocol). A connection whose device was deleted closes as "the device was deleted" at its
  periodic credential re-check too.
- b449aa8: The device projects routes answer `device.offline` (503) again when a dial-in device's machine
  is not connected, instead of `device.projects_unavailable`.
- b8588c5: Responsive system, phase 1: the member pages (schedules, the account tables, skill detail) draw
  compact grouped rows below 600, and every action a row offers is reachable on its detail page.
  Conversation rows carry their agent and the list an exact total (kernel API and web). Dialogs keep
  their state across the 600 boundary, and every compact CSS block uses the ClassForms query.
- Updated dependencies [f761d8f]
- Updated dependencies [d1d0861]
- Updated dependencies [c69c0f0]
- Updated dependencies [6265634]
- Updated dependencies [5bef1fd]
- Updated dependencies [ee9ae2a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.54

## 0.1.0-rc.68

### Patch Changes

- 1834986: An `oauth_code` auth preset may set `authorizationParams`, extra query parameters of the
  authorize request (Google's `access_type: "offline"` and `prompt: "consent"`, Slack's `team`):
  at most 10, lowercase names, plain printable values, never a secret. The kernel appends them after
  its own parameters on every connect and reconnect, never on a token request. Names the kernel owns
  or that would change the callback or the token exchange (`OAUTH_RESERVED_AUTHORIZATION_PARAMS`)
  are refused there and in the query of a manual `authorizationUrl`. A template update that changes
  only `authorizationParams` keeps members' connections. A member whose access token dies without a
  refresh token is now asked to reconnect instead of told the authorization server is unavailable.
  `startFakeOAuthServer` records the form parameter names of each token request (`paramNames`).
- Updated dependencies [1834986]
  - @capybara-hq/plugin-sdk@0.1.0-rc.52

## 0.1.0-rc.67

### Minor Changes

- 718eb52: Add the setup guide place `device-connection` (member audience; variables `publicUrl`, `orgId`,
  `orgName`, `pluginName`) and the `::shell-action connect-this-machine <label>` directive, so device
  provider plugins can ship connection guides. Rendered guides carry a `shell-action` block; at most 4
  per document, allowed only in this place. The kernel serves these guides to org members
  (`agents.use`). `capybara-plugin guide` prints shell actions.
- c49d70e: Add the platform setting `devices.defaultProvider` (config field, `CAPYBARA_DEVICES__DEFAULT_PROVIDER`,
  and the admin setting `devicesDefaultProvider`) naming the device provider that makes a person's
  default device, with an org override `deviceDefaultProvider` (accepted only for a provider that is on
  in the org, else `org.device_provider_not_available`).
- f4c2ae8: Rename the `sandbox@2` extension point to `device-provider@1`, a multi-provider point: several
  device providers can be loaded side by side. `SANDBOX_EXTENSION_POINT` becomes
  `DEVICE_PROVIDER_EXTENSION_POINT` and `SandboxProvider` becomes `DeviceProvider`. The
  `sandbox-docker` bootstrap pin is removed.
- 42e4ae0: `device-provider@1` providers now declare `networkAllowlist: true` and implement
  `report(device, signal)`, which answers a `DeviceReport` (revision, description, home, limits,
  reset; checked by `parseDeviceReport`). A provider can refuse a project directory with
  `ProjectPathRefusedError`. The kernel refuses to load a provider that lacks any required member.
  The kernel stores each device's report (`devices.report`, migration 0175), refreshed after its
  instance is created or resumed; request paths read the stored copy.
- 78fe943: An operation scope's filesystem is now `{ kind: "scoped", projectRoot, writeRoots }`: the scope
  names the project root (null in free mode) and the roots the operation may write, and no longer
  carries read roots; what a sandboxed operation may read is the device provider's rule. The scope
  parser refuses a `readRoots` key. Device protocol goes to 5 (`DEVICE_PROTOCOL_VERSION`), and a
  protocol 4 program is refused with 426 ("Update capybara-device"). `capybara-device` derives its
  read roots from the write roots, the project root (the workspace in free mode) and its skills root;
  an approved read outside the project is not conveyed to a local device for now. The permission
  conformance suite sends the fixture root as the project root.

### Patch Changes

- 2c28141: An org's default theme can now shape the agent avatar choices: it may hide built-in presets and add presets of its own. The kernel lists them in `GET /orgs/:orgId/themes` (`avatars`), accepts a theme preset key on create and update (stored pinned to the theme version, `agent.avatar_unavailable` when the org does not offer it), and draws the random default from the visible choices. `AvatarPicker` gains `hidden` and `extra`, and the web create form, template flow and basics section follow the org's choices.
- Updated dependencies [718eb52]
- Updated dependencies [f4c2ae8]
- Updated dependencies [42e4ae0]
- Updated dependencies [78fe943]
  - @capybara-hq/plugin-sdk@0.1.0-rc.51

## 0.1.0-rc.66

### Minor Changes

- 19d5e1a: The product name people see follows `platform.name` (unset: Capybara) everywhere, not only in the
  document title and the web app manifest (issue #452).
  
  - Kernel: the IM bot's bind and web-hint phrases, the OAuth dynamic client registration name, the
    session user agent of desktop and mobile sign-ins, the `<name>:` prefix on git gateway messages,
    the platform overview the model reads, and the attribution defaults
    (`Co-Authored-By: <name> <noreply@capybarahq.com>`; the pull-request line links the upstream
    project only under the default name). The official marketplace is now named "Official
    marketplace", and messages that named the software in passing say "the platform".
  - Web: every message that named the product takes the platform name from the public meta,
    including the sign-in, binding, invitation and app consent pages. Pages that cannot
    read the kernel (the root error page, a starting kernel) say the built-in name. `check:i18n`
    rejects the literal "Capybara" in web messages (`i18n-product-name`).
  - Design: `Brand` gains `productName`, the `alt` of a theme's logo mark (else the wordmark, else
    "Logo"). The built-in `CAPYBARA` wordmark stays beside the pixel capybara whatever the name.

### Patch Changes

- 9c46c28: Stopping a conversation's run (and an offboarding run stop) no longer misses a run that suspends
  for an approval or input at the same moment: after the stop marker is set, a run found `waiting`
  is ended directly, so it never stays waiting with the stop lost.
- 8ef62d6: The Platform tool's `domain` input is an enum of the registered domain ids, and its description says
  writes may need approval depending on the conversation's permission profile.
- 4f3c400: The command review and the tool review (Approve for me) read the person's recent messages in
  conversation order again: they were passed newest first to a prompt that says oldest first, so the
  review model took the person's latest message for their earliest and a tight budget dropped the
  newest one. A person who changed their mind ("now enable it") was refused on their older request.
- bfb0fc0: An identity source can refuse an account on purpose: the SDK adds `IdentitySourceRefused` and
  `isIdentitySourceRefused`, and a login refused that way returns to the sign-in page with
  `sso.account_not_allowed` ("This account is not allowed to sign in on this platform…") instead of a
  generic provider error. The plugin's message is only logged.
- f32b8a2: Themes: the public asset route serves a theme's illustration, app icons and avatar files (only the
  files the stored definition names), the catalog import stores them, and `ThemeRef` (theme listing,
  platform default) carries `logo.illustrationUrl`, `logo.appIconUrl`, `logo.appIconMaskableUrl`,
  `decoration` and `background` (the merged `bg` of each scheme the theme defines) (#451).
- Updated dependencies [bfb0fc0]
- Updated dependencies [ada3723]
  - @capybara-hq/plugin-sdk@0.1.0-rc.50

## 0.1.0-rc.65

### Patch Changes

- 8f70749: Every unsupported permission availability carries its cause (a runtime report and a missing preview had none, which crashed the new conversation's mode menu into a 503 page); the desktop band's hairline is drawn only while the rail is shown.
- 10923f5: In ToolSearch mode, a call to a tool name the model has not loaded, such as a miscased catalog
  key, shows as the neutral "load the tool first" notice instead of a failure. The model still gets
  the same error text.

## 0.1.0-rc.64

### Minor Changes

- 4697ec6: Behavior change: tool asks addressed to a conversation's owner no longer raise a person card under
  Approve for me or Auto; the permission profile now decides every such approval (Request approval
  asks, Approve for me lets the review model decide and asks when it is unsure, Auto, renamed from
  Full access with the identifier `full-access` unchanged, runs and records). Each automatic decision
  is one `tool_ask_decided` event and one `tool.ask_auto_decided` audit row. Approvals for another role
  or account, policy denies, ceilings, unattended runs and tools that require a person to act are
  unchanged.
  
  - Conversations from chat apps default to Approve for me, so their tool asks go to the review model.
  - Secret fields are a separate secure input request (approval kind `secure_input`, migration 0175),
    asked under every profile after the call's own consent; the web submits it.
  - The initial password and the invitation link are read by call:
    `POST /api/v1/orgs/:orgId/conversations/:conversationId/runs/:runId/calls/:callId/initial-password`
    and `.../invitation-link` replace the approval-keyed routes.
  - A device without scoped operations keeps every profile selectable; only its device tools refuse,
    with the cause (`provider-outdated` or `runtime`) on the permission views.
  - Upgrade the kernel first, then devices (the device protocol gains the error kind `unsettled`).
  - The desktop and mobile clients follow in a later release for secure input and the reveal routes.

### Patch Changes

- 5481127: An image generation call measures its latency once: the `model.response` hook payload and the
  returned result report the same `latencyMs` (they could differ by a millisecond).
- Updated dependencies [05eba7f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.49

## 0.1.0-rc.63

### Minor Changes

- 56af2e0: Add the `bootstrap.extraManifest` and `marketplaces.tokens` config fields for a second bootstrap manifest.
- b491e2a: Install the `git` entries of the extra bootstrap manifest: the tree at the pinned commit (or its pack
  from the offline directory), verified against the entry's integrity before anything is imported,
  with the marketplace's token and username sent only to its origin, and recorded as the
  config-managed marketplace's source. New error code `bootstrap.git_read_failed`.
- 24fa482: Marketplaces declared by the extra bootstrap manifest are owned by the config (read-only except `enabled`, token from `marketplaces.tokens`), and every marketplace can store the git username its token is sent with.
- 59e2551: Merge the extra bootstrap manifest into the built-in one at start and in `capybara bootstrap` (`--extra-manifest`, else `bootstrap.extraManifest`), and sync its marketplaces.
- 8416855: Apply the extra bootstrap manifest's `defaultTheme` as the platform default theme at every start while the `uiTheme` setting is still the seed (a super admin's choice is never reset); the dual-replica harness takes `bootstrap.extraManifest`.

### Patch Changes

- 13369a0: Add `capybara-plugin bootstrap --check|--write` to validate and pin a distribution's extra bootstrap
  manifest (git entries are pinned to the kernel's canonical pack; every git entry is read from
  `--root`, and `--marketplace <name>` limits the run to one marketplace's repository), and export
  `packPackageTgz` from the kernel.
- Updated dependencies [09a0bc5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.48

## 0.1.0-rc.62

### Minor Changes

- 8453226: The attachment and artifact download routes take `?as=url`: under the same session and org checks
  they answer `{ url }` (the presigned location the 302 would send, `Cache-Control: private,
  no-store`), so the web can hand a native shell's system browser a cookie-free download URL.

### Patch Changes

- Updated dependencies [0756b7b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.47

## 0.1.0-rc.61

### Minor Changes

- 33074e1: Push notification registrations and delivery: the `push_registrations` and `push_preferences`
  tables, push tokens sealed with the master keyring (rewrapped by `capybara secrets rewrap`).
  Trigger events (approvals, questions, connect requests, run ends, background and sub-agent finishes,
  scheduled task runs) owe a push fanout in their own transaction; the fanout resolves recipients when
  it runs and owes one delivery per registration. New config `push.previews` (`off` | `titles`).
- 12a6582: Add the setup guide place `extension-deployment`: a plugin's guide on the super admin's extension
  page whose checks get the extension's platform deployment config (`SetupCheckTarget` kind
  `extension-deployment`; `SetupCheckArgs.orgId` is now `string | null`, null for this place). The
  `fake-push` fixture ships such a guide with the check `fake-push-key`. The kernel serves these guides
  and runs their checks on super admin routes (`/api/v1/admin/extensions/:name/guides…`) and the
  `extensions.platform-guides`, `extensions.platform-check-status` and `extensions.platform-check`
  Platform operations; the web shows them with live check rows on the extension's config tab.

### Patch Changes

- Updated dependencies [a007fee]
- Updated dependencies [12a6582]
  - @capybara-hq/plugin-sdk@0.1.0-rc.46

## 0.1.0-rc.60

### Patch Changes

- a767452: A person edits their own name and avatar (`PATCH /api/v1/me/profile`, presigned avatar uploads);
  every response that shows a person carries their avatar URL, served by a guarded
  `GET /api/v1/accounts/:id/avatar`.
- 072362d: Desktop onboarding: `GET /api/v1/meta` lists `appRedirectUris` (`auth.appRedirectUris` while app
  sign-in is available, else empty), so the desktop app can say before opening the browser that the
  platform does not allow it; the app token exchange answers `auth.account_disabled` (403) for an
  account that is not active instead of `app_auth.code_invalid`. `chrome@1.setAppearance` also
  carries the page's seven main color tokens (only when all are plain colors) and `singleScheme`
  under a single-scheme UI theme; the SDK gains `ChromeCapabilityV1`, `ShellChromeTokens` and
  `SHELL_CAPABILITY_KEYS.chrome`.
- 10c0ee8: Native-app sign-in accepts the mobile app: `POST /api/v1/app-auth/authorize` takes
  `client: "mobile"` next to `"desktop"`, and its session's user agent reads
  `Capybara Mobile/<version> (<device>)`. The consent page `/apps/authorize` names the app that asked
  (desktop or mobile) in its title, hints and errors, and treats an unknown `client` as an invalid
  link. The redirect allow-list (`auth.appRedirectUris`) is unchanged.
- 4ae3971: The Platform tool takes conversation files where the web takes an upload: an agent avatar from a
  generated image, skill and plugin packages, extension packages and skill versions, passed as
  `file: { fileId }` (a device file is delivered with Deliver first). The card shows the file's name,
  size, sha256 prefix and a thumbnail, and the bytes that run are the bytes the person confirmed.
  Imports, uploads and anything else a person reviews on a web page pop up a link card to that page.
  Two new platform-ops rules keep it that way: an exclusion may not cite an upload, and an operation
  that sends the person to a web page links it or says why not (`noHandoff`).
- Updated dependencies [072362d]
- Updated dependencies [8f684ad]
- Updated dependencies [e21de78]
  - @capybara-hq/plugin-sdk@0.1.0-rc.44

## 0.1.0-rc.59

### Patch Changes

- 2c2841e: The Platform tool creates connectors, sets their credentials, installs catalog items with their
  connector and config secrets, and creates channels, with every secret typed by the person on the
  confirmation card. Org admins' agents invite, revoke and manage members (never self, never an owner,
  never above the actor); an invitation link is sealed for the approver and revealed once on the web.
  Platform results can pop up a handoff card (a link to a web page, or a Connect button for OAuth).
- ff64a43: A run start reads the project's `AGENTS.md` and lists its skills at the same time instead of one
  after the other: each is a device round trip of its own.
- Updated dependencies [2c2841e]
- Updated dependencies [ff64a43]
  - @capybara-hq/plugin-sdk@0.1.0-rc.43

## 0.1.0-rc.58

### Patch Changes

- e788a1a: Person fields: a Platform write that needs a secret takes its field name in `askPerson`, and the
  person types the value on the approval card on the web; it is sealed, read once by the resumed call
  and never reaches the conversation, the audit or a log. Agents can now read and set extension
  deployment config, org config and the org's config copy through the Platform tool.
- Updated dependencies [e788a1a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.42

## 0.1.0-rc.57

### Patch Changes

- dbbd95b: The kernel logs (warn) why a device could not be asked for projects and why binding a device's
  instance failed, so a device's own refusal is visible in the logs behind the generic 503.

## 0.1.0-rc.56

### Patch Changes

- e39c372: Add `useSizeClass` and `useViewportSegments` to the plugin client (the window's size class and the
  two segments of a folded display, read from the host). The kernel lists each contribution's compact
  form (the slot's, narrowed by the contribution's), and the web does not draw a `hidden`
  contribution on a compact screen.
- Updated dependencies [e8b4d00]
- Updated dependencies [d9602dc]
  - @capybara-hq/plugin-sdk@0.1.0-rc.40

## 0.1.0-rc.55

### Patch Changes

- bf8c74b: Permission context version 2: the recorded context carries the device `sandbox` block, Full access
  may record a scoped sandbox, the model text states the sandbox once and then who approves each
  crossing kind (the escalation clause only where escalation is available), request metadata names
  the sandbox block it saw, and step and full-run replays report `device_sandbox_changed` when the
  snapshot rebuilds another block than the recorded one (a sandbox change between runs is zero drift).
  Stored v1 contexts are read as v2 with no sandbox block, so existing conversations and eval cases keep
  working.
- e31f31b: Toggling the platform's `devices.outsideSandbox` or an org's `outsideSandbox` no longer updates
  every running cloud instance. The kernel-only mode recorded with a cloud instance's limits still
  follows that setting, but it never reaches a provider, so a running instance changes only for its
  network (`sameApplied` and `appliedWider` compare the network only); before, every cloud device got
  a provider update on its next use, and a Docker container lost its egress proxy. Migrations `0165`
  and `0166` add their CHECK constraints `NOT VALID`, then validate them. The notes about
  `owner_full_access` now say what still reads it (the one-time conversions and the recorded mode).
- ebeedd7: The permission conformance returns a report of what it could not prove (with the fixture's
  reasons), takes `checks` for focused runs, refuses empty `parts` or `checks`, and requires the
  approval-only inputs of a provider with restricted support (`deviceEnvironment` with an
  innocent-looking planted name, `closedGranted`, `home`, and `withoutOutsideSandbox` with outside
  support). A sandboxed command's environment must hold only the minimal names, an open network needs
  a reachable public target unless `allowNoPositive` is set, its closed targets must cover every closed
  address class, and an instance boundary needs a metadata name behind its allowlist and refuses an
  ungranted name a scope asks for. The kernel answers a device's scope validation refusal with a fixed
  tool error and logs it as a kernel invariant break.
- 47e2558: Copy for approval-only profiles. The picker's Full access row and its confirmation say that
  credential reads outside the sandbox and sub-agents' requests to run outside it still go to the
  review model; the cloud host list's help says a host outside the organization's list is refused.
  A new permission context records `sandbox.perCallHosts` (false on an instance boundary), and under
  Full access on an instance-boundary allowlist the model text says hosts cannot be granted per call
  there; a stored context without the field renders the text it rendered (zero drift).
- 23bee16: The device protocol carries a scope validation failure as its own typed kind (`invalid`): the
  device answers a scope the contract refuses (such as the environment network without the device
  filesystem) with it, and the kernel raises it as a `SandboxScopeValidationError` instead of an
  untyped machine error.
- 5567108: The model-facing refusal of an escalation (`sandbox: "escalated"`) names the layer whose
  outside-sandbox setting blocks it, never "Full access": the device (its owner runs `capybara-device
  ceiling set --outside-sandbox on` on the machine), the organization (an organization admin allows
  it), the platform (a super admin allows it), or a cloud instance, which has no outside of its
  sandbox. The policy refusals `org.outside_sandbox_not_allowed` and
  `deployment.outside_sandbox_not_allowed` get one text each, and an approval that no longer matches
  names the outside-sandbox setting.
- 0c0f51f: Device protocol 4 (approval-only profiles), a paired kernel and device release with no fallback.
  
  - SDK (breaking): `SandboxPermissionSupport` is version 2 (`boundary`, `network`, `outsideSandbox`
    instead of `fullAccess`), `DeviceOwnerCeiling` is version 3 (`outsideSandbox`, `network`,
    `allowedDomains`), `DeviceOwnerCeilingNarrowing` narrows each of them, and the strict parsers are
    `parseSandboxPermissionSupport`, `parseOwnerCeilingReport` and `parseOwnerCeilingNarrowing` (the
    interim `…V2` / `…V3` names are gone). `SandboxLimits.mode` is removed: lifecycle create and update
    carry resources and the outer network only, and `list` / `scan` take no `limits`. The policy
    summary has no `mode`, the `mode` feature is gone, and a `policy` op that adds hosts or carries a
    `mode` is refused (`POLICY_ADD_REFUSED`: widening happens only on the machine).
    `DEVICE_PROTOCOL_VERSION` is 4 and `LEGACY_DEVICE_PROTOCOL_VERSION` 3.
  - Device: the hello, `policy` frames and answers carry the version 3 owner report and the version 2
    support report; the `policy` op refuses `add` and `mode` and writes nothing; `status` shows the
    sandbox network and the outside-sandbox setting; the login token field is `outsideSandbox`. A
    protocol 4 program facing an older deployment says the deployment must be upgraded.
  - Kernel: refuses protocol 3 programs with 426 and an update instruction; reads the new owner and
    support reports (a machine without a protocol 4 report fails closed); never sends `add` to a
    local device: the device page's add is refused with the machine command, and an approval's
    "always allow" for a host becomes a grant for the run. The facts field `fullAccessCeiling` is
    `outsideSandboxCeiling`.
  - Testing: the conformance suite reads `outsideSandbox` and accepts the scope contract's refusal of
    a restricted environment-network operation.
- d6be3f7: The SDK contract of approval-only permission profiles. The scope parser, the address classes and
  the write policy below are live now; the new parsers wait for the protocol 4 cutover.
  
  - `parseSandboxOperationScope` accepts the `open-public` network. The `device` filesystem and the
    `environment` network are accepted only together (the escalated call).
  - `classifyAddress`, the data table `ADDRESS_CLASS_RANGES` (`AddressClassRange`) and
    `OPEN_PUBLIC_DENIED_CIDRS`, the closed set as CIDRs: longest prefix first; v4-mapped, SIIT,
    v4-compatible and 6to4 forms classify as their IPv4 address; Azure WireServer `168.63.129.16`
    is metadata; the well-known NAT64 prefixes, `2001::/23`, `3fff::/20` and IPv6 space outside
    `2000::/3` are closed. Operator-specific NAT64 prefixes are not covered.
  - Strict parsers `parseSandboxPermissionSupportV2`, `parseOwnerCeilingReportV3` and
    `parseOwnerCeilingNarrowingV3` (a narrowing can only narrow).
  - The restricted write policy denies the OS persistence locations: `Library/LaunchAgents` and
    `LaunchDaemons`, `.config/systemd`, `.local/share/systemd`, `.config/environment.d`,
    `.config/autostart`, KDE `autostart-scripts` and `plasma-workspace/env`, `.xprofile`,
    `.xsessionrc`, the remaining shell startup and logout files, `.config/git/config`, fish's
    `config.fish` and `conf.d`, and the absolute spools `SANDBOX_SYSTEM_WRITE_DENIES`. Protected move
    names come only from single-component entries; a multi-component entry refuses a move whose
    destination ends in its prefix when the moved directory holds the next component
    (`isSandboxMoveDenied` takes the directory's entries). New runtime digests: `linux-sandbox.py`
    c77731022868b92b67be3643b54c6260fcfbdc65e283cd9b8f7be03f4b6b0b9e, `native-files.py`
    029f47a8663ce7a40674657f856d07cc58cb5b9374c85d3edf69f3979b380a48.
  
  Kernel: the public-address checks refuse the Azure WireServer (`168.63.129.16`) whatever the
  exemptions, like the other cloud metadata endpoints.
- 89ae9e7: The device API speaks the device sandbox. The device view drops the old `mode` block and gains
  `sandbox` (the network in effect and its ceiling, the allowlist hosts, the device's own network and
  host list, whether a call may run outside the sandbox, which layer set each ceiling, the pending
  change and the recent setting changes); a local device's `ownerCeiling` reports `outsideSandbox`,
  `network` and `allowedDomains`, and a cloud device has none. `PATCH /devices/:id` takes a cloud
  device's `network` (`open`, `allowlist` with optional hosts that only narrow its org's, `none`, or
  `null` to follow the org) within the org's and the platform's ceilings (`device.network_not_allowed`
  above them); an API token and the new Platform operation `devices.set-network` may only narrow it,
  in the stored setting as well as in effect (following the org again counts as a widening), and a
  token's change is recorded `via: "token"`. A narrowing revokes open-network work through the outbox
  and keeps Full consent; a widening resets it.
  The cloud `mode` switch and Full ceiling are gone, with `device.mode_on_device`,
  `device.mode_requires_session`, `device.full_access_not_allowed`,
  `device.owner_ceiling_confirmation_required` and `device.permission_not_migrated`; a local device's
  network is answered with `device.ceiling_on_machine`. `POST /devices/:id/policy` only narrows: `add`
  and `mode` are gone, and `ownerCeiling` takes `outsideSandbox: false`, `network: "allowlist"` and
  `restrictedProjectReach: "workspace"`. A network ask is no longer made for a host no per-call grant
  could allow: the reply names who adds it (the device owner on the machine, an organization admin or a
  super admin), and a private address under the open network answers with the escalation hint.
- 1efb3e1: Device sandbox settings (approval-only profiles, R3 T2). The platform's `devices.fullAccess` becomes
  `devices.outsideSandbox` (`CAPYBARA_DEVICES__OUTSIDE_SANDBOX`, admin `devicesOutsideSandbox`), and new
  hot keys `devices.network.default` / `devices.network.ceiling` (`open` or `allowlist`, admin
  `devicesNetwork`) set the device sandbox network; both are covered by the permission configuration
  fingerprint (projection version 3). The org settings `fullAccess` and `cloudNetwork` become
  `outsideSandbox` and `deviceNetwork { default, ceiling, base, extraHosts, excludedHosts }`; a default or
  ceiling above the platform's ceiling is refused with `org.network_not_allowed`, and the refusal codes
  are renamed `org.outside_sandbox_not_allowed` / `deployment.outside_sandbox_not_allowed` (new:
  `deployment.network_not_allowed`, `device.network_not_allowed`, `device.outside_sandbox_not_allowed`).
  The old config keys and environment variables are refused with a conversion message, and
  `capybara config migrate-permissions` converts a config file (an old `off` also sets
  `devices.network.ceiling: allowlist`, so nothing widens). Stored old keys are read narrower and kept in
  step until the permission configuration publication converts them. Migration `0165` adds a cloud
  device's `network_mode` and `network_hosts`, copied from an allowlist outer network snapshot.
  
  The stored-key conversion runs at every permission configuration publication and stores exactly what
  readers saw. An old `off` (platform, org, file, Nacos, environment or an invalid value) converts to
  `outsideSandbox: off` plus the allowlist network ceiling: cloud devices of such a platform or org that
  ran on the open network now get the allowlist (the conversion logs a warning naming each, with how to
  reopen it). At the version conversion, cloud devices whose old effective network was the allowlist
  (for example sandbox-mode devices under `sandbox.limits.orgHosts: within`) keep it
  (`network_mode: allowlist`).
  
  Release note: once a new replica has converted the permission configuration publication to version 3,
  rolling back to an older image is blocked (its replicas fail the publication barrier), as with B1.
- da0323f: The device sandbox is the same under every permission profile: one pure function
  (`effectiveDeviceSandbox`) combines the platform, org, device and provider layers into the sandbox
  network (open public internet, allowlist or closed), the allowlist hosts (a device's own list only
  narrows its org's hosts) and whether a call may run outside the sandbox. Admission no longer branches
  on the profile: Full access commands run sandboxed, and only an escalated call within the
  outside-sandbox ceiling gets the device filesystem and the environment network. Every supported
  recorded permission context carries its `sandbox` block. Instance-boundary providers (the instance is
  the sandbox) are supported with a whole-instance scope and no outside. Narrowing a network ceiling to
  the allowlist (platform, org, owner or device) revokes running open-network work through the outbox,
  an owner network change is published, audited and resets Full consent, the exec limits sent to a
  device no longer carry the kernel's mode tier, and a device program newer than the deployment is told
  to have the deployment upgraded. Migration `0167` copies allowlist snapshots taken after `0165` into
  the device's own network.
- 3e02f3d: Approval-only profiles: review, grants and the Full access auto-grant audit.
  
  - A profile only chooses who approves a crossing (`approverForCrossing`): Request approval asks the
    person, Approve for me the review model (the person when it is missing, unsure or failing), Full
    access nobody. Under Full access an escalation a sub-agent asks for, or one carrying a
    credential consent (`ask.credential-*`, `ask.ssh`, `ask.secret-file`), goes to the review model;
    its input says neutrally why.
  - Candidate building runs for every profile. A Full access crossing (a directory, a host on an
    allowlist, running one call outside the sandbox) is granted within the device's ceilings and
    recorded exactly once: a grant with source `full-access`, a `permission_reviewed` event and the
    audit row `permission.crossing_auto_granted` with its kind, in one fenced transaction (migration
    `0166`), and announced after the commit. Sensitive consents an auto-grant skipped are recorded
    on it (`sensitive`); a skipped consent without a crossing is recorded as crossing `sensitive`.
    An escalated call without its matching grant is refused at admission under every profile.
  - The fixed denies stay before the review model under every profile. A directory proposal at a
    protected location (credentials, the device state, the sandbox's write denies) is refused before
    review with the outside-sandbox escalation named; the review rules ask about the X session files,
    `environment.d`, user systemd data, KDE autostart and every zsh and bash login file.
  - A host is a crossing only while the sandbox network is an allowlist; IP literals and loopback
    names are never proposed.
  - A network ask offers a run grant only: "always allow" is refused, and the device-op paths, notes
    and outcomes that could only follow it are removed. The `Bash` description explains proxy-aware traffic and the
    escalation under every profile.
- 3ec77c8: Upgrade notes for approval-only profiles (device protocol 4).
  
  - Full access consent resets once on upgrade. A stored owner report from a protocol 3 device
    (owner report version 2) is unparseable for the new kernel, so its machine fails closed until the
    upgraded device program reports again, and every conversation on Full access falls back to
    Approve for me. People choose Full access again once their device is upgraded.
  - Sandbox providers must report `permissionSupport` version 2 (`boundary`, `restricted`,
    `network { openPublic, allowlist, perOperationHosts }`, `outsideSandbox`, `background`); a
    provider without it is unprobed and admits no operation. Providers must not require or read
    `limits.mode`: lifecycle `create` and `update` carry resources and the outer network only, and a
    device's `exec` / `create` limits refuse any other key.
- 859d6fc: `Bash` recognises curl 8's wording of a sandbox proxy refusal ("CONNECT tunnel failed, response
  403") as a sandbox signal, so the result offers the per-call escalation where it is available.
- d855f2f: Project knowledge reads (AGENTS.md, SKILL.md) on cloud instance-boundary devices (Docker, E2B)
  work again: a kernel read on such a device is sent with the instance scope the providers run,
  and the covering-path check still confines its path. A runtime that refuses a kernel read's scope
  now records the project as unreadable with a clear reason, and the run goes on.
- f5b114c: An instance-boundary runtime report that names an `unavailableReason` (a stale image, a digest
  mismatch) now reads as unsupported. The SDK adds `instanceSupported(report)`: true only for
  `boundary: "instance"` with no reason. The kernel uses it for recorded runtime availability, the
  withheld scope, the kernel-read route and the held-operation check, so a network-`none` native
  call or execution on such a device is refused instead of running.
- b9ab9eb: A device's first start no longer resets Full access chosen before it (the first instance's roots are compared with the roots the device displayed, not placeholder defaults), and a sensitive command the review model allowed is recorded as the `sensitive` crossing.
- 4253de0: A network ask's IM card offers only 「这次允许」 / "Allow this time": the run grant the decision
  accepts. An ask made before still listing "always" no longer shows that choice on the card.
- df0b43c: A local device whose program was upgraded (or replaced by a rebuilt package) is rebound without
  logging out: when the machine its instance was installed for no longer attests that binding (the
  restarted program's runtime hash changed, so it starts unbound), the kernel replaces the instance,
  revokes the old generation's work through the device epoch, and the next call creates and binds a
  new generation under the new runtime evidence. Before, every call failed with "Device context
  changed before this operation" and availability stayed unprobed until a new login.
- 89ef174: Read, Write, Edit, Glob, Grep, Deliver and project skill reads are bounded by the operation's
  admitted scope (project roots plus directory grants, protected paths excluded), as `Bash` is, and
  never by the device's outside-sandbox setting. With outside-sandbox off (a new install's default)
  they no longer refuse an os-user project outside the workspace or an approved or auto-granted
  directory crossing. The fixed roots bound the file tools only on the legacy route in sandbox mode.
- 00742c4: An org's excluded device hosts are matched as patterns (`*.example.com` makes `api.example.com`
  ungrantable per call, also through an owner's allowlist), and grant issuance re-derives a Full
  access escalation's credential consent from the recorded command, so a credential escalation is
  never issued as a Full access auto-grant.
- 7f7db5f: The sandbox never writes the PATH-shim directories a later shell runs programs from:
  `~/.local/bin` and `~/.cargo/bin` join `SANDBOX_MANDATORY_WRITE_DENIES`, and the new
  `SANDBOX_HOME_WRITE_DENIES` (`~/bin`, anchored at the owner's home, checked with
  `isSandboxHomeWriteDenied`) is denied by the device workers and never proposed by the kernel.
  `cargo install` and similar installs into those directories need a per-call escalation.
- 7f7db5f: A sandboxed command no longer reaches another process's UNIX socket inside its write roots. The
  Linux broker connects a pathname UNIX socket only when the operation bound it itself (its dev and
  inode recorded at the brokered bind), so a user D-Bus, a rootless `docker.sock`, ssh-agent or tmux
  in a granted directory, or `~/.docker/run/docker.sock` under a project bound at the home, stays
  unreachable. As defence in depth the kernel's candidate builder and admission and the device's root
  check refuse a write root that is a system runtime or socket directory (`/run`, `/var/run`,
  `/private/var/run`, `/dev`, `/proc`, `/sys`, `/tmp` and `/private/tmp` themselves, known socket
  directories such as `/tmp/tmux-<uid>`): new SDK `sandboxRuntimeDirectoryOf` and
  `SANDBOX_RUNTIME_DIRECTORIES`. The permission conformance gains the `foreign-unix` check.
- 1eceaf8: A Read outside the scope asks as a read: the approval's kind is `read` and its tool key `Read`
  (it was recorded as a write under `Write`), and its texts say read. The approval card, the inbox
  and IM cards word a command ask in the reader's language from its structured facts (kind, reach,
  escalation, rule and the profile now carried on `approval_requested.command.profile`) instead of
  showing the kernel's English reason, which stays model-facing.
- 42f9a12: A restricted `Bash` call the sandbox may have denied is explained where running outside the
  sandbox is not possible too: the hint says private and local addresses are closed inside the
  sandbox and names who can allow running outside it (the per-layer escalation refusal text). A
  direct connect to a closed address is read as a sandbox signal, and a private-address network
  note no longer says commands can "never" reach it.
- Updated dependencies [23bee16]
- Updated dependencies [9429b63]
- Updated dependencies [75d8984]
- Updated dependencies [0c0f51f]
- Updated dependencies [d6be3f7]
- Updated dependencies [c3752c0]
- Updated dependencies [3ec77c8]
- Updated dependencies [1878227]
- Updated dependencies [f5b114c]
- Updated dependencies [ca6929a]
- Updated dependencies [7f7db5f]
- Updated dependencies [7f7db5f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.39

## 0.1.0-rc.54

### Minor Changes

- 6b3e60e: Add the platform icon setting: super admins upload the app icon (512 × 512 PNG), its maskable
  variant and an SVG favicon as JSON base64 (`/api/v1/admin/platform/icons*`, Platform operations
  `admin.icons`, `admin.set-icon`, `admin.clear-icon`); the public
  `GET /api/v1/platform/icon/:purpose?v=<sha256>` serves them for the manifest, favicons and native
  clients. Migration 0164 adds `capybara.platform_icons`.

### Patch Changes

- 872d26b: Native apps sign in through the browser: `POST /api/v1/app-auth/authorize` (a signed-in person's
  consent) issues a one-time code bound to a PKCE S256 challenge and a redirect URI from the new
  `auth.appRedirectUris` (default `["capybara://auth/callback"]`), and `POST /api/v1/app-auth/token`
  exchanges it once, within 60 s, for an ordinary web session of the app's own.
- 0d10b80: `GET /api/v1/meta` returns the platform icon URL when one is uploaded, and reports
  `features.appSignIn` only when `http.publicUrl` is set.
- ddc2f3c: Add the `platform.name` config field and the public `GET /api/v1/meta` discovery route (platform
  name, icon, device protocol range, features) for native clients and the installed web app.
- Updated dependencies [d4fbc1f]
- Updated dependencies [091cd08]
  - @capybara-hq/plugin-sdk@0.1.0-rc.38

## 0.1.0-rc.53

### Patch Changes

- 5bfad28: Images sent to a model are scaled to at most 2048 px and re-encoded (JPEG, or WebP with
  transparency) when over 1 MiB, and the copy is cached between steps, so a conversation holding
  several large images no longer re-uploads tens of megabytes on every step.

## 0.1.0-rc.52

### Patch Changes

- a01098a: `Read` shows images to the model: a model with vision sees the image in its next request, and a
  model without vision has the organization's new `vision` purpose (Models → Purposes → Vision) read
  it. `Read` also takes `file_id` to read an attachment or artifact of the conversation, and works
  without a device for it. Read images are kept as copies of the conversation and purged after it is
  deleted. `GenerateImage` gains `resolution` (`standard` is about one megapixel, set by
  `models.imageStandardPixels`; `high` is the model's largest size), and its reference images can be
  any image of the conversation.
  
  Agents without a device now list `Read` (for `file_id`), so their tool list changes once after the
  upgrade.
  
  On upgrade, a model without vision sees its earlier pasted-image placeholders with the new text once
  (the placeholder now names the attachment's `file_id`), which costs one prompt-cache miss per
  conversation.
- Updated dependencies [10ecf48]
- Updated dependencies [311c56e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.37

## 0.1.0-rc.51

### Patch Changes

- 7e44853: Bootstrap pins skills-core 0.1.0-rc.2 (skill-guide states the package requirements instead of a `zip -r`
  recipe); the official marketplace commit and the compose sandbox build contexts move with it.

## 0.1.0-rc.50

### Minor Changes

- 7f86c80: Permission profiles are active: the kernel and `capybara-device` speak device protocol 3 only,
  every builtin enters a device through the managed operation route, and each run records its
  permission context. A restricted profile also reads the instance's staged skills root
  (read-only); the working root comes from the held instance's committed roots; an instance gone
  after a dispatched operation keeps the outcome unknown and is rebuilt for the next call; a run
  another member triggers in an owner's conversation runs without the owner's device. A
  `GenerateImage` call with `file_path` takes the same permission review as `Write`: an outside
  directory is asked about (or reviewed) and granted for that call only. The testing helpers run on
  the activated kernel.
  
  The old public permission inputs are gone. The config key `devices.autoMode` and
  `CAPYBARA_DEVICES__AUTO_MODE` now fail validation with a message that names `devices.fullAccess`
  and `capybara config migrate-permissions`. The admin settings no longer read or write
  `devicesAutoMode`, and the org settings no longer read or write `autoMode` (including
  `deployment.autoMode`); use `devicesFullAccess` and `fullAccess`. The refusals are renamed
  `org.full_access_not_allowed` and `deployment.full_access_not_allowed`. Stored old keys are still
  converted by the permission configuration publication.
  
  Kernel: the old background launcher is gone. A background `Bash` task starts, is polled, stopped
  and read only by its exact device reference; no session-id script runs any more. Tasks left from
  the old launcher are handed to the legacy retirement and never signalled or read live. A refused
  background start, and an old task's failed launch, are reported in actionable words instead of
  the device's raw message.
  
  `capybara-device` drops its protocol 2 surface: the old connection and dispatch (`killTagged`,
  `killAll` and unscoped operations are refused as unknown), the host and switching executors, the
  daily `capybara-device mode` command (use `capybara-device ceiling set`), the Docker executor's
  own commands and its startup marker reaper (the container now only hosts permission operations),
  and the last-good fallback of a broken `policy.json` (it is refused until fixed).
  Under protocol 3 the local `commands.log` records each exec and background start again (tag,
  account, conversation, restricted or full isolation, exit code, the grants' source; never the
  command or its environment) and every policy change from the deployment or the CLI.
  Upgrading from a protocol 2 `capybara-device`: processes the old auto mode left running are not
  searched for; restart the machine or kill leftovers from before the upgrade. A Docker-mode
  device's old container is recreated at its first operation (a container format version), and a
  container found without its bridge is recreated, never reconnected.
  
  The kernel never kills device work broadly any more: a crashed holder's operations are revoked
  exactly (owed in the outbox before its record is forgotten, so a failed revoke is retried), and a
  resumed, failed-update or quarantined instance revokes its started-or-unknown operations instead of
  `killAll`; no stored background session id is signalled after a resume or a rebuild.

### Patch Changes

- 1c6ca44: `SandboxBackground.start` takes an optional `instanceGeneration`: the kernel passes its generation
  of the held instance to a cloud provider, which cannot know it otherwise (it is allocated after
  `create` returns) yet must name it in the reference the kernel acknowledges. Without it no cloud
  background start could ever be acknowledged. A bound local device is not told; it knows its own.
- c30ec7c: `Bash` can ask to run one call outside the OS sandbox (`sandbox: "escalated"` with a
  `justification`, foreground or background). Request approval asks the person, Approve for me asks
  the review model (it asks the person when it cannot decide), Full access asks nobody; fixed denies
  and mandatory asks stay first. An approval grants full execution for exactly that call, only
  within the device's Full access ceiling; unattended runs cannot escalate. Restricted `Bash`
  refusals now tell the model it may retry escalated where the device and org allow it.
  
  Escalation hardening: every escalation ask keeps the escalation statement first (a review model's
  or fallback reason follows it), quotes the agent's justification (cleaned of line breaks and bidi
  controls; 500 code points), and a background start discloses that it keeps running outside the
  sandbox for at most its deadline. IM approval cards of an escalation have their own title and
  lines. A call that asked for escalation runs escalated or is refused at admission with an
  actionable text, and `tool_result.review.sandbox` comes from the admitted scope only. The retry
  hint appears only on sandbox signals, never on credential or auth failures, and also for a
  background start the scope refused.
- cbf2c8f: A background `Bash` call whose launch was revoked or given up before its start was confirmed no
  longer says the task was not started and that nothing runs: the process may have started, so the
  call says so, that any process it started is being stopped, and to check its effects before
  calling `Bash` again. `TaskList`, `TaskOutput` and the finished-task message show such a task's
  reason (`launch_unknown`, `launch_revoked`) as text, not as a raw code.
  
  The `permission_reviewed` record of an Approve for me review names who decided: `review-model`
  only for the review model's own verdicts, `rule` for a fixed rule's deny, a rule ask and the
  fail-closed ask.
  
  A file call (`Read`, `Write`, `Edit`, `GenerateImage`) or a `cd` under a path a local device never
  opens to restricted work (`~/.ssh`, `~/.aws` and the other secret paths, the device's state
  directory) is refused at once with what to do instead, rather than asking the person to approve a
  directory or a credential consent the device would always refuse.
- 2fcd0c0: A sandbox tool call on a device whose runtime cannot enforce the conversation's permission profile
  (for example a restricted profile on a provider that runs Full access only) now tells the model
  that nothing ran and to ask for another profile or device, instead of the generic "may not have
  completed" failure.
- 3cb0cf5: Kernel: the `device.auto_mode_not_allowed` refusal is gone with the protocol 2 machine-mode check
  (a protocol 3 device's owner ceiling refuses with `device.full_access_not_allowed`). A device held
  by the legacy retirement (`device.unavailable`, `device.restart_required`,
  `device.recreate_required`, `device.replace_required`) now tells the model what clears it instead
  of the inactive-provider text. Messages that named the removed `capybara-device mode` command name
  `capybara-device ceiling set` instead.
  
  `capybara-device`: unused protocol 2 helpers (the sandbox-runtime config, the network violation
  parser, host file access) are removed. Design: the `KeycapCommand` example names
  `capybara-device ceiling set`.
  
  The device sign-in token response names its field `fullAccess` (was `autoMode`; same values
  `allowed` / `off`), and `capybara-device login` reads it to say that the org does not allow Full
  access. A kernel and a device program upgrade together.
- 32851e9: Replay on the activated tree: the recorded permission context, never the live gate, decides what a rebuilt request
  renders; zero-drift cases cover activated runs and logs written before the activation.
- a45db84: Revocation lifecycle fixes: a background start revoked (or given up) before its reference was
  known, whose reference arrives later, is stopped by that exact reference before its revocation
  is acknowledged; a `lost` task record is no proof the process ended.
  Owed revocation jobs (a crashed holder's, each revoked operation's and their retries) carry the
  device's org, so deleting the org removes them with its other owed jobs.
  A revoked exec, read or write on an incarnation that no longer runs is acknowledged once that
  incarnation provably ended (its confirmed destruction recorded, or the operation past its
  admission deadline plus `sandbox.limits.maxCommandSeconds`), instead of being retried hourly for
  ever and keeping its local instance binding from being pruned.
- Updated dependencies [1c6ca44]
- Updated dependencies [dcfc62e]
- Updated dependencies [1d3eb12]
- Updated dependencies [3cb0cf5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.36

## 0.1.0-rc.49

### Patch Changes

- b8e2313: The same bytes are delivered to the user once per run since the person last spoke: a second
  `Deliver` (or generated image) with identical content creates no artifact and its result names the
  artifact already delivered. Delivering v1, v2, then v1 of one path still delivers v1 again, and
  `artifact_created` now records the content's sha256.
- 2577900: `GenerateImage`'s result states facts: it counts only newly stored images as delivered, names the
  earlier artifact for an image whose bytes were already delivered since the person last spoke (with
  a line saying the usage is still billed), and its device line names the artifact that holds the
  same bytes.
  
  Its listed description no longer mentions reference images when the org's image model takes none
  and the `reference_images` field is dropped.
- 5de7182: GenerateImage lists only the image count and reference images the org's image model accepts.
- 95fed18: Prompt suggestions: after a completed web run the worker sends one side request to the run's own
  model (the run's last request plus the final reply and an instruction, `purpose: "suggestion"`),
  fires the model hooks, logs a run-less `usage` event and stores the suggestion in a Redis key with
  a bus message (queue `cap-kernel-suggestions`). On by default; the platform and org switches turn
  it off.
- bb2b304: Add the platform and org switches for prompt suggestions (`promptSuggestions`, on or off, absent meaning on).
- Updated dependencies [eea8ef6]
- Updated dependencies [9f8c8d5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.35

## 0.1.0-rc.48

### Minor Changes

- bc6def9: Conversation files (`Deliver`, `GenerateImage`, every `artifact_created`) reach the IM chat or thread through the optional `channel@1` `sendFile`, images as images; a file that cannot be sent becomes one line linking to the web conversation. New config `channels.fileMaxBytes` (default 20 MiB, 0 = links only) and `channels.fileConcurrency` (default 4).

### Patch Changes

- Updated dependencies [40d039f]
- Updated dependencies [45ff51f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.34

## 0.1.0-rc.47

### Patch Changes

- 228db64: The file-preview bootstrap pin moves to rc.3 (capybara-hq/plugins#129): the plugin drops its `html` previewer, since the kernel's built-in previewer renders HTML. The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins 84a5307; every other pin already matches that commit's marketplace.

## 0.1.0-rc.46

### Minor Changes

- 909442f: Share a conversation file as a snapshot: `POST …/conversations/:id/files/:fileId/shares` copies the
  file under `shares/<id>/<generation>` before its row is written, with a 10-character code; the
  per-file list (with the share policy), "update to latest" (`POST …/shares/:shareId/refresh`),
  revoke (`DELETE …/shares/:shareId`, creator or org admin; the snapshot's deletion is owed through
  the outbox) and `GET …/shares?scope=mine|all`. The Platform tool gains `conversations.list-shares`
  and `conversations.revoke-share`; the files list marks shared files (`shared`). A share view
  carries `url`, the absolute link `<http.publicUrl>/s/<code>` (null without a public URL).
- 909442f: Shares follow their conversation and creator: deleting a conversation or offboarding a member
  revokes their shares in the same transaction and owes the snapshots' deletion through the outbox. A
  daily sweep (`share-sweep`, worker role) revokes shares whose creator lost access
  (`creator_lost_access`), frees the snapshots of shares expired or revoked more than seven days ago
  (rows kept) and deletes orphan objects under `shares/` older than one hour.
- 909442f: External sharing switches (platform `externalSharing`, default deny; org `externalSharing`, off until
  an org admin turns it on), the share expiry maximum (`shareMaxExpiryDays`, default 30) and the HTML
  rendering CDN allowlist (`htmlRenderCdnAllowlist`) as settings, with the `sharing.*` startup config
  fields; the `file_shares` table. The web gains the error and audit labels for file shares.
- 909442f: Serve HTML files as sandboxed documents (file sharing spec §4): the conversation's owner mints a
  five-minute document token (`POST …/files/:fileId/html-token`, delivered files and uploads), and
  the public `GET /api/v1/html/<token>` streams the stored bytes under a `sandbox` CSP (no same
  origin, no connections, scripts / styles / fonts / images from the platform CDN allowlist only),
  re-checking the owner's access or the share's liveness on every load. HTML over 20 MiB is not
  rendered. `Deliver`'s description now asks for self-contained HTML reports.
- 909442f: Public share link routes under `/api/v1/s/:code`: the share's metadata (with `render` and
  `previewable` for the share page), its bytes (`/content`, always `application/octet-stream` under
  a sandbox CSP, `?download=1` as an attachment), its text (`/text`), a bitmap in place (`/inline`)
  and a redirect to its HTML document (`/html`). Every refusal is one 404 `share.not_found`; an
  internal share needs a web session of an active member of the share's org (401
  `share.sign_in_required` without one). A new `share-open` throttler allows 30 failed lookups per
  client address in 10 minutes (successful opens are refunded), `share.opened` is audited at most
  once per share and viewer per 10 minutes, and share codes are redacted from request logs.
- 909442f: File previewers on a share page: the share metadata lists the org's extension previewers that take
  the snapshot, `GET /api/v1/s/:code/previews/:plugin/:previewerId` renders a view previewer for the
  snapshot (`source: "share"`), and `POST /api/v1/s/:code/embed-token/:plugin/:previewerId` mints a
  share-scoped embed token (`scope: "share"`, no account or role). Such a token verifies only for a
  `file.preview` contribution, only while the share is live at its generation and the extension is
  enabled in the share's org, and never for `/api`. HTML over 20 MiB on a share now renders as a
  download, and a failed `share.opened` audit no longer suppresses the next one.

### Patch Changes

- Updated dependencies [909442f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.33

## 0.1.0-rc.45

### Patch Changes

- 106f7c5: The file-preview bootstrap pin moves to rc.2 (capybara-hq/plugins#127): scrollbars draw as the theme's thumb on a clear track. The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins d83e667, which also lists releases core had not pinned yet, so those pins move with it: openai rc.11, bailian rc.10 and ark rc.10 (image generation, capybara-hq/plugins#125) and sandbox-docker rc.19 (on core R1, capybara-hq/plugins#123).

## 0.1.0-rc.44

### Patch Changes

- 5f6f6b1: An extension shipped in a builtin platform plugin (a `builtin: true`, not required bootstrap entry
  such as file-preview) is now enabled in every org, existing and future, like a required one: the
  org enablement helpers count live builtin platform catalog items, so its tools, previewers and
  other org-scoped capabilities work everywhere. Before, its plugin showed on with a locked switch
  while the extension stayed off in every org with no way to turn it on.

## 0.1.0-rc.43

### Patch Changes

- ee9a4b5: The builtin tool `GenerateImage` generates images with the organization's `image` purpose model and delivers them as artifacts of the conversation (all or none), records a `usage` event with purpose `image` and `outputImages` (never more than the images delivered; an answer whose usage is invalid fails as a server error before anything is recorded), and with `file_path` also writes them into the device with `Write`'s checks (the builtins' device entry, no directory, no overwrite of a file the conversation has not read), reviewed by the command review and the permission profile as a `Write`. It is listed only while the purpose maps to a usable image model and an object store is configured.
- ade6e20: `ctx.models.generateImage` generates images for extensions with the org's model of a declared `image_generation` purpose (policy hooks fire first; a denial is `model.hook_denied`), and `ctx.models.describe` reports an image purpose's `imageGeneration` facts. Each call writes a `model_usage` row (migration 0160 adds `kind`, `output_images`, `output_tokens`, `cache_read_tokens` and `cache_write_tokens`) whose `usage.report` delivery is owed in the same transaction and reported with purpose `image`, the answer's output and cache tokens and `usage.outputImages`; conversation `usage` events with purpose `image` pass `outputImages` through too.
- 2c333b9: The agent form lists GenerateImage while the org's image purpose has a target, and the model purposes pages offer image models for the image purpose and hint when none is mapped.
  
  A new member-readable route, GET /api/v1/orgs/:orgId/model-purposes/available, says whether each purpose has a usable model in the org (the image purpose also needs an object store, exactly as GenerateImage does), so the agent form gates GenerateImage for every member.
- Updated dependencies [089ee76]
  - @capybara-hq/plugin-sdk@0.1.0-rc.32

## 0.1.0-rc.42

### Minor Changes

- 429e837: Stage durable permission operation admission, fresh native operation facades and validated protocol adapters. Protocol activation remains gated on the coordinated caller and background migration.
- b3b3173: Persist authenticated device owner reports (migration 0156, `device_machines.owner_report`) through
  one owner writer fed by the staged v3 hello, policy frame, applied policy answers and statuses and
  the bind answer: a higher sequence is recorded, the same report is idempotent, a lower or
  conflicting one blocks new authority (`device.owner_report_stale`) until a valid current report.
  Full permission and restricted project reach are now independent: preview, browse admission,
  selected-project binding and directory expansions use the reach within the platform and org
  ceiling, Full execution uses Full permission. Restricted-only owner changes keep Full consent and
  Full work; removing Full revokes only Full work and resets consent. The device read view gains
  `ownerCeiling`; the local policy route accepts only an owner-ceiling narrowing (sent only to
  programs that report owner facts); the cloud device PATCH takes `ownerCeiling: {fullAccess}` with
  explicit confirmation for widening, session only. Protocol 2 summaries keep translating exactly.
- 0f34c66: Persist owner-session conversation permission selections and device-bound Full consent, with atomic first-message idempotency and shared authority-lock/epoch foundations. Provider execution and device protocol behavior remain gated on the later admission and provider integration.

### Patch Changes

- 8a84219: Fix the device relay's staged result check for `bindInstance`: it now validates the answer against
  the request it sent, so a bind against a protocol 3 machine no longer always fails.
- c5d2996: The file-preview bootstrap pin moves to rc.1 (capybara-hq/plugins#121): its THIRD-PARTY-LICENSES.txt covers the whole production dependency closure of the prebuilt bundles. The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins c9f2fc7, which only adds that release.
- ce94b4d: Stage profile-aware per-call directory and host grants, revision-fenced operation admission, and durable approval continuation. Production tool routing remains on the existing review path until scoped callers are enabled.
- ab911e3: The Redis-free CLI commands (`capybara admin create`, `admin grant`) and contexts over a borrowed pool
  start again: accounts depend only on the permission revocation writers, the event log skips its
  bus hint where there is no bus, and a borrowed-pool context has the outbox.
- dbac47e: Cloud devices record installed permission evidence: after creating an instance (in the same
  transaction as its handle), after a resume and whenever the recorded report went stale, the kernel
  reads the cloud provider's `permissionSupport` under the lifecycle lease and records it with a
  kernel-built identity (provider plugin and version, handle, generation, applied limits). The
  recorded permission context and operation admission now read a cloud device the same way as a
  local one: supported with its applied outer network once the evidence is current, unprobed while
  it is missing, stale or waiting for a desired limits change. A cloud device without an instance
  stays provisionable: its first managed call creates it and is then admitted.
- 47926ef: Cloud permission limits and retirement (B-12, B-22): reconciling a cloud device that must have its
  sandbox limits established again keeps any stricter boundary its instance is known to run (the
  owner Full ceiling and outer network are narrowed to it, never the instance widened), and a new
  every-minute worker sweep applies the remaining target through the provider's `update` under the
  lifecycle lease, which clears the marker without a file reset. A cloud instance applied in the
  OS sandbox mode reads Full access as unsupported. A suspended cloud instance whose retirement
  obligation holds only revoked managed starts is resumed and those starts are cancelled by their
  exact references instead of destroying the instance with its other tasks (migration 0159); a cancel
  that cannot be confirmed falls back to the destroy.
  
  Trusted attachment preparation accepts exactly the directory FetchAttachment writes for the call's
  root conversation (the shortened `attachmentsDir`), and a managed request refused before it was
  sent (its device connection changed) is recorded as a distinct `not_sent` failure: definite, never
  an unknown outcome, and replayed as the same typed refusal.
  
  The lifecycle reconcile never resumes an instance under an open retirement obligation and visits
  marked devices round-robin; an exact cancel resolves only the refs it stopped (a member added
  meanwhile, or by an older replica, reopens the obligation), a failed pre-resume cancel destroys the
  instance while still suspended, and only limits in force narrow a device's authority.
- 2ea4298: A cloud device can carry an explicit owner Full ceiling and outer network (migration 0154),
  snapshotted once from its old effective auto-mode authority under its exclusive lifecycle lease
  and device authority lock: old auto becomes Full on the open network (an empty allowlist under
  `egress: none`), old sandbox keeps its exact network, and known applied limits only narrow it. A
  snapshotted false stays explicit after a later widening, and the outer network caps the device's
  network. Unknown, stale, wider or pending applied limits block every operation with
  `device.permission_reconcile_required` until a file reset establishes them.
- 2256b24: The device hello can carry the host's OS boot identity (`bootId`; SDK `DEVICE_BOOT_ID_RE`,
  `isDeviceBootId`): `capybara-device` reports Linux's `boot_id` or macOS's boot session UUID (nothing
  otherwise) on the active and the staged hello. The kernel records it per machine from
  authenticated hellos only (a hello without one clears it); a local legacy retirement obligation keeps the boot its machine last
  reported and resolves once a current machine of the device (a re-login counts) reports another boot
  (the computer restarted). An obligation without a recorded boot never resolves by itself; the same
  boot from a new credential, a stale or replayed boot and a revoked machine are no evidence. A local device waiting for that restart
  answers `device.restart_required` ("Restart this computer to finish the upgrade").
  One whose computer never reported a boot identity answers `device.replace_required` (delete the
  device and connect the computer as a new one).
- 124eb1f: Staged protocol 3: the device binds an instance generation only through the authenticated
  `bindInstance` request. It checks its stored previous binding, verifies the installed manifest and
  refuses while another generation's work is live or uncertain, then writes the binding durably
  before enabling that generation's operation backend. An unbound session admits no operation; a
  restart recovers the same generation's journal only when the installed runtime is unchanged. The
  kernel names as previous binding only one the current machine acknowledged.
- a4974d5: The device view reports a cloud device's reconcile marker (`reconcileRequired`), its outer network
  and the exact networks Full access on and off give within it (`mode.outerNetwork`,
  `mode.fullNetwork`, `mode.sandboxNetwork`), and the effective owner Full access
  (`ownerCeiling.effectiveFullAccess`). A cloud ceiling PATCH before the migration is refused with
  the new `device.permission_not_migrated`, and ceiling changes (`device.owner_ceiling_changed`) are
  listed in the device's recent changes as `kind: "ceiling"` with their from and to.
  A local device's effective Full follows the mode admission derives (an older program without a
  report included). The Platform devices.list and devices.get report such a cloud device as
  `reconcile_required` with the reason and the next step (devices.reset-files).
- 09de26a: Add dormant versioned permission context schemas, pure history rendering and recorded-request drift diagnostics. Live permission producers and managed execution activation remain gated separately.
- 6429c80: Stage durable managed background launches: the full launch reservation (operation, input digest,
  run claim, task tag, instance generation, starting revisions, grant locator, network authority,
  retention and the project-rooted artifact path) is persisted before dispatch, an acknowledged start
  keeps its intent as revocable running authority with the exact typed reference, lost
  acknowledgements are recovered under the same identity, and stop or ceiling races owe an exact
  cancellation instead of a relaunch. The protocol-2 background launch remains the active path.
- 3069b5d: Revoked background tasks are now cancelled by their exact execution reference: the revoke worker
  stops the affected task with the five-second grace and acknowledges the revocation only after a
  verified stop or exit. A pending cancellation, an unreachable instance or lost supervision keeps it
  owed, with backoff. A task that finished lost now retires its running authority and owes that exact
  cancellation, and the obligation survives the removal of the task row. A retried start of an
  acknowledged operation reuses its recorded starting authority.
- c9fde6f: Add explicit startup CAS activation of resolved permission configuration with bounded PostgreSQL
  cancellation, idempotent retries and atomic semantic revocation. Ordinary stale restarts cannot replace
  active deployment authority. Expose the start-only `--activate-permission-config` operator option.
- 2655a98: Full permission replaces the auto-mode switch in the public platform and org configuration:
  `devices.fullAccess` (`CAPYBARA_DEVICES__FULL_ACCESS`), the deployment setting `devicesFullAccess`
  (`{ permission }`) and the org setting `fullAccess`. The old keys (`devices.autoMode`,
  `devicesAutoMode: { mode }`, org `autoMode`) are still accepted with the same values and keep
  their source's precedence; an old and a new key that differ are refused. The permission
  configuration publication moves to projection version 2: the first start converts a released
  version 1 publication and the stored settings keys in one transaction (format only, nothing is
  reset or cancelled), and a semantic difference still needs `--activate-permission-config`. Until
  the old inputs are removed, readers take the narrower of the old and new stored keys and org
  writes carry the old key along, so nothing stored as off reads as allowed. Old replicas fail the
  operation barrier after the conversion, but their settings writes are not fenced: stop every old
  replica before the first new replica starts.
- cdf5abd: Staged instance binding (fix round 1): one operation supervisor owns a device's journal at a time,
  so binding a new generation drains the old backend, re-checks unsettled work after its last await
  and disposes the old supervisor before the new one reads the journal. Bindings are stored per
  device with the machine credential; the kernel names as previous the last binding it committed for
  the machine, so a lost answer, a re-login or a shared state directory no longer deadlocks the
  chain. Old binding records are pruned; the environment fingerprint covers every module the Python
  helpers import.
- e366658: Staged instance binding (fix round 2): a binding compares the environment fingerprint with the
  device's latest installed binding, so an environment change across a generation whose answer was
  lost still resets Full consent; a binding committed before a re-login follows the active machine
  before it is sent. The bundled device runtime carries the Apache-2.0 modification notice of the
  patched sandbox runtime and refuses optional or platform-specific packages.
- c94c7c4: Dormant (the activation gate stays off): once the permission context is activated, a run start's
  project knowledge read is a set of kernel reads under the run's claim while it is queued, each
  narrowed to the project root, its `AGENTS.md` and its `.agents/skills`: with a restricted
  read-only scope whenever the runtime enforces one, whatever the conversation's profile (a symlinked
  `AGENTS.md`, skill directory or `SKILL.md` pointing outside the project is then no longer read);
  under the conversation's Full access only on an isolated Full-only runtime (a cloud device, a local
  machine in its Docker mode); and not at all on a host machine without restricted enforcement (the
  project is recorded unreadable with the reason). A person's `/project:<skill>` renders a stub that
  tells the agent to load the skill with `Skill` instead of reading the device at send time; an agent
  without `Skill` lists no project skills and is refused (`skill_tool_off`). The device project
  picker starts a stopped device for its owner before browsing it, and answers `device.not_running`
  (409) when the instance stopped in between. Admission's working root falls back to the workspace
  exactly as the command review does (no usable project snapshot, a root outside the reach or above
  the home), with one shared project reach rule. A refused background start keeps the kernel's
  reason in the task, never the provider's message. With the gate off nothing changes.
- 22617f8: Legacy background retirement barrier (dormant until the paired activation): a durable legacy-launch
  freeze, published under the platform authority writer, that every SID background launch checks
  right before it dispatches; durable retirement obligations per device, provider and exact instance
  generation for every legacy task row whose processes may still exist and for revoked managed starts
  on an incarnation that no longer runs. Every sandbox lifecycle acquisition (use, resume, rebuild,
  provider switch) and the local instance bind check them under the exclusive lease: a cloud
  incarnation is retired only by its provider's confirmed whole-instance destroy (files kept), a local
  or unverifiable one stays quarantined and the device unavailable. A worker job enumerates, retires
  and settles them with backoff. Migration 0157.
  The freeze enumerates before it returns and the gate enumerates each device it serves, so neither
  depends on the worker; once frozen, lost-task kills by SID stop and their marks are kept. Legacy
  polls, stops and reads by SID and staged browsing are refused on a device under an obligation (exact
  managed drains go on). A launch records the exact incarnation its dispatch was admitted for.
  A cloud obligation that names no incarnation resolves once the device's current instance is
  destroyed with confirmation (no earlier provider's instance kept, recorded under the freeze); one no
  evidence can cover answers `device.recreate_required`. Obligations of deleted devices become
  `abandoned` (reported apart; `cleanRetirement` requires none).
- 87886a2: Stage the consumers of managed background tasks: TaskOutput reads retained positional output by
  the task's exact reference with a persisted byte cursor, a 4,096-byte parser history and bounded
  multi-read assembly (whole characters on a live stream, replacement decoding at a verified end);
  the HTTP output assembles the suffix ending at its probed total; TaskStop, the poller and the
  finish use exact status, tail and stop with the five-second grace, keep already-exited, stopped,
  cancel-pending and lost distinct, finish exactly once and retain uncertain records past pruning.
  A same-call start retry no longer races scheduled recovery or starts a stopped task. Legacy
  protocol-2 tasks are unchanged and the managed path stays unwired from Bash.
- 243109f: Builtin tools are ready for the permission activation: once the one activation gate is on, Read,
  Write, Edit, Glob, Grep, Deliver, foreground and background Bash, FetchAttachment and Skill enter
  their device only on the managed route, recording the marked device paths before their callback
  and running every provider call as a managed operation (a background command through the managed
  launch). Every reviewed call carries the root it was judged against, the workspace included, and
  fails as stale before anything runs when the held device context names another root. A refused
  Full access (off by policy, or above the device owner's ceiling), an operation outside the admitted
  scope, a profile the device cannot enforce and an operation of unknown outcome are actionable tool
  errors in the kernel's own words, never the provider's. Managed operation results holding a NUL
  or a lone surrogate (Glob and Grep output) are retained in chunks instead of failing in jsonb.
  With the gate off nothing changes.
- 587dbd0: Dormant (the activation gate stays off): once the permission context is activated, the kernel's
  device callers outside the tools stop using the raw sandbox use. Adding a device project and its
  suggestions go through the owner browse; the kernel's file read for `agents.register-skill` is a
  managed operation of its tool call under the run's execution claim; and a background task launched
  before activation is neither read, polled nor stopped by a raw command (its device waits for legacy
  retirement, and reading a running one's output says so).
  With the gate off nothing changes.
- Complete dormant managed output transport with strict positional ranges, authenticated connection capacity negotiation, and original admitted execution grant provenance. Protocol 2 remains active pending the coordinated runtime cutover.
- 28ff1e5: Owner report fixes: a late, lower-sequence report from a policy frame, answer, status or bind
  answer is ignored instead of blocking the device (only a hello regression or a conflict blocks);
  unblocking with the same Full permission resets no consent; every carrier records its connection.
  The cloud owner-ceiling PATCH is refused until the device's permissions are migrated, and widening
  also checks the provider. Platform, org and publication Full-off writers revoke running restricted
  work outside the machine's roots; working roots outside the workspace follow the project reach.
  `capybara-device login` resets the owner-report sequence; `ceiling set` decides widening under the
  policy lock; `ceiling show` and `mode` explain the project reach on the current protocol.
- 8f5af77: Permission admission on a local device now reads the same runtime report and applied environment
  verdict as the recorded permission context: whenever the context withholds its scope (unprobed or
  unsupported runtime, no installed binding, a stale identity, machine or roots), admission refuses
  with the same reason. Cloud admission keeps its rule until installed cloud evidence exists. The
  managed device context writer refuses an actor who is no longer an active member, with the
  recorded context's predicate. An ordered authority prelude now runs inside the run fence, after
  the org row and before the conversation rows, so a tool call's permission locks can no longer
  deadlock with offboarding, org deletion or org settings writes, which hold the org row before
  taking the org permission lock. The permission activation gate stays off.
  
  Permission configuration publication locks the org rows its key conversion writes before the
  platform permission lock. The permission context and managed device context writers refuse
  without the run's inherited fence, and permission read locks inside a fenced transaction are taken
  only in its ordered prelude. Admission refuses an inactive actor like the context. Conversation
  deletion takes its root permission lock as an ordered prelude.
- 37da07e: Extract shared permission facts and authority modules without changing execution behavior. Initialize first-message root epochs only for the winning conversation insert.
- 46c6a52: Ceiling writers a Platform operation reaches from a tool step (device deletion, device project add
  and remove, org settings narrowing Full or the cloud network, account status changes, the platform
  Full switch) take their permission authority write lock in the run's ordered prelude, after the org
  row and before the conversation rows, so they no longer deadlock with a prelude-first reader of the
  same tree. Inside a fenced transaction every new permission authority lock, read or write, taken
  after the fence's rows now fails with a typed internal error (`PermissionLockOrderError`).
  
  A network ask's device change settlement (the always decision and the `device-op-resolve` job)
  takes the machine's device lock before the ask's conversation; the cloud permission snapshot
  locks the device row before the device lock; an admin network allowance add locks the target org's
  row before the super admin lock.
- 6454e51: Add the dormant recorder of the model-facing permission context: one authority projection shared with operation admission (`SandboxOperationAuthority.readContextLocked`, no call, grant expansion or provider effect), an applied-environment reader over the installed local instance binding and its current runtime attestation, and `PermissionContextRecorder`, which appends a `permission_context` snapshot only when the persisted log's latest one differs, under the ordered authority locks and the run's execution claim. Its failures are named run errors (`run.permission_context_*`, with zh and en copy); it refuses replay conversations. Nothing in production calls it until the request boundary and the managed tool path activate together.
- e826cf6: Add the recorded permission context request boundary: every agent-history request construction (a retry, a fallback, the rebuild after a forced compaction, wrap-up) records the root's current permission context and builds from the complete log read after it; a revoked execution reaches the run worker unchanged and every other failure ends the run with a named `run.permission_context_*` error before anything is sent. Full-run replays now feed the target run's recorded context into generated requests. The managed device context writer records marked device paths before a managed operation's preparation and user callback, checked against the held instance, generation and installed binding. Both live producers stay dormant behind one activation gate until the paired runtime cutover. With the gate on, legacy sandbox routes refuse rather than write old-mode device paths, and a device without an installed runtime binding reports the managed path as unavailable. Independent of the gate, a revoked execution inside a model attempt now ends the step at once with the original error instead of being classified as a provider error, retried or sent to the fallback model.
- 012f74e: `capybara permissions cutover report | freeze | snapshot` drive the permission runtime cutover. The
  report shows the pre-checks (local devices without a boot identity, cloud devices with unknown
  incarnations), live replicas on another version, legacy rows only an old unfenced replica writes, the
  freeze, the retirement obligations and the cloud snapshot's progress. The freeze returns only once
  its enumeration settled and records it (migration 0158); the snapshot runs the new cloud snapshot
  driver behind that barrier, under each device's lifecycle lease, idempotently and resumably. The
  report and the freeze need PostgreSQL only; `--json` prints machine-readable output.
- af94040: Refuse unsupported recorded permission context markers the same way in request building and replay diagnostics, report a corrupt recorded permission context in a case snapshot as `eval.snapshot_invalid` instead of a provider error, and share the sandbox host coverage rule with the permission context schema.
- dd6d426: Prepare recorded-only full-run replay of the permission context: a recorded feeder for the target run's permission context events (sparse request coordinates, persistent idempotency), the structural removal of any live permission recorder from replay loop dependencies, original-coordinate drift reported as `permission_profile_changed` (with zh and en labels), and verbatim copies of recorded command reviews and managed device paths. The request boundary that invokes the feeder stays dormant until the paired activation.
- 0cdecf3: The sandbox service refuses every acquire of a device that carries the permission reconcile marker
  (raw use, managed operations, trusted preparation and owner browsing) under its lease and before
  any provider call. On the staged v3 path the exclusive lifecycle holder binds the committed
  instance generation before it downgrades: shared use waits for an installed binding, a lost reply
  is resent with the same binding id by the next use, an open legacy obligation means no bind, and
  two replicas send one binding. Protocol 2 registers no binder and never binds.
  A local instance committed before the binder existed gets a new bound generation, owner browsing
  of an unbound instance fails closed, the cleanup a resume or create owes runs before the bind, and
  the reconcile marker and a failed instance binding reach the model as actionable tool errors.
- d41a57f: The staged (protocol 3) device path is wired on the kernel side, still dormant behind the protocol
  gate: a staged hello and policy frame are recorded with their connection id, a revoked machine gets
  a protocol 3 `stop` fenced to that machine and its operations a `revokeOperation`, the staged
  `@local` provider queues no broad kill and registers its instance binder, a local narrowing goes as
  a v3 `policy` op carrying an owner-ceiling narrowing (audited once), and only the gateway's own
  marker says a request was not sent.
- fe24223: Staged device protocol 3 gains the private `bindInstance` lifecycle request and its strict answer
  parser (`BindInstanceRequestV3`, `BindInstanceResultV3`, `DeviceRuntimeIdentityV3`). The kernel
  allocates each instance generation from a durable per-device high-water mark (no reuse after a
  deleted row, a clock rollback or two creates in one millisecond), commits an awaiting binding for a
  local instance and installs its runtime report only from the verified post-commit bind answer. A
  bound hello re-reports only the installed identity; a changed identity stops admission, and a
  changed environment resets Full consent. A reconnect no longer resets Full consent because stored
  roots came back in another key order. Protocol 2 stays active.
- 61ca73e: A staged (protocol 3) device request held under an operation identity that the gateway refused
  because the machine's connection changed before it was sent is now a definite pre-effect failure
  (`DeviceRequestNotSentError`, a scope refusal), never an unknown outcome: the operation is recorded
  as failed, a background start settles as not started, and a retry of the same call keeps the same
  operation identity without an unknown outcome. A recovery whose own request was not sent keeps the
  start unknown and tries again later, since it proves nothing about the first dispatch.
- bcb5d96: The permission configuration startup transaction's idle-in-transaction bound is 5 s (statement and
  lock bounds stay 500 ms): a client pause of half a second (OS scheduling, GC, CPU throttling) no
  longer fails the kernel start, while a stalled process still cannot hold the platform permission
  lock for long.
- Updated dependencies [2256b24]
- Updated dependencies [429e837]
- Updated dependencies
- Updated dependencies [54efba6]
- Updated dependencies [9777d14]
- Updated dependencies [a9626ee]
- Updated dependencies [fe24223]
  - @capybara-hq/plugin-sdk@0.1.0-rc.31

## 0.1.0-rc.41

### Patch Changes

- 2e95df3: New deployments get the official file previewer: `@capybara-hq/plugin-file-preview` rc.0 is a builtin bootstrap plugin (code, zip, xlsx, docx, pdf, svg and html previews in the conversation's right panel). The marketplace pin and the sandbox-docker build contexts move to capybara-hq/plugins 7b9ad17, which only adds that plugin.

## 0.1.0-rc.40

### Patch Changes

- a9b728b: Bootstrap plugins move to the official marketplace at 662be35: connector-mcp rc.11, connector-openapi rc.12 and deepseek rc.10 request org-set hosts through `ctx.net.fetch`; the other preinstalls and the sandbox-docker build contexts follow the same commit.

## 0.1.0-rc.39

### Patch Changes

- c14f7ff: Files a person sends with a message join the conversation's files: `GET …/conversations/:id/files`
  lists them with the delivered files, newest first, marked `origin: "uploaded"` (each delivered file
  is `origin: "delivered"`), and the content, previewer, preview and embed-token routes accept their
  ids. Only ready chat uploads bound to that conversation in that org count, read under the
  conversation's access as before. An attachment whose stored object no longer matches the size and
  etag finalize recorded is `removed` and refused by the content, previewer, preview and embed-token
  routes. Sending a message with files publishes `changed: files`. On the web, a sent file opens in
  the right panel once listed (it downloads until then; images still zoom in the thread), its chip
  has a download button, and uploaded files are marked 上传 / Uploaded in the file switchers.
- Updated dependencies [d5d0e76]
  - @capybara-hq/plugin-sdk@0.1.0-rc.30

## 0.1.0-rc.38

### Minor Changes

- 23f7d29: `ctx.net.fetch` for extensions: the kernel's guarded client (`safeFetch`) with a per-call policy
  (the org's allowed internal endpoints when `orgId` is given, public addresses only otherwise,
  `net.httpsProxy` / `net.noProxy`, `net.allowInsecureLoopback` for tests). Loopback is refused
  whatever the allowances, link-local and the cloud metadata endpoints `100.100.100.200` and
  `fd00:ec2::254` always (also for marketplace downloads). Redirects: `redirect: "manual"` returns
  the 3xx, otherwise `net.redirect`. Refusals reject with the SDK `NetDeniedError`. A plain-http
  URL to a host the org allows only as a hostname entry is refused with a hint naming the
  `http://host:port` origin entry that would allow it.
- b55e386: Org network allowance routes: the super admin lists, adds and removes an org's internal endpoints
  at `/api/v1/admin/orgs/:orgId/network-allowances` (404 `org.network_allowance_not_found` for an id
  the org does not list; an add through a personal access token or the Platform tool is refused with
  `org.network_allowance_widen_not_allowed`: only a person widens), org admins read their org's list
  at `GET /api/v1/orgs/:orgId/network-allowances`; Platform operations `admin.org-network-allowances`, `admin.org-network-allowance-add`,
  `admin.org-network-allowance-remove` and `orgs.network-allowances`. The audit logs label the two
  allowance actions.
- ac345b2: Org network allowances: a per-org list of internal endpoints (hostname, `*.domain`, IP, CIDR or an
  origin `http(s)://host:port`) stored in `org_network_allowances` (migration 0145), audited
  `org.network_allowance_added` / `org.network_allowance_removed`, with the error code
  `org.network_allowance_invalid`. Link-local, loopback, unspecified and IPv4-embedding IPv6
  addresses are always refused, `localhost` names too, and so are wildcards over a public suffix.
  New config `net.allowInsecureLoopback` (testing only).

### Patch Changes

- c7534e0: The core connector fixtures (`fake-connector`, `fake-openapi`) request through `ctx.net.fetch`
  with the call's `orgId` and no longer take an `allowInsecureLoopback` deployment config: test
  kernels set the kernel's `net.allowInsecureLoopback` instead (`testKernelConfig` and the replica
  runner do). The `net.*` config descriptions state that the switch lifts every loopback refusal and
  that an org's allowed internal https hosts must be listed in `net.noProxy` when `net.httpsProxy` is
  set.
  Their endpoint schemas accept http and https; `ctx.net` decides reachability at request time.
- 9d7f620: The runs of one org append in parallel: the run loop's own writes (event appends, model output and
  usage, checkpoints, the suspend) are admitted under a shared transaction-scoped advisory lock per
  org instead of the org row lock. Every other fenced write, and every write inside a tool step,
  still takes the org row first, so tool steps stay serialized per org. Org deletion and offboarding
  take the advisory lock exclusively first, so they wait for the admitted writes and are not starved
  by them.
- Updated dependencies [9c0d52e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.29

## 0.1.0-rc.37

### Patch Changes

- d522c01: `ModelRequest` gains an optional `purpose` (`"compaction"` on a conversation summary call). The
  compaction request is identified by it instead of a `CAPYBARA_COMPACTION` marker in the system
  prompt, so real providers no longer receive the marker; model-fake keys its summary reply on it.
- c0a1184: Design review fixes: release-candidate tool keys in frozen sub-agent definitions are rewritten
  (migration 0144); readiness counts only the model services an organization can see and turn on; the
  notice of an unreadable template skill is shown with the sub-agent's task; a process that swallowed
  a fatal event stops gracefully and exits 1; a switch-on whose install vanished answers a retryable
  conflict; the web labels the git push policy audit action, enables a disabled model service from
  `/admin/models`, repairs an unreadable forbidden list from its notice and shares one Load more.
- 8f1950d: Drop the `legacy_format` extension status and the `catalog.legacy_format` / `extension.legacy_format`
  error codes: a package without `.capybara-plugin/plugin.json` is refused as an ordinary invalid
  package whose message names the expected manifest path.
- 4e871ad: More release-candidate compatibility removed before 0.1.0: the deprecated
  `POST /api/v1/orgs/:orgId/conversations/:id/queue` alias is gone (send with `…/messages`).
  Migration 0140 removes the history-only forms of agent definitions (an enabled `tools` list,
  `skills.orgSkills` / `skills.pinned`) from agent versions, logged sub-agent definitions and eval
  snapshots, fills both lists of every logged follow-up narrowing and drops `selectedSkills` from
  agent template versions; the kernel no longer reads those forms. Saving an agent with a policy for
  a builtin that no longer exists (`SkillWrite`) is now refused like any unknown key instead of being
  dropped silently.
  Migration 0141 deletes the plugin install ledger rows of org skills and agent templates without
  plugin provenance (shared by the org as its own items, or its own rows an old install added a
  version to; recorded before ruling P3-46); the uninstall no longer checks for promoted rows.
  Log events no longer accept the shapes of older logs: `compaction_summary` requires `savedTokens`
  and `step`, `compaction_failed` requires `step`, and `approval_requested` requires `requestedFor`
  and `approverRole` (each nullable); the web reads `savedTokens` as always present.
  Migration 0142 fills those fields on rows logged before they existed (`savedTokens` 0, `step` from
  the run's compaction usage, the approver fields from the approval row).
- e30fef0: No compatibility with release-candidate data before 0.1.0: migration 0139 rewrites the old tool
  keys left in agent versions and templates, deletes the tool grants migration 0063 could not map and
  renames the pre-rename connector audit actions (`app.created` and so on), and the kernel drops the
  readers that mapped them on every load (in-flight old tool keys, the eval replay mapping and
  `legacyKeyMatch`, the `tools.legacy_key_unmapped` startup notice, the audit action aliases). Also
  removed: the removal of retired BullMQ job schedulers at worker start, the reading of a second
  `cap_rt` cookie (the one on the old `/api/v1/auth` path is only cleared), the warning about the retired `CAPYBARA_SUBAGENTS__MAX_CONCURRENT_PER_RUN`
  variable, `aliasOf` in `GET …/conversations/:id/tools`, and the run context's fallback for messages
  that recorded no zone or language.
- c122975: `model-provider@1` is removed before 0.1.0 (no plugin provides it): the SDK drops
  `ModelProviderV1`, `ModelInfoV1`, `ModelRequestV1`, the `@1` constant
  `MODEL_PROVIDER_EXTENSION_POINT`, the deprecated `ModelInfo.capabilities.effort` and
  `ModelRequest.effort`; `EXTENSION_POINTS["model-provider"].majors` is `[2]`, so the kernel refuses
  to load a plugin providing `@1`, and its `@1` adapter is gone. `MODEL_PROVIDER_EXTENSION_POINT_V2`
  stays the constant to provide. The conformance suite in `@capybara-hq/testing` runs only `@2`
  targets: `ConformanceTarget` no longer has `contract` (drop `contract: 2`; `plugin` is required).
  The kernel's model list cache keys no longer carry the contract major.
- dbfed21: Org admins set a connector's default git push policy (allow / ask / deny) on its settings page, the
  new `PUT …/connectors/:connectorId/git-push-policy` route or the Platform operation
  `connectors.set-git-push-policy` (which may only tighten it). Members see their standing push
  decisions per repository on the connector's permissions sheet and can clear them.
- 4992759: Plugin installs drop the unused `upgrading` status: migration 0138 turns any such row into
  `installed` and tightens the status check; the kernel reads one set of live install statuses.
- 9077604: Add `capybara secrets rewrap`: after a master key rotation it rewraps every org data key and pending
  initial password sealed with a key in `masterKeyPrevious` with the current `masterKey`, in batches,
  idempotently, printing counts and never a key. The kernel's `rewrapDataKeys` becomes
  `rewrapToCurrentMasterKey` (batched, both tables, checks every key in use first) plus
  `rewrapMasterKeys` for the CLI. The deployment guide has a zero-downtime rotation runbook.
- 3ee2265: `model_call.request.toolsOmitted` records that the kernel left a step's tools out because the model
  has no tool support; the tool-change notice reads it instead of matching the reminder text.
  Pinned skills are gone from request building: `skills_catalog` has no `pinned`, the pinned blocks
  and notices are no longer rendered, and the `pinned_changed` drift reason is removed.
  `model_call.request` requires `tools`, `params`, `absorbedUpToSeq` and `maxOutputTokens`, and
  records `media` with `mediaBudgetBytes`; request building, compaction and the web no longer treat
  a call without `absorbedUpToSeq` as having taken in everything before it, and step replay no longer
  refuses such recordings (`eval.recording_unsupported` is gone).
  Migration 0143 fills those fields on `model_call` rows (and eval snapshots) logged before they
  existed, with the values the old readers assumed: `absorbedUpToSeq` the call's own seq, no tools
  marked `toolsOmitted`, empty `params`, and the default media budget where `media` was recorded.
- 0543a28: A model provider is now on in an organization only when the organization enabled it (its extension
  switch on, or a required bootstrap plugin), like every other extension. A provider an organization
  never enabled is absent from its model lists and catalog and resolves to `agent.model_unavailable`
  ("not enabled in this organization").
  Org readiness (`GET /orgs/:orgId/readiness`, `agents.readiness`, computed once in
  `ReadinessService`) answers `modelProvider: "org_fixable"` with `orgFixableProviders` (each provider
  with its reason: `not_enabled`, or `needs_config` when it is on but waits for the org's own config)
  when an org admin can make a provider the platform offers usable, and `none` when only the super
  admin can help.
- 09965db: Org admins can read their organization's audit log: `GET /api/v1/orgs/:orgId/audit` (keyset paged,
  optional action prefix, never an event's detail), the `orgs.audit` Platform operation and the
  organization settings page 审计日志 / Audit log. The super admin's `GET /api/v1/admin/audit` takes
  an optional `orgId` and both routes an optional `action` prefix.
- a7ce103: Org security settings fail narrow: an unreadable stored `sandboxToolPolicy` reads as `ask` and an
  unreadable scheduled-task `forbiddenTools` list fails unattended runs and refuses new task grants
  (both logged with the org id) until an org admin saves it again; the settings page shows a notice
  and its Save repairs the list, and unrelated settings writes no longer reset it to empty.
- 001648a: Share one run-liveness helper across run queueing, the execution fence, the orphan check and
  deletion, and stop only the live conversations of a deleted organization, recording the
  `org_deleted` stop reason.
- 2882379: An outbox job id reused with different data now fails the caller's transaction in every
  environment, and the dead-letter list pages by `(dead_at, id)` with `next` while retry and discard
  take the super admin lock.
- 8f02aba: Replay guarantees zero drift only for logs written by the current format: the frozen
  release-candidate texts and the drift reasons `legacy_event` and `text_inline_threshold` (a log
  recorded before the 8 000-character text inline threshold) are gone. The line
  restored after a compaction now reads "Skills invoked earlier in this conversation", since it also
  names the template skills the kernel writes at a sub-agent's start.
- e6ac5dc: Honour a provider's retry-after on the same model for up to 5 minutes (and within the run's
  remaining deadline) instead of failing or falling back after 10 seconds.
- 5f9a8a8: Owe a plugin's scope sync from its extension's deploy (enable, upgrade, approval) and the import
  commit instead of a post-deploy add, a delayed backstop and an in-process reconcile wait; fan an
  item's sync out to one job per chunk of orgs, all scope jobs sharing one BullMQ retry policy.
- 0a76603: The kernel config is strict: an unknown key anywhere in the file, Nacos or `CAPYBARA_*`
  environment variables fails startup with `unknown config key <path>` instead of being dropped.
- 3324504: A process that swallowed an unhandled rejection or uncaught exception now answers `/readyz` with 503
  at once, stops gracefully (the SIGTERM drain) and exits with 1, so any restart policy replaces it
  (`/healthz` stays 200).
- 154bfef: Start a template sub-agent with its skills written as skill invocation messages instead of a
  preamble line asking it to load them; the web shows them with the sub-agent's task.
- 243734a: A run that completes while the previous title attempt is still queued or calling the model no longer
  enqueues a second title call for the same conversation.
- c452bfe: An org's new plugin version applied at once, and the platform's import-and-update, no longer owe
  a scope sync from the import's commit: the update that follows owes it with its own commit. The
  early sync ran while the update moved the extension, installed the old version in the owner org
  mid-update and made the update refuse its own preview (`plugin.upgrade_stale`).
- Updated dependencies [d522c01]
- Updated dependencies [c122975]
- Updated dependencies [303e6fb]
- Updated dependencies [874b346]
- Updated dependencies [4c9cc0c]
- Updated dependencies [794a77c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.27

## 0.1.0-rc.36

### Patch Changes

- d9636b0: Setup checklist: when the platform offers a model provider the org can switch on or configure
  (the preinstalled providers are opt-in per org), org admins and super admins go to the org's
  extensions page (model tab) instead of being told to wait for a super admin; readiness gains
  `orgCanAddModel`.

## 0.1.0-rc.35

### Patch Changes

- c412cf3: Fence replaced conversation executions, stop deleted organization and conversation runs, serialize
  partial model selections, reject truncated compaction scratchpads, reconcile missed stream events,
  and recover runs fairly with localized, actionable failures for exhausted job delivery.
- fb9afe0: Carry current mode ceilings on local stat and readFile requests so project context loads before
  any command and reads cannot inherit a stale wider command decision. Device protocol v2 requires
  a matching kernel and device upgrade; existing credentials and device files remain valid.
- Updated dependencies [5408b24]
- Updated dependencies [fb9afe0]
- Updated dependencies [5408b24]
- Updated dependencies [5408b24]
  - @capybara-hq/plugin-sdk@0.1.0-rc.25

## 0.1.0-rc.34

### Patch Changes

- abf2e18: The sandbox-docker bootstrap pin moves to rc.16 (capybara-hq/plugins 85aaf65): a cloud Docker device
  answers the `list` and `scan` calls, so its projects can be added and scanned from the device page.
  The compose sandbox build contexts point at the same commit.
- a6b1441: An organization's sandbox network follows the platform: it stores the hosts it adds and drops
  (`cloudNetwork: { mode?, base?, extraHosts?, excludedHosts? }`) instead of a copy of
  `sandbox.limits.allowHosts`, and approving a network request adds only the requested hosts, so
  platform changes keep reaching it. The new `sandbox.limits.orgHosts: within` makes the platform
  allowlist a ceiling organizations cannot go beyond (default `extend`). The settings responses carry
  the computed `effectiveNetwork`; `deployment.cloudNetwork` is now `{ allowHosts, orgHosts, off }`.
  Migration 0134 keeps each organization's current list exactly; see docs/deploy/upgrade.md.
- a5a4c79: Creating a scheduled task with a yearly or rarer cron (`0 3 1 1 *`, `0 3 29 2 *`) no longer fails
  with an internal error: the gap sample stops where the cron library stops looking ahead (8 years)
  instead of throwing.

## 0.1.0-rc.33

### Minor Changes

- 19506a3: A conversation can work in a project on its device: the agent reads the project's `AGENTS.md` and
  skills at every run start and works inside the project's directory.
  
  - **Projects**: kept in PostgreSQL (`device_projects`, migration 0133), the same for a local machine
    and a cloud device, at most 100 per device. Owner-only routes under
    `/api/v1/orgs/:orgId/devices/:id/projects` list the projects the device's current mode can read
    (the others are hidden, not deleted), add one (`{ path, name? }`: `path` relative to the workspace
    in sandbox mode and on a cloud device, to the owner's home in auto mode; a path holding the
    owner's home is refused as `device.project_path_too_broad` before the device is used; the device
    is asked with `list` first), remove one (idempotent) and ask the device for suggestions
    (`/candidates`, one `scan`). Each route has a Platform operation (`devices.list-projects`,
    `devices.add-project`, `devices.remove-project`, `devices.project-candidates`). The `@local`
    provider forwards `list` and `scan` to machines that announce `projects`; a machine's hello `home`
    is stored with it.
  - **Binding**: `POST /conversations` takes `project`, a project of the conversation's device that its
    owner may read now (not one a later reported home puts above the home); the binding
    (`conversations.project_name` / `project_path`) never changes, and the conversation view carries
    it with the latest project state.
  - **Knowledge**: a bound conversation's run start reads the project's `AGENTS.md` (64 KiB) and its
    `.agents/skills/` names and descriptions (100) through the device and records a `project_root`
    event when anything changed; a project removed from the device (its name and path no longer
    kept), gone, outside the mode (or above the owner's home), unreadable or unsupported is recorded
    as unavailable and the conversation continues in free mode. Each event renders at its
    position as a system message (after the agent's own instructions, which win on a direct conflict;
    the skills listed as `project:<name>`), and the latest one follows a compaction summary again. A
    sub-agent's run copies its root's snapshot; full-run replays copy the run's events as recorded.
  - **Working root**: a bound conversation's `Bash` runs in the project root, `Glob` / `Grep` search
    there by default and relative file paths resolve against it; the command review takes it as its
    workspace and judges home-level sensitive paths (shell rc files, SSH, credentials, launch agents
    and the like) in any case against the reported home, the working root's home and the device
    workspace's home, so a project outside every home still protects the owner's; every command ask
    records the working root it was judged against. A root above any home (`/`, `/home`, `/Users`
    in any case) or outside the workspace in sandbox mode falls back to the device's workspace.
  - **Project skills**: `Skill` loads `project:<name>` by reading its `SKILL.md` on the device (a
    sub-agent from the copy it was shown; a `SKILL.md` that is not UTF-8 is never listed); the `/`
    menu lists them with `source: "project"`, and a person's send reads the file first, refused with
    `skill.project_unavailable` and its reason (an IM channel answers with the reason and posts
    nothing). The `project:` prefix is reserved.

### Patch Changes

- 4ea1d3f: The command review no longer asks for reading the global git config: `git config --global --get…`,
  `--list` and the `get` / `list` subcommands are plain git commands, as `git config --list` already
  was. Setting, unsetting, editing or renaming in the global or system config still asks
  (`ask.shell-config`).
- Updated dependencies [ed795c4]
  - @capybara-hq/plugin-sdk@0.1.0-rc.24

## 0.1.0-rc.32

### Patch Changes

- 220a782: Breaking for route authors: every `permissions.http` entry declares `access` (`public`, `embed`,
  `member` or `admin`) instead of `public?: boolean`. A route handler is called with the caller the
  kernel resolved (`ctx.http.route(method, path, (req, caller) => ...)`, `RouteCaller`); `member` and
  `admin` routes mount under `/plugins/<name>/orgs/:orgId<path>`, `embed` routes live under `/ui/`,
  and an embed contribution's `path` must be declared as a `public` GET. An `embed` caller carries the
  token's `exp` (Unix seconds), so a long-lived handler can end when the token does. The
  `@capybara-hq/testing` fixtures declare access. `capybara-plugin check` fails a manifest whose route
  has no valid `access`, and plugin import refuses it. Existing deployments must re-approve every
  extension that declares routes, because the approved permissions change.
- Updated dependencies [220a782]
  - @capybara-hq/plugin-sdk@0.1.0-rc.23

## 0.1.0-rc.31

### Patch Changes

- 5e3cee2: Auto mode correctness (auto mode hardening spec §3, §5). Approving a network request adds its
  hosts without turning an open cloud network into an allowlist. `platform.me` reports a new
  device's mode and network from `effectiveDevicePolicy`. `sandbox.tiers`,
  `sandbox.limits.devHosts` and `sandbox.limits.egress: "open"` in the loaded config now fail
  startup with an error naming `devices.autoMode` and `cloudNetwork`; the startup warning fires when
  the sandbox provider sets `refuseOpenNetwork` while an org can be on the open network. A cloud
  device's owner may send it back to auto (`PATCH /devices/:id { mode: null }`, web session only;
  an API token gets `device.mode_requires_session`), and the device view names the network sandbox
  mode gives it (`mode.sandboxNetwork`). The device page confirms a cloud device's mode switch in
  a dialog naming the network it will reach, and a card that cannot be chosen says why. The
  open-network refusal text is provider-neutral.
- 54d9c50: The sandbox-docker bootstrap pin moves to rc.15 (capybara-hq/plugins 08074e9): the egress proxy
  refuses the Azure WireServer address and the deployment's `deniedCidrs`, and an open-public
  instance made before `refuseOpenNetwork` is recreated. The compose sandbox build contexts point at
  the same commit.
- 96d1df3: The command review closes routes its rule table let through. Inline interpreter code (`python -c`,
  `node -e`, `perl -e`, `deno eval`, …), code fed to an interpreter on stdin or from a URL, packages a
  runner fetches (`npx`, `pnpm dlx`, `uvx`; known development tools stay allowed) and files the
  conversation itself wrote are now `unsure` (the classifier decides, else the person is asked).
  Destroying `/`, the home directory or a parent of the workspace is denied for every program —
  `mv`, `chmod -R`, `chown -R`, `find -delete`, `rsync --delete` as well as `rm`. Links to paths outside
  the workspace ask, links to credentials ask every time. `gh api` writes ask. More credential files
  are secret paths (`~/.npmrc`, `~/.pypirc`, `~/.vault-token`, shell history, …).
  
  Session grants (「本会话允许同类」) now allow a line only when every class it asks about is granted
  and nothing in it is unsure, are never consulted in unattended runs, and come in finer classes:
  `ask.rc-files` splits into `ask.shell-config`, `ask.persistence`, `ask.ssh` and `ask.secret-file`,
  and credential prints, credential links, dynamic arguments and `sudo` are asked every time. A
  classifier allow on a command too long to read in full is an ask, and a command over the 32 KiB
  ceiling is refused before review.
- 1dce2fe: Context compaction handles long single-turn work and small windows:
  
  - A long tool loop under one user message is compacted inside the turn, at a tool-pair boundary,
    instead of only being trimmed. The person's message stays verbatim: the summary records which
    messages started the run (`compaction_summary.openingSeqs`) and requests show them again after the
    summary text, so the next requests stay append-only.
  - A request the hard fit guard trims keeps a usable output cap: the cap is clamped after the trim,
    from the input actually sent, and the safety reserve is kept on every path.
  - Models with a small window or an output cap close to their window get sane planning bounds
    (output at most half the window, reserve at most an eighth), so they no longer compact and trim
    on every step. The reactive trim targets 70/80/90% of the fit target and is skipped when none is
    reachable.
  - Every compaction in a step gets its own idempotency keys, so a proactive summary and a forced one
    in the same step are both recorded with their usage.
  - When the guard cannot fit a request (for example a fallback model with a smaller window), it
    compacts once with that model before failing with `run.context_too_large`; a sub-agent whose
    budget that compaction uses up stops before the request.
- aef5036: A default-device lookup that raced a provider switch-back could answer with the default just demoted,
  so two concurrent callers got different default devices. The unlocked fast path now checks the live
  default is unchanged after reading the former defaults, and otherwise lets the locked path decide.
- d8bddcf: OAuth discovery, client registration and token requests, npm registry downloads (packument,
  tarball, a marketplace's `tarball` URL, the bootstrap download) and npm provenance now go through
  the kernel's network rules (`packages/kernel/src/net`): a host must resolve to public addresses
  unless `marketplaces.allowPrivateHosts` lists it, the connection is pinned to the checked address,
  redirects are never followed, and https requests tunnel through `net.httpsProxy`. An OAuth URL
  whose host is private fails with reason `address_refused` and says how to allow it. The configured
  `packages.npmRegistry` origin stays trusted (an internal or `http://` registry keeps working); a
  deployment with `net.httpsProxy` and an internal https registry lists it in `net.noProxy`.
  
  Migration: `NODE_USE_ENV_PROXY=1` / `HTTPS_PROXY` no longer route these requests (the kernel sets
  its own connection). A deployment that relied on them sets `net.httpsProxy` instead, and lists an
  internal https npm registry in `net.noProxy`.
- 7e71aed: A call to a tool that the step's request did not load (ToolSearch mode) now carries a display-only
  `not_loaded` view. It is expected behaviour — the kernel tells the model to load the tool with
  `ToolSearch` and the model retries — so the conversation shows it as a neutral "需先加载工具" /
  "Load the tool first" notice instead of a failure, and the tool group's header no longer counts it
  as failed. The model-facing result is unchanged (`isError: true`, the same message).
- d3ba1d8: The tool catalog header in the system prompt now states the rule for every tool, not only for
  "more tools": a tool that is not in the model's tool list is not loaded even when the agent's
  instructions name it, and calling it returns an error, so `ToolSearch` comes first. Agents that
  followed a plugin's or a skill's instruction straight to a catalog tool no longer spend a step on
  the error. The not-loaded error and the ToolSearch behaviour are unchanged.

## 0.1.0-rc.30

### Minor Changes

- 5e232e6: Long conversations are now compacted before they overflow the model's context window. A new
  platform settings section (and an org override) controls the trigger threshold, the recent turns
  kept in full, the reserve and the summary output cap; a request that still does not fit is trimmed
  by a deterministic, recorded fit plan, and a provider that rejects an estimated-to-fit request gets
  reactive compaction and progressively smaller trims (70%, then 80%, then 90% of the window).
  
  The summary follows Claude Code's nine-section template (only the `<summary>` block is stored), and
  a transcript too large for one summary call is summarised in chunks with real `i/N` progress on the
  conversation stream. `compaction_summary` gains `savedTokens` (what the compaction saved; the web
  divider uses it), and a chunked compaction logs one `usage` event per call
  (`purpose: "compaction"` with `chunk` / `chunks`), billed and reported like any other compaction
  call. `POST …/conversations/:id/compact` starts a manual compact run
  (`run_started.trigger: "compact"`, no model step); the web conversation's title menu and the
  `/compact` command use it. Eval planning and trajectory step pairing skip compact runs, whose chunk
  usages still sum into the run's totals.
  
  The compaction knobs moved from the environment to the deployment and org settings:
  `CAPYBARA_RUNTIME__COMPACTION_THRESHOLD` and `CAPYBARA_RUNTIME__KEEP_RECENT_TURNS` are removed and
  have no effect any more. Set the threshold and the recent turns kept in full on the platform's
  compaction settings, or in the org's override, instead.

### Patch Changes

- 42ed68e: Bootstrap pins move to the plugin versions the official marketplace lists at capybara-hq/plugins
  ce9c71ed, the release that ships the auto-mode sandbox network policy (openai-compatible rc.10,
  object-store-s3 rc.9, sandbox-docker rc.14, skills-core rc.1, the rest likewise). The compose
  sandbox build contexts point at the same commit.

## 0.1.0-rc.29

### Minor Changes

- 059fa71: Agent-created git commits and pull requests now carry a configurable attribution line. The
  deployment defaults live in the startup config `attribution` (commit, pr, sessionUrl) and in the
  admin console's settings; an agent's definition may follow them, use its own values or turn
  attribution off. The effective values are recorded at run start in the conversation's run context,
  so replay reproduces the instruction exactly; the kernel instructs the model and never rewrites git
  history.
- caa4575: Auto mode for devices replaces the sandbox tiers: the platform's `devices.autoMode` switch and each
  org's `autoMode` and `cloudNetwork` settings decide whether a device runs in auto mode (as the
  owner, every command reviewed) or sandbox mode (the OS sandbox and the org's network allowlist).
  Every `Bash` command and every write outside the workspace now passes a kernel command review (rules
  plus a classifier, purpose `review`) that allows, asks (an approval of kind `command`) or denies,
  and fails closed; an unattended run never waits for one. The Platform tool and personal access
  tokens may only narrow auto mode and the cloud network, never widen them, and
  `POST /devices/:id/policy` stays human-only and may only narrow to `sandbox`. New errors
  `sandbox.open_network_refused`, `device.auto_mode_not_allowed` and `device.mode_on_device`;
  `sandbox.tier_refused` is gone. Migration 0130 drops `devices.tier` and the `sandboxTiers` setting,
  so this step is not a rolling update: a deployment that runs more than one replica must drain or
  stop the old replicas before it applies the migration set.

### Patch Changes

- Updated dependencies [caa4575]
  - @capybara-hq/plugin-sdk@0.1.0-rc.22

## 0.1.0-rc.28

### Patch Changes

- 87f0426: Turning a plugin back on no longer asks for the input of a connector template whose connector an
  earlier switch-off kept: the org item detail marks such a template `connected` and the enable wizard
  skips its step, saying the existing connector is kept (the install reuses it unchanged); an install
  whose kept connector is deleted between planning and running now fails with
  `catalog.connector_removed` (retry it) instead of finishing without a connector.
- 3414c94: Switching a plugin off now switches off the connectors recorded on its install (migration 0129 adds
  `connectors.disabled_by_plugin_id`): their endpoint and credentials stay, their tools stop being
  offered, and the switch-off preview lists them as disabled with the plugin instead of kept on.
  Switching the plugin back on reuses those connectors and switches them back on, except one an org
  admin disabled by hand; deleting a connector stays possible and permanent, and a failed install's
  rollback still deletes the connectors it created.
- 59f82a3: The api role serves the git gateway `GET` / `POST /git/v1/<host>/<owner>/<repo>/…`: git smart-HTTP
  for sandboxes, authenticated by a run ticket (`Authorization: Bearer`), relayed to the host with the
  actor's connector credential (re-resolved per request), streamed both ways with no redirects, only
  the spec's headers, a byte cap per run, a per-org concurrency cap and an idle timeout. Pushes follow
  the `git_push` policy before any byte reaches the host; a held or refused push is answered in git's
  own protocol (`remote: Capybara: …`) and recorded for the exec.
- 233af93: Git pushes through the gateway follow a per-connector policy `git_push` (default ask, migration
  0127 `connectors.git_push_policy`). An ask is an approval of kind `git` (`approval_requested.git`,
  display only): 「这次允许」 is a run grant, 「这个仓库一直允许」 the member's
  `git_push:<host>/<owner>/<repo>` allow. Scheduled tasks accept `git:push` and
  `git:push:<owner>/<repo>` grants; an unattended run without one is refused and records the missing
  grant.
- 907f908: Connectors carry a git source: the create body accepts `git` (the SDK's `GitSourceSchema`), a
  template's `git` is stored at install and on template updates (`connectors.git_hosts`), and an org
  admin can turn on `useForGit` for an org-credential connector. `GitSources.sourcesFor` picks one
  connector per git host for an actor (own personal credential, org connectors only with
  `useForGit`, the org's `gitGateway.hostSources` pick, else OAuth, else the oldest; nothing for
  anonymous guests). `Credentials.gitAuthorization` builds the Basic value inside `Credentials`;
  `GitIdentities` reads the GitHub name and noreply address once (cached 24 h). An invalid stored
  `gitGateway` org setting now reads as off.
- f453e56: Scheduled-task tools can deliver to an IM chat: `ScheduleCreate` / `ScheduleUpdate` take
  `mode: "chat"` with `chat { connectionId, chatId, chatType?, agentId? }` (the chat's agent is
  nested, defaulting to the run's agent), and the new `ScheduleTargets` tool lists the chats the
  caller can deliver to (the same data as `schedules.chat-targets`). A chat whose channel extension
  is disabled in the org is no longer offered or accepted at create or update, and a run skipped for
  it records `plugin_disabled` instead of `target_gone`.
- Updated dependencies [f78281b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.21

## 0.1.0-rc.27

### Patch Changes

- 188af9d: A confirmed plugin import stops reading the staging it consumed (the error card that flashed before
  the navigation landed); an extension component asks for its view after mount, not from its render;
  extension pages draw no single-tab bar; the client API forwards the design system's `Select`, so a
  client component offers a plugin's choices in the product's own dropdown rather than the browser's;
  switching a plugin back on takes back the connector an earlier switch-off kept for agents instead
  of creating a second one (which failed on the slug); a connector slug may equal an installed
  extension's name (their tool keys stay apart, `mcp__` against `plugin__`), so a template whose
  default slug is its plugin's name (slack, github) configures as it is; a default-off connector
  template an admin switched on in the org asks for its input at install, as the install is what
  creates its connector (before, the wizard hid the fields and the install refused).

## 0.1.0-rc.26

### Minor Changes

- 3c7c8bf: Device policy changes record their intent before the call. Before a `policy` op is sent, one
  transaction writes the op on the machine's row (who asked, for which network ask), audits
  `device.policy_requested` and owes a `device-op-resolve` job for when the op can no longer reach the
  machine; the outcome is recorded after the call: `device.policy_changed` when applied,
  `device.policy_failed` when refused or never received, `device.policy_unknown` when no answer came.
  A crash between the call and the record no longer leaves a changed device without an audit: the
  job asks the machine what became of the op (`policyStatus`, never sending the change again), and
  a machine that is offline reports it in its next hello (`recentOps`), recorded late. Policy changes
  now need a `capybara-device` that announces `policyOpId`; an older one is told to update.
  `device.policy_changed` no longer carries `confirmed`.
  
  Network asks decide on that intent. 「这台设备一直允许」 records the intent (naming the ask) before
  the device is called, and the ask's decision and the op's outcome are written in one transaction;
  a change applied after the ask closed is audited `device.network_allowed` with `late: true` in that
  same transaction. When the process stops between the call and the record, the resolve job approves
  the still-pending ask (`always`, by the person who chose it) and resumes its run if the device
  applied the change; otherwise the ask stays pending with the reason (`detail.attempt`, an
  `approval_updated` event) and the card says why. A device is asked only when its program announces
  `policyOpId`. The device page lists changes the machine did not confirm or that did not take
  effect (the view's `confirmed` is replaced by `outcome`).

### Patch Changes

- 76828c0: Device policy ops carry an op id. The device protocol's `policy` op now requires `opId` (non-empty,
  no `:`, at most 128 characters); the new `policyStatus` op asks a device what became of an op id
  (`applied`, `refused`, `started` or `unknown`, with its policy summary now); a hello may carry
  `recentOps`, the outcomes of the latest 100 policy ops; the new feature `policyOpId` announces all
  three. `capybara-device` logs each policy op in `policy-ops.json` next to `policy.json` (`started`
  before the change, then `applied` or `refused`; the last 100 kept), answers a repeated op id from
  that log without applying it again, and reports the log in every hello. The kernel sends its op id
  with each `policy` op.
  
  The SDK's hello parser keeps one `recentOps` entry per op id (the last one listed). `capybara-device`
  keeps a refusal's message in the log cut to 500 characters, never logs an applied op as refused
  when releasing the policy lock fails after the write, and keeps an op the log already says was
  applied as applied.
- 47ef322: A person's stop of a conversation now stops every running sub-agent below it too, and the
  conversation stays stopped: no sub-agent finish or report starts it again until the next message,
  whose run sees what they delivered. The conversation's own background Bash tasks keep running.
- b6b8d13: TaskOutput given a sub-agent's agentId answers where its report arrives instead of failing the call; TaskStop still refuses it.
- a9f726b: The last direct job adds follow the transactional outbox or say why they need not. An eval run's
  start owes one case job per case in the transaction that writes the run, so a crash after the
  start no longer leaves a run waiting for jobs that were never added (the "enqueue failed" path
  that marked such a run failed is gone). A background task finish or delivery inside a
  conversation's wake window owes the delayed `bg-wake` job in the transaction that found it, so the
  wake is no longer lost when the process dies or Redis is down. A channel connection that is
  re-enabled, or gets new credentials while active, owes its catch-up (`channel-resume`) in the
  update's transaction, so the replies held back meanwhile are no longer left unsent by a crash. The eval queue's jobs are named
  `eval-case`.
- bb931fd: Transactional outbox follow-ups. Retrying a dead outbox row that is owed again twice while it is
  retried answers 409 `conflict` instead of an internal error, and its audit detail always names the
  row's own queue and job. A run job that read a run as queued before a stop ended it records no
  skills catalog or run context for it. Allowing hosts always on a device no longer reports success
  when the request was approved meanwhile with other hosts and the device did not confirm this
  change. On the admin overview, a dead outbox list that cannot be read shows the group's
  unavailable state with retry instead of a bare count.
  A stop that lands while the context providers are asked appends no plugin context after the run
  ended; a deleted org's runs are no "queue lost jobs" report and its usage is still reported; a
  worker fails a maintenance job it does not know so a newer replica retries it.
- Updated dependencies [76828c0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.20

## 0.1.0-rc.25

### Minor Changes

- b4d2b44: Plugin scope syncs follow the transactional outbox: a scope change, a deployment-level disable or
  enable, a 可共享 switch-off that narrows a plugin, an approved access request, an ownership
  transfer, a platform plugin update and a new org owe their `scope-item` / `scope-org` job in the
  transaction that makes the change, and a confirmed import or org upload owes it right after its
  extension is deployed. The removal of an org-owned plugin owes its `owned-plugin-cleanup` job with
  the removal. A crash or a Redis outage after the commit no longer loses the sync, so the worker no
  longer re-enqueues every plugin's sync at start and the daily owned-plugin cleanup sweep is gone. A
  migration that changes a scope inserts the outbox rows itself.
  
  A plugin import writes its platform components (skills, agent templates, connector templates,
  themes) in the import's transaction, and so does the super admin's confirmation of an org upload's
  first version: their files are copied before it under a key made from their content, so a failed
  import leaves no item and a retry copies nothing again. The worker job
  `platform-components-migrate` and its retry after a failed post-import sync are gone. Removing an
  org upload still awaiting confirmation owes its cleanup too.
  
  With the job gone, the platform inbox no longer has a "platform components migration" item and
  the org inbox no longer has the `skill_renamed` notice (only that job wrote it): migration 0121
  drops `platform_migration_runs`, deletes those notices and narrows the notice kind check.
- 240801c: Scheduled task fires follow the transactional outbox: the transaction that writes a pending task
  run (the scan's tick, a person's "Run now") owes its `sched-fire-<taskRunId>` job in the outbox, so
  a crash or a Redis outage after the commit no longer loses a tick. The scan's repair is gone (no
  re-enqueue after 10 minutes, no give-up after an hour, no recheck of started runs) and with it the
  `scheduled_task_runs.rechecked_at` column (migration 0122). A tick whose fire job runs more than 10
  minutes past the org's catch-up window (workers down for long) is still skipped as `missed`, now by
  the fire job itself; a "Run now" still runs. The fire job's claim owes a settle check 10 minutes on
  (`sched-settle`): a run claimed but never started (its start failed for good) is linked, settled or
  released as the scan's recheck did, so a once task's last run never stays pending. The tick and "Run
  now" also owe an unfired check: a run whose fire job failed for good before claiming it is skipped
  (`missed`, or `removed` for a "Run now") instead of blocking every later tick as an overlap.
  
  Offboarding follows the transactional outbox: removing a member, a member leaving and a directory
  sync offboarding owe a `run-stop` job for each of the person's active runs in the org and a
  `sandbox-destroy-for` job for each of their devices, in the offboarding's transaction. Deleting a
  device owes its destroy the same way, under `device-destroy-<deviceId>`. A crash or a Redis outage
  after the commit no longer leaves a departed member's runs going or their devices standing, so the
  10-minute offboarding sweep is gone; the session revocation markers stay hints (`revoked_at` in
  PG decides). Offboarding locks the conversations it touches tree by tree, root first, so it no
  longer deadlocks with a reply that skips a sub-agent's network ask.

### Patch Changes

- fc46148: Call `context@1` providers at a chat run's start: every provider enabled in the org with a valid
  config is asked in parallel (2 s each, outside any transaction), and a `plugin_context` event is
  appended when its text changed; a throw, a timeout or text over 32 KB is skipped and logged, and a
  provider switched off in the org gets an empty event. The import review shows `provides
  context@1` as adding text to the model's context. Tool step contexts now always carry the source,
  the owner and the role. `@capybara-hq/testing` gains the `fake-context` fixture.
- 23c16d8: Conversations record where they come from (`conversations.source`: `web`, `channel_dm`,
  `channel_group` or `subagent`), set at creation and never changed. Migration 0124 adds the column
  and backfills existing conversations from their kind, their channel thread rows (archived ones
  included) and, for a group run whose thread is not bound yet, their delivery target.
- b7e70f7: Deliver the lifecycle hooks `org.member_removed`, `agent.deleted` and `org.deleted` durably: one
  job per subscribing plugin is owed through the transactional outbox in the deleting transaction and
  delivered through the `cap-kernel-lifecycle` queue, with retries (shown in the admin overview's
  queues). Add the fake extension `fake-lifecycle`.
- b177905: The compose files and test containers run PostgreSQL 17 with pgvector (`pgvector/pgvector:pg17`),
  and migration 0123 creates the `vector` extension in `public` when the server offers it and the
  migrating role may create it; otherwise it only raises a notice, and plugins fall back to `real[]`.
  `@capybara-hq/testing` exports `startPostgresContainer` (with an `image` option) and `TEST_PG_IMAGE`.
- fcfabb4: Offer an extension tool only in the conversation sources its `spec.sources` lists (hidden with the
  reason elsewhere, a resumed call refused), and give plugin tool handlers the conversation's
  `source`, its owner (`ownerAccountId`) and the trigger account's `role`. `fake-tools-ui` gains the
  tool `web-only`.
- Updated dependencies [da677b6]
  - @capybara-hq/plugin-sdk@0.1.0-rc.19

## 0.1.0-rc.24

### Minor Changes

- c619811: A transactional outbox: work that must follow a commit is a row in `capybara.outbox` written in the
  same transaction (`OutboxService.add`), delivered right after the commit by a fast path and, when
  that fails, by a relay on the worker role every 2 s; failures back off and after 20 attempts the
  row is a dead letter the super admin sees in the overview (无法排入队列的后台任务) and can retry or
  discard (`/api/v1/admin/outbox/dead`, Platform operations). New checks `kc-enqueue-via-outbox`,
  `kc-after-commit-hint` and `check:outbox-registry` (migration 0119).
- b8a3c5b: Runs follow the transactional outbox: a run's job, its ensure-run backstop, resumes, wait timeouts,
  sub-agent dispatches, deliveries and tree stops are owed in the transactions that cause them. A run
  nobody runs any more is repaired by one `run-orphan-check` (worker role, every minute): a running
  run whose replica died is failed `run.orphaned` and reported to its parent; a queued run whose job
  the queue lost is queued again and shown in the admin overview (队列丢失了后台任务). Reading a
  conversation (events, SSE) no longer changes run state, the wait sweep is gone, and a finished run
  cancels its pending approvals and questions in its terminal transaction. The dual-replica harness
  fails `stop()` when the replicas left a queued run without its job.
- 36d904d: Usage reports follow the transactional outbox: a `usage.report` delivery is owed in the transaction
  that writes the usage it reports (a model call's, compaction's, title's or `WebFetch` extraction's
  `usage` event, an embed call's `model_usage` row), while the deployment has at least one enabled
  extension that declares the hook. That is read from the database (cached 30 s per replica, cleared
  when plugins change), so a replica without the handler still owes the report another replica
  delivers. Usage written while no extension subscribed is not reported later. The usage sweep, its
  watermark table (migration 0120) and `hooks.usageReportKeepHours` are gone: finished delivery jobs
  are kept 24 hours.
  
  IM delivery is owed too: an event append to a conversation with a channel target (a reply, an
  approval decision, a question answer, a wait stop) adds the conversation's deliver job to the outbox
  in its own transaction, and binding a conversation to its IM target owes the first one with it, so a
  crash or a Redis outage after the commit no longer loses the reply or the card update. A
  conversation without a channel target writes nothing more. The in-process
  `conversation.event-appended` and `run.wait-stopped` events are gone; `run.started` stays a hint
  that starts streaming drafts at once.

### Patch Changes

- ba36733: A device's recent sandbox changes now list the policy changes its owner makes on the machine
  (`capybara-device policy ...`: tier from and to, localhost, allowed domains added and removed,
  isolation, remote grants) as 本机 beside the web's, each change once.
- 9370947: Updating an installed platform plugin to a newer version is one wizard: 更新到 vX on the admin
  plugin list, the plugin's page and the marketplace tab stages the version and shows the import
  review, then the platform update preview; one confirm applies both (`GET
  /api/v1/admin/catalog/imports/:stagingId/update-preview`, `POST …/imports/:stagingId/update`).
  Cancelling writes nothing; an update failing after the import says so (409
  `plugin.imported_not_updated`) and leaves the platform on its version. An installed plugin is no
  longer imported on its own; the 版本 tab moves the platform to another imported version (更新到 /
  回退到). A plugin not installed yet shows 安装 instead of 导入 / 引入.
- e2731bd: New builtin tool `TaskList`, offered with `Bash` like `TaskOutput` and `TaskStop`: it lists the
  conversation's own background tasks (running first, then the 20 most recently finished, with id,
  description, status, elapsed time, exit code and output file) and the sub-agents it dispatched.
  Read-only and allowed by default; `status: "running"` lists only what still runs. `TaskOutput`'s
  not-found error and the `Bash` description point to it.
- 86c258c: Agent runs have no step limit and no duration limit by default: `runtime.maxSteps` and
  `runtime.maxRunSeconds` default to 0 (no limit), so a run goes on until the model stops calling
  tools or someone stops it. Without a run duration limit, sandbox commands are limited only by
  `sandbox.limits.maxCommandSeconds` and the tool timeouts; explicit positive limits work as before.
- Updated dependencies [67e6ad5]
- Updated dependencies [e76028b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.18

## 0.1.0-rc.23

### Patch Changes

- 8471657: A local policy change made on the machine (`capybara-device policy ...` while the service runs, a
  flipped localhost proxy guard, a new tier ceiling) reaches the deployment at once: the device
  pushes its new summary in a `policy` frame (new in the device protocol), and the kernel stores it
  as it stores the hello's, so the device page and the next `device_paths` line show it.
- 8ef7ec6: The plugin enable wizard no longer asks for connector templates that start switched off
  (`defaultEnabled: false`); the org catalog detail marks them with `defaultOff`.
- f156a46: Background Bash tasks (`run_in_background`) work on macOS devices: where `pgrep` has no `-s`, the
  launch runs the command in a process group of its own, watched by a small perl launcher that
  enforces the time limit and signals the group on a stop (macOS has no `setsid` or GNU `timeout`,
  and its OS sandbox lets no command list or signal another command's processes).
- a3ca5ef: The super admin sets the platform's sandbox levels (`sandbox.tiers.max`, `default`,
  `allowUnsandboxed`) on the admin settings page (`PUT /api/v1/admin/settings` `sandboxTiers`). A field
  set in the startup config (env, file or Nacos) wins and is read-only there; an API token or the
  Platform tool may only lower them. The dev hosts preset (`DEV_HOSTS`) adds `storage.googleapis.com`,
  where Playwright's Chromium download (Chrome for Testing) is served from.
- Updated dependencies [8471657]
- Updated dependencies [a3ca5ef]
  - @capybara-hq/plugin-sdk@0.1.0-rc.17

## 0.1.0-rc.22

### Minor Changes

- 67b39b3: The device owner edits a connected device's network policy from the web:
  `POST /api/v1/orgs/:orgId/devices/:id/policy` (`add`, wildcards allowed; `remove`; `network`
  `allowlist` or `open`), web session only, delivered with the `policy` device operation. Widening
  needs the device's local `remoteGrants: "owner"` (else 409 `device.policy_refused` with the command
  to run on the machine). The device view lists the last ten policy changes (`network.recent`).
- e964b57: Network asks: when a command on a connected device is refused a domain by the device's local
  policy, the device owner is asked in the conversation or on the IM card (「这次允许 / 这台设备一直允许 /
  拒绝」). "This time" allows the domain for the rest of the run tree; "always" adds it to the device's
  local policy through the new `policy` device operation. Org-layer and address-layer refusals are
  explained to the model and shown under the command. Migration 0114 adds approval kinds and device
  policy summaries.
- 9725087: A character budget for the skills catalog: `skills.catalogBudgetChars` (hot, default 16000). At run
  start the catalog's entries are ranked (the agent's own and the ones it shared, builtin, the organization's own, then
  plugin skills) and those past the budget are recorded in the snapshot as name-only and listed
  after the others under "More skills (names only; …)". Old snapshots render as before.
- 95fc4b0: Skills are on by default and pinning is gone. Every skill on in an org is on for every agent unless
  the agent's new `disabledSkills` turns it off (a plugin's skills by name, a whole plugin as `"all"`
  including skills it gains later, or a skill without a plugin by id); builtin skills, the agent's
  own and its shared skills cannot be turned off. `skills.orgSkills` and `skills.pinned` are removed
  from the agent definition (refused on save; migration 0116 rewrites every agent version), run start
  no longer injects pinned skill bodies (an old conversation gets a "Pinned skills removed" notice),
  and `agent.pinned_invalid` is gone. A sub-agent template's `skills` become one logged line telling
  the child to load them with `Skill` first. `plugin.json` `skills[].pinned` and the import confirm's
  `pinnedSuggestions` are removed; the skill APIs drop `suggestPinned`, `entryBytes` and
  `tokenEstimate` and the library list gains `builtin`; the Claude Code import reports a
  `session_start_hook` warning instead of a pin hint. The Platform tool's `agents.create` /
  `agents.update` take `disabledSkills`, and `platform.me` lists the agent's skills.

### Patch Changes

- 2682d5f: Agent templates turn skills off with `disallowedSkills` (`<plugin>:<name>`, `<plugin>:*` or a bare
  `<name>`, at most 64; `isDisallowedSkillRef`) instead of selecting them: `selectedSkills` is
  removed. Creating an agent from a template turns those skills off and lists every name in `skills`
  as carried or unavailable; saving an agent as an org template writes its off-list.
- 89a0a5c: The `Bash` tool description tells the model that network access goes through a proxy and that a
  blocked domain is reported after the command output.
- 105a59e: The skills of builtin plugins on in the org (`skills-core`'s `skill-guide`) are in every agent's
  skills catalog without being selected (listed, not pinned; an agent's own skill of the same name
  wins); the skill library marks them `builtin`, and the agent page shows them ticked and disabled
  with a "Built-in" tag
- f6d6f16: The `capybara:oauth-token-endpoint` setup check reads GitHub's token endpoint answers
  (`bad_verification_code` accepted, `incorrect_client_credentials` refused), and its fix text no
  longer names Slack's "Basic Information" page.
- bb3d177: Sandbox tiers in the kernel: cloud devices get their effective tier (applied on use through the provider's `update`, or by recreating the instance on the kept files), local devices get the org's ceiling with every command, scheduled runs need the `tier:open` task grant for the open tier, and a device running without a sandbox is refused where the org does not allow it
- c36ce32: Scheduled tasks: cron-triggered agent runs into a new conversation, a chosen one or an IM chat, with task grants, trial runs and pause on lasting failures
- e808481: Skills are on by default in the web app: the agent page's 技能 section lists every skill on in the
  org checked, and unticking one turns it off (`disabledSkills`); a plugin's group head turns the
  whole plugin off, its later skills too. Pinning is gone (the 置顶 section, the pinned suggestions
  of plugin import, the token estimates). The agent template editor edits `disallowedSkills` with the
  same list and the skills a sub-agent loads first. The org 技能 page filters by plugin and its
  detail says how many agents turned a skill off (`agentsOff` on the skill detail); switching off a
  plugin with skills says every agent loses them; the admin agent pages show the off count.
- f1331fe: `subagents.maxTokensPerRun` now defaults to 0 (no limit); set it, or an org override, to cap sub-agent tokens.
- bfb35e3: Tool rows no longer read a Bash command's non-zero exit as a failure (only a timeout or a stopped
  command fails; the summary names the exit code), and an `Edit` / `Write` refused by the
  read-before-write check carries the display-only `tool_result.view.kind: "guard"`, shown as
  "Blocked: read the file (again) first" and counted apart from failures; the model still gets the
  same error result
- Updated dependencies [2682d5f]
- Updated dependencies [2e52ca1]
- Updated dependencies [8fa0e32]
- Updated dependencies [95fc4b0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.16

## 0.1.0-rc.21

### Minor Changes

- ac35f95: Bootstrap manifest entries may be `builtin: true`: builtin in the catalog, imported after the
  extensions load (so they may ship skills), and a failure does not stop the start

### Patch Changes

- c371130: Bootstrap pins the builtin `skills-core` plugin (skill-guide); compose's init waits for the
  object store, where the bootstrap's second pass stores its skills
- 6d9e768: Bootstrap pins move to the plugin versions the official marketplace lists at capybara-hq/plugins
  14c73d5 (openai-compatible rc.7, object-store-s3 rc.6, sandbox-docker rc.10, the rest likewise)
- Updated dependencies [ac35f95]
  - @capybara-hq/plugin-sdk@0.1.0-rc.15

## 0.1.0-rc.20

### Minor Changes

- fc9cbe6: Agents author skills with files and the Platform tool; SkillWrite removed

### Patch Changes

- 0d0e6fa: Super admin pages for every org's agents and connectors
- 8f3f685: Admin overview health for super admins: every kernel process now reports its presence (roles,
  version, start time) in Redis every 15 s, and the new `GET /admin/overview/health` (with the
  read-only Platform operation `admin.health`) answers the live replicas by role, the kernel queue
  counts with failures in the last 24 hours, and channel, device and sandbox counts
- 3c16bf9: Admin overview reads for super admins: `GET /admin/overview` now answers
  `{ orgs, accounts, attentionTotal }`, `GET /admin/inbox` adds `byType`, and the new
  `GET /admin/overview/attention` and `GET /admin/audit` (platform-level audit log, migration 0109)
  come with the read-only Platform operations `admin.attention` and `admin.audit`
- 38e6432: Admin overview usage for super admins: the new `GET /admin/overview/usage?tz=` (with the read-only
  Platform operation `admin.usage`) answers runs, tokens and estimated cost per calendar day in the
  reader's zone over the last 7 days, and the 10 orgs that used the most tokens; cached 300 s for
  every replica, 503 `admin.usage_unavailable` when the database takes over 10 s. Migration 0110
  builds two plain indexes (`runs (created_at)`, `model_usage (occurred_at)`): on a large `runs`
  table, writes to it wait while the index builds
- 2b8bdfe: Background task output says why it cannot be read live (`unavailable` / 409 `details`: starting,
  not started, device offline, suspended, rebuilt, output missing, no access), naming the device or
  the sandbox; the panel never draws an empty output box; "N completed" opens the list of finished
  tasks; the right panel's full screen maximises it inside the page instead of the browser.
- 86d9528: The org extension tools list answers an empty list for an extension that runs but registers no
  tools (a channel, a model provider) instead of 404, so its settings no longer show 「无法读取工具」.
- 3756b00: The permission review's 密钥 group names each secret field with its level (`deployment:appSecret`,
  `org:appSecret`) like the config group, so a secret declared at both levels is no longer one name
  listed twice (which also broke the web list's keys).

## 0.1.0-rc.19

### Patch Changes

- b4816fc: Component lists and details carry `descriptionZh` (a theme's or skill's `description.zh`), and the
  web shows a theme's, skill's or agent template's description in the UI language (the org 外观
  page, the admin component cards and details).
- Updated dependencies [6a4ffff]
  - @capybara-hq/plugin-sdk@0.1.0-rc.14

## 0.1.0-rc.18

### Minor Changes

- a49c72e: Client code can do something once per sign-in: `useSignIn()` and `ClientApi.signIn` carry an
  opaque id that stays the same for one sign-in and changes on the next one (a different string per
  plugin, not a secret between plugins).
  The kernel's client shell reads return it per item (`signInId`, a keyed hash of the session, never
  the session id) and the web host hands it to plugins; the fake host takes `signInId`.

## 0.1.0-rc.17

### Patch Changes

- fa555e9: A message from the run's starter skips the run's pending questions: the question becomes `skipped`
  (migration 0108), `question_answered` carries `outcome: "skipped"` and `skippedBySeq`, the run
  resumes at once and the kernel writes a fixed result (the tool is not called again; MCP elicitation
  and extension input requests too); the message follows as an ordinary user message. Every question
  write locks the conversation row first. IM question cards carry `textReply` (`plain` in a DM,
  `mention` in a group thread) and the `skipped` state; trajectories show the skip.
- Updated dependencies [7423fa7]
  - @capybara-hq/plugin-sdk@0.1.0-rc.13

## 0.1.0-rc.16

### Patch Changes

- bae65fe: Channel connections choose their inbound mode when they are created. The config UI hint
  `inboundModes` (connection level, top-level fields) ties a field to inbound modes: forms draw it
  only in those modes and require it there, and the kernel refuses a create, config change or mode
  switch that leaves a required field empty (`extension.config_invalid`). `inboundModeFields` and
  `missingInboundModeFields` read the hint. `POST /channels` takes `inboundMode`;
  `GET /channels/schema/:plugin` says whether webhook inbound is usable (`inbound`). A connection name
  nobody typed yet is reported unresolved as `no_name`. The fake-im fixture's `webhookToken` is
  webhook-only. 新建渠道 sends the guide's mode, follows it with the credential fields, and shows
  less noise before save.
- 0be1551: The permission review lists client components in a group of their own (`components`, items are
  the component ids, always sensitive) instead of under `ui` (views and embeds).
- Updated dependencies [bae65fe]
  - @capybara-hq/plugin-sdk@0.1.0-rc.12

## 0.1.0-rc.15

### Minor Changes

- ad030b1: Client builds are stored per package: migration `0107_extension_client_builds.sql` adds
  `extension_client_builds` and `extension_client_reports`. When a package with an `extension.client`
  section is stored, its client files are read again from the stored bytes, checked against the
  section (every key exact, listed = present, size limits, sha384 recomputed, each stylesheet one
  `@layer extensions` block with no `@import` and every `url()` an asset of the plugin, `data:` or a
  `#fragment`, no non-ASCII whitespace, zero-width character or U+FEFF, no `image-set()`,
  `cross-fade()`, `element()`, `paint()`, `src()` or `image()`; key segments of `[A-Za-z0-9._-]` only) and written under
  `deployment/platform/client/<plugin>/<sha256>/`; the build row's integrity is what was recomputed.
  New error codes `client.undeclared`, `client.integrity_mismatch` and `client.invalid` (400); a
  package with client code is refused with `storage.unavailable` without object storage. The import
  review re-checks the client files, checks `suggestedAppearance.theme` against the scanned themes
  (`appearanceIssues`) and lists the client files with their sizes (`extension.client`). An expired
  org upload's package takes its client files with it. The CLI's `capybara plugins import` stores client
  files in its own object store (`loadCliObjectStore`).
- 232191e: The kernel delivers plugin client code. `GET /api/v1/client/<plugin>/<build>/<path>` serves the
  entry, stylesheets and assets of a client build (`build` is the package sha256) to a signed-in
  member, any role, of a live org where the extension is enabled, or to a super admin when the build
  has a `platform.page` component; only while a live replica serves the build's package for an
  enabled install (client code follows the server code that runs: during an upgrade awaiting
  approval or after a failed one the old build stays served; replica status rows gain
  `serving_sha256`) and the permission snapshot approves `permissions.client` and every
  `ui.component:<id>`.
  Files are looked up by their exact manifest key (no decoding, no normalising, never a redirect);
  anything else is 404 `client.not_found`. Responses are `private, max-age=31536000, immutable` with
  `nosniff` and `Cross-Origin-Resource-Policy: same-origin`; SVG assets carry
  `default-src 'none'; sandbox`. `GET /api/v1/orgs/:orgId/ui/client` (guest and up) lists the org's
  client extensions with file URLs, integrity and the components the viewer's role may use;
  `GET /api/v1/admin/ui/client?plugin=` (super admin) lists only `platform.page` components and no
  stylesheets. Both are `no-store`. The deployment setting `clientExtensions: { enabled, disabled }`
  (default `{ enabled: true, disabled: [] }`, written by `PUT /api/v1/admin/settings` and the
  Platform operation `admin.update-settings`) stops all client code or that of the listed plugins.
- bb622c4: The permission review covers client code: `permissions.client` and `ui.component:<id>` are new
  permission keys (`PermissionSet.permissions.client`, `permissions.ui.components`), both sensitive
  (reasons `client_code` and `ui_component`, a new `client` group) and blocking until the super admin
  approves; `capybara extensions review` / `approve` mark them `(sensitive)`. Only `ui.view:*` stays
  non-blocking. An upgrade that changes only the client bundle adds no key; older snapshots without
  the fields read as no client code.
- 44fe453: The kernel collects crash and load reports of client code. `POST /api/v1/orgs/:orgId/ui/client/
  reports` (guest and up) and `POST /api/v1/admin/ui/client/reports` (super admin) take `{ plugin,
  build, contribution, kind, message }` (`kind`: `load`, `render`, `event`, `api` or `budget`;
  `message` at most 500 characters) and answer 204; one row per (plugin, build, org, contribution,
  kind) is upserted with a count. A report is accepted only for a build the reporter could fetch
  (and, in an org, an extension enabled there), else 404 `client.not_found`; 20 reports a minute per
  account (429). A daily `@LockedCron` on the worker role deletes reports not seen for 30 days. The
  admin extension view gains `client` (the install package's client build: files with sizes and the
  API version) and `clientReports` (that build's newest 50).
- 8a3472b: The permission reviews carry the client build (client extensions spec §5.4). `GET
  /api/v1/admin/catalog/items/:id` gives each version `client`: its extension package's build (files
  by manifest key with their sizes in load order, `totalBytes`, `apiVersion`; null without one), so
  the confirmation of an org's upload shows the pending package's files and sizes. The org extension
  list and `PUT …/extensions/:extension` give org admins `client`, the running package's build, for
  the Sheet's 客户端代码 group; members never get it.
- afeb135: The kernel applies a plugin's suggested appearance in one step (应用此插件的外观).
  `POST /api/v1/admin/catalog/items/:id/appearance` (super admin) sets the plugin's theme as the
  platform default theme and each suggested replacement as the platform arrangement's `use`;
  `POST /api/v1/orgs/:orgId/extensions/:extension/appearance` (`org.update`, the extension on in the
  org) does the same for the org, keeping `personal`. Body `{ dryRun? }`; the answer lists `theme`
  (`{ from, to }` or null), `replacements` (`{ slot, from, to }`) and `skipped` (`unknown-slot`,
  `not-available`, `not-eligible`). Both writes go through the settings writers in one transaction:
  a theme that cannot be set there refuses the whole call with `theme.not_available`; a replacement
  that is not available is skipped. The admin item detail and the org extension list (admins) gain
  `suggestedAppearance`. Platform operations `plugins.platform-apply-appearance` and
  `plugins.apply-appearance` mirror the routes (confirmed every time, never remembered; the dry run
  is their card and precheck).
- 363a2d3: A theme's stylesheet is one `@layer theme { … }` block, in the layer order the design stylesheet
  declares (design, theme, extensions). Its URL carries a render revision,
  `/api/v1/themes/<id>/<version>/r<n>/theme.css` (`THEME_CSS_REVISION`, now 2, bumped whenever the
  output format changes): only the current revision is served (404 `theme.not_found` otherwise) and
  the old URL without a revision is gone, so no browser keeps an older format cached as immutable.
- 89278e7: The UI routes serve component contributions: the contributions list carries `kind: "component"`
  (listed with or without a server view), `ctx.ui.view` / `ctx.ui.action` accept ids in
  `permissions.ui.components` and such a view is served like a view of its slot (the slot's role and
  scope rule decide access). Only a component's view may carry `data` (a plain view's or action's
  `data` is 502 `ui.invalid_view`). A tool's `ToolResult.card` may name a component card. The UI
  arrangement gains `{ use }` for single slots (`shell.brand`, `conversation.empty`,
  `conversation.composer.frame`): the org's entry, else the platform's, picks the winner; `use: null`,
  no entry or a `use` naming a contribution not available in the org is the built-in. The
  contributions list shows at most the winner of a single slot, and `GET …/ui/arrangement` lists a
  single slot as `{ slot, candidates, use, followsPlatform }`. `use` on a list slot and `hidden` /
  `order` on a single slot are 400 `validation_failed`. `capybara-plugin check` (`perm-ui`) accepts
  component ids for `ctx.ui.view` / `ctx.ui.action`.

### Patch Changes

- c4b4f6f: Applying a suggested appearance at org level reports `from` as the value in effect (the org's own
  entry, else the platform's) with `followsPlatform`, and pins nothing when the org follows a
  platform that already uses the suggestion. Replacements are listed and applied in plugin.json
  order (recorded at import in `catalog_item_versions.appearance_order`, since the jsonb manifest
  does not keep key order; the item detail and the org extension list show them in that order). A
  second ref to one slot is skipped as `not-eligible`, and `parsePluginManifest` refuses it
  (`shell.brand` and `shell.brand@1` in one `suggestedAppearance.replacements`).
- 571318f: A super admin confirming an org upload while the org is deleted, the plugin removed or a
  replacement version uploaded no longer fails with 500: every path takes the catalog item row
  before the per-name install lock (the extension install, the import confirm, the plugin delete),
  so none of them can deadlock. A confirmation whose item was removed under it answers 409
  `catalog.item_removed` (refused before installing anything, and also when the removal's cleanup
  took the extension out between its steps, for a first or a new version) instead of 404
  `extension.not_found`.
- f2786a6: At org level, applying a suggested appearance judges the followed platform default theme by its
  eligibility: a stored default that is no longer eligible renders the built-in, so applying the
  plugin's theme is reported as a change. `permissions.client: true` without a client section is
  reported as "permissions.client is true but extension.client is missing".
- b03397f: A bootstrap import of a plugin with client code (`extension.client`) is refused with
  `client.invalid`, naming the plugin and saying to take it out of `bootstrap.json`: client files are
  kept in object storage, which a bootstrap run may not have.
- 56fc173: A plugin whose client code was built for a newer client API than the kernel's `CLIENT_API_VERSION`
  is refused at import with `client.api_unsupported` (400), and the client shell reads never list a
  build of a client API version the web host does not run.
- 38e9f9b: Client reports are bounded: a report's `contribution` must be null or a component id of that
  build's manifest (another id is 404 `client.not_found`, a string outside the component id grammar
  400), and the admin extension views read at most the newest 50 reports per extension in SQL. The
  admin view's client build is the one a live replica serves (the old build beside an upgrade
  awaiting approval or failed), not the install record's package. The delivery route refuses builds
  of a client API version the kernel does not support, as the shell reads already omit them. A
  replica whose running instance's own package goes pending or failed still reports serving it, so
  its client code stays.
- 914e022: `ctx.ui.view` / `ctx.ui.action` on an undeclared component name `permissions.ui.components` in the
  refusal. A UI arrangement entry of the wrong kind is refused with a message naming the slot and what
  it takes (`{ hidden, order }` on a list slot, `{ use }` with a contribution key or null on a single
  slot).
- 5d464ce: The client stylesheet rule is one function in the SDK: `clientCssProblem` (with `wrapClientCss`, the
  `@layer extensions` wrap the packer stores). `capybara-plugin pack` runs it on the file as it stores
  it and the kernel's import runs it on the stored bytes, so a plugin that packs cleanly imports
  cleanly: a broken `url(` fragment, a bad url token or a brace that would end the
  `@layer extensions` block early is refused at pack time (`client-css-remote`), not only at import.
  The packer no longer loads the kernel for this.
- 8c49d09: The shell element publishes `run=`, `theme=<plugin>/<file id>`, `motion=` and `sidebar=rail|full` in
  `data-cap-state`; the open conversation's log is turned into client events on the client (history
  loaded on open emits nothing). `ThemeRef` gains `key`.
- Updated dependencies [c4b4f6f]
- Updated dependencies [f172ba6]
- Updated dependencies [f2786a6]
- Updated dependencies [460567f]
- Updated dependencies [ec5f411]
- Updated dependencies [107a004]
- Updated dependencies [25e6ef3]
- Updated dependencies [e531e6d]
- Updated dependencies [5d464ce]
  - @capybara-hq/plugin-sdk@0.1.0-rc.11

## 0.1.0-rc.14

### Patch Changes

- 848fb39: Setup guides v2 kernel checks: `capybara:public-url`, `capybara:webhook-public`,
  `capybara:webhook-received` (the gateway marks an accepted webhook in Redis, at most once a minute
  per connection, kept 7 days), `capybara:connection-active`, `capybara:oauth-client`,
  `capybara:connector-tools`, `capybara:connector-connected` and `capybara:oauth-token-endpoint`, which
  probes the token endpoint with the stored client and a fixed invalid code (through the kernel's
  network rules, no redirects, nothing logged or stored). The guide route returns the guide's
  `template`; check runs need the connector's live platform template, read the cache again after
  taking the run lock, and redact the sent forms of a connector's credentials too.
- 2f01b01: Setup guides v2 checks: extensions register setup checks with `ctx.setup.check` (only during
  setup, ids from `permissions.setupChecks`, recorded in the permission snapshot without blocking
  loading). `GET …/catalog/:itemId/guides/:guideId/checks` reads the cached state of a guide's checks
  and `POST …/checks/:checkId/run` runs one (30 a minute per account): results cached in Redis per
  target, mode and (for member checks) account, single flight across replicas, a 10 s force cooldown,
  8 concurrent runs per org, a 10 s time limit, and every result validated, redacted by the target's
  and the extension's secrets and validated again. The `Platform` tool gains `setup.status` and
  `setup.check`. Guide acks of channel connections and connectors follow the guide read's catalog
  visibility.
- 155c1cf: Setup guides v2 for connector templates: the guide route renders a template's guide for the org's
  connector made from it (`connectorId`, `connectorName`), connectors created from a template record
  the guide they were set up with (`connectors.guide_ack`, migration 0106, which also clears the v1
  acks of channel connections), connector views carry `setupGuide` and `guideDrift`, and
  `POST /api/v1/orgs/:orgId/connectors/:connectorId/guide-ack` confirms an updated app (409
  `connector.guide_changed`; a human-only Platform exclusion). Catalog template entries and the
  connector template list carry `guide`; the platform update preview lists `guideChanges` with org
  counts.
- 70a50f5: Complete the `Platform` tool's `setup` domain: `setup.guides` lists the setup guides a person may
  help with (targets, drift, cached check counts, web pages) and mirrors the new
  `GET /api/v1/orgs/:orgId/setup-guides` route; `setup.read` returns a guide rendered as Markdown
  (checks as `- [check <id>]` lines) and mirrors the org guide route, which is no longer excluded.
  Every setup operation is read class; secrets, OAuth consent and the guide ack stay human-only.
- 6622107: Setup guides v2: the kernel validates `guides/<id>.md` (and `.zh.md`) at import with the SDK
  validator, stores both documents as display files, and renders a guide per org, place, mode,
  audience, locale and target (`GET …/catalog/:itemId/guides/:guideId` now returns blocks, checks,
  unresolved variables with reasons and the v2 drift hash). Channel connection acks use the v2 hash;
  a version imported with a v1 `setupGuides` entry shows no guide. The super admin previews a guide
  with `GET /api/v1/admin/catalog/:itemId/guides/:guideId` (a Platform exclusion).
- Updated dependencies [70a50f5]
- Updated dependencies [aa81e5a]
- Updated dependencies [2219734]
  - @capybara-hq/plugin-sdk@0.1.0-rc.10

## 0.1.0-rc.13

### Minor Changes

- c12e7a7: Org admins and the super admin can hide and reorder extension contributions per UI slot: the org
  setting `uiArrangement` and the deployment setting `uiArrangement` (an org's entry replaces the
  platform's for that slot). Hidden means not listed: the contribution lists apply it, the view,
  action and embed routes do not. `GET /orgs/:orgId/ui/arrangement` and `GET /admin/ui/arrangement`
  list the slots with their items for the arrangement page.
  The lists are grouped by anchor in the slot's anchor order also for a slot no arrangement names.
- 17fdfb1: `GET /api/v1/ui/slots` lists the UI slot catalog for any signed-in person, and the Platform
  operation `ui.slots` (new `ui` domain) lets an agent read it.
- 0e765e2: The extension host resolves each UI contribution's slot once per load: a contribution to an unknown
  slot or slot version is dropped (the extension still loads), logged once, and listed as `uiDropped`
  on the admin extension view. Contributions still on the deprecated `place` load unchanged (info
  log). The contribution list no longer carries `legacyPlace`, and contributions to slots without a
  place (agent, org settings, platform) are not listed or served through the org routes yet.
  A file previewer whose embed names a dropped contribution is left out (one warn per load) instead
  of failing the extension.
- 18defa0: `platform.page` contributions are served to super admins on org-less routes under
  `/api/v1/admin/ui/` (`contributions`, `views/:plugin/:id`, `actions/:plugin/:id`,
  `embeds/:plugin/:id/token`, `stream`): the extension must be running (no org enablement applies)
  and gets the platform's deployment config. `UiRenderArgs` / `UiActionArgs` become unions narrowed
  on `scope`: the platform variant has `role: "superAdmin"` and no `orgId`. `EmbedClaims` gain
  `scope: "org" | "platform"` (`orgId` absent exactly for the platform scope); a platform token
  verifies only for a `platform.page` contribution while the account is still an active super admin,
  and an org token never verifies for one. `ctx.ui.invalidate` takes no `orgId` for a `platform.page`
  contribution (refreshing the admin console's stream) and throws when one is given.
- cf93278: The org UI routes gate every contribution by its slot: the slot's `minRole` (`org.settings.section`
  admin and above, `org.page` member and above, conversation and agent slots any member), then its
  scope (a readable conversation; an agent the caller can read in this org). `platform.page` is never
  listed or served through an org route. `GET /orgs/:orgId/ui/contributions` takes `?slot=` and lists
  `slot` and the resolved `after` anchor instead of `place`, ordered by extension name, then manifest
  order. Views, actions and embed tokens take `agentId` for `agent.detail.section`; embed claims carry
  it, and `ctx.ui.verifyEmbedToken` returns null when the current role no longer meets the slot's
  `minRole`. `UiRenderArgs` gains `slot`, `scope` and `agentId`; `EmbedClaims` gains `agentId`.

### Patch Changes

- 0a5b15d: One name: devices. Environments become devices everywhere in the kernel: migration 0105 renames the
  tables (`devices`, `device_instances`, `device_defaults`, `device_machines`), the `device_id` columns,
  indexes and constraints, turns `source` `device` into `local`, the provider `@device` into `@local`
  and the log event `environment_paths` into `device_paths`. Config `environments.*` becomes
  `devices.maxPersonal` and `devices.local.*` (`CAPYBARA_DEVICES__…`); error codes `environment.*`
  become `device.*` and the sign-in codes become `device_sign_in.*`; routes move to
  `orgs/:orgId/devices…`, Platform operations to `devices.*`, the IM command to `/device`, sandbox
  file systems to `cap-device-<id>` (existing cloud files under `cap-env-<id>` are left behind) and
  the sign-in `verificationUri` to `<web>/devices/link`.
  
  Upgrading: sandbox jobs queued by the previous kernel (instance destroys, file resets) are dropped
  (the hourly sweep still cleans deleted devices; a file reset must be requested again), and audit
  rows written before the upgrade keep their `environment.*` action names.
- 199f895: UI contributions name a slot (`slot: "conversation.panel"`, optionally `@<n>`, plus `after` for
  slots with anchors); `place` stays accepted as a deprecated input. `validateUiContributions` now
  covers only structural problems, and the new `resolveUiSlots` drops a contribution to an unknown
  slot or version instead of failing the extension. `normalizePlace` is removed.
- Updated dependencies [ec79610]
- Updated dependencies [d495d7d]
- Updated dependencies [18defa0]
- Updated dependencies [0a35407]
- Updated dependencies [cf93278]
- Updated dependencies [199f895]
  - @capybara-hq/plugin-sdk@0.1.0-rc.9

## 0.1.0-rc.12

### Patch Changes

- 8469cb8: The workspace 连接器 page is cards: every connector, and every connector template of a plugin on in
  the org that has no connector yet, switched off or not. Org admins 启用 a template and go straight
  to its input (补充配置); members 连接 a personal connector and, once connected, set 权限: their own
  允许 / 询问 / 禁止 per tool for their connection (`GET` / `PUT …/connectors/:id/tool-policies/me`,
  migration 0104). A connector tool call resolves the org's lock, the member's 禁止, the agent's
  setting (which may now be `allow` for a connector tool), the member's 允许 / 询问, then the org
  default. Connector templates and connectors show their plugin's icon, and the admin connector
  templates list and detail show the template's display name with the id as meta.
- 3568c55: Importing a plugin whose connector template has an auth or endpoint object no longer fails with
  `plugin.review_stale`: the review hash is computed over canonical JSON, so the jsonb round trip of
  the stored review no longer changes it.
- f60b796: `GET /orgs/:orgId/conversations/groups` gives each group's agent its avatar and profile time
  (`agent.profile: { avatar, updatedAt }`, the agents API's shape), and the sidebar draws the group
  titles from it: the agent's pixel avatar or image shows on every page, not only when the agents
  list happens to be cached; an agent without an avatar still shows its initial.

## 0.1.0-rc.11

### Minor Changes

- bbd508e: The admin component list gives each theme its name and swatches (`theme: { name, swatches }`), and
  an org's theme switch-off preview lists whether it is the org's default and how many members picked
  it (`preview.themes`), so the pickers and dialogs show them.
  
  An org owner's update preview names the orgs whose default a removed theme is (in `orgNames`) and
  counts only the owner org's own people in `pickedBy`.
- 00e742e: Serve themes: the public, immutable `GET /api/v1/themes/:id/:version/theme.css` (rendered from the
  stored theme, every value re-validated) and `…/assets/:file`, and the public
  `GET /api/v1/platform/theme`; new error code `theme.not_found`.
- b2b3faa: Plugin import, sync, update and removal carry themes: a plugin's `themes/*.json` (or
  `manifest.themes`) are parsed, readability-checked and their fonts and logos validated at import
  (refusals `theme.invalid` / `theme.unreadable`), synced as platform theme components with their
  sanitized assets under `deployment/platform/themes/<id>/<version>-<catalogVersion>/`, updated with
  their plugin and removed with it. Themes-only org uploads pass the custom content gate.
  A stored theme version holds only the theme file's own values (merged with the built-in tokens
  where they are used), and a catalog version is not judged for readability again on update or
  rollback, so a core token change neither blocks nor re-versions existing themes.
- f120273: Themes are components with scope, org switches and previews: theme ids are unique among the
  themes on in an org (`theme.id_taken`), previews of changes that take a theme away list the orgs
  whose default it is and how many people picked it, and changes that would take the platform
  default theme away from an org are refused (`theme.platform_default`).
- 2191e44: Which theme applies: the platform default (`uiTheme` in the deployment settings, a platform theme
  whose scope is `all`), the org default and personal lock (`theme` in the org settings) and the
  person's pick (`theme` in `PUT /api/v1/me/preferences`, which is now a partial update) are checked
  where they are set (`theme.not_available`). `GET /api/v1/orgs/:orgId/themes` lists the themes on in
  the org with swatches, the viewer's resolved theme and the org's setting; the Platform tool gains
  `themes.list` and the theme fields in its settings operations.
- c489ee6: Add storage for the `theme` component kind: `platform_themes` / `platform_theme_versions`, the
  `theme` kind in the component scope, switch and install component tables, and `accounts.theme`.

### Patch Changes

- Updated dependencies [c1c7b0f]
- Updated dependencies [ff5e3bf]
- Updated dependencies [00e742e]
- Updated dependencies [0158d0c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.8

## 0.1.0-rc.10

### Minor Changes

- 5ec789c: IM time zone and language per person: channel@1 `InboundSender` gains optional `timeZone` (IANA)
  and `locale` (`zh` / `en` or a BCP 47 tag). The kernel records on an IM `user_message` the
  platform's zone (when valid), else the account setting, else the org default, and the platform's
  language (`zh` / `zh-*` Chinese, any other tag English), else the UI language of the person's most
  recent web message in the org, else the org's `locale`. Any message without a language uses the
  latest web language the same way, and run start falls back to the author's settings for a message
  from an older log. The fake channel's sender profile takes `timeZone` and `locale`.
- f74afee: Plugin setup guides: an import validates and stores a plugin's `setupGuides` template files with
  the version; `GET /api/v1/orgs/:orgId/catalog/:itemId/guides/:guideId?mode=&connectionId=&name=`
  renders a guide for the org (the catalog icon's visibility, `channels.manage` for a channel guide)
  with a fixed set of safe variables (`publicUrl`, `webhookUrl`, `signInCallbackUrl`,
  `connectionName`, `orgName`, `pluginName`, `pluginVersion`, `mode`; never a secret). Channel
  connections record the guide they were set up with (`guideAck`, migration 0099), carry
  `setupGuide` and `guideDrift` when an upgrade changed the templates of their mode, and
  `POST /api/v1/orgs/:orgId/channels/:connectionId/guide-ack { hash }` confirms the platform app was
  updated. `GET channels/schema/:plugin` gains `guide`.

### Patch Changes

- 6599de8: The bootstrap pins move to the jina and connector-openapi releases whose icons stay in color on dark
  backgrounds (capybara-hq/plugins#30).
- 2de4f26: The bootstrap plugins move to the releases that ship an icon (capybara-hq/plugins#27), and the
  marketplace pin follows that commit.
- dbea14d: Deleting a platform plugin whose extension is still enabled is refused with 409
  `catalog.extension_enabled` (disable the extension first, as an uninstall requires); the admin
  plugin page says so in the delete confirm and links to the extension.
- fa23383: Plugin icons, connector template icons and setup guide files are kept in PG (`catalog_files`,
  migration 0100) instead of object storage, so a bootstrap plugin that ships an icon imports before
  any object store runs and a deployment without an object store still shows icons and guides. The
  staging cleanup removes the ones nothing lists any more.
- eb83fb5: Catalog and marketplace icon fixes. A display file inside a skill directory or at a template's
  path (a plugin icon under `skills/<name>/`) is also stored in object storage, so the platform sync
  of that skill no longer fails. Marketplace icons: a failed icon write is recovered by the next
  refresh at the same commit; failed icon URLs are retried after 6 hours, after the URLs never
  tried; stored icons are checked again (sha256 and content) when served.
- 09dea3e: A connector template file may say `"defaultEnabled": false`: the template then starts switched
  off in every org, even where its plugin is on, until an org admin switches it on, and while off it
  creates no connector and needs no org input (no 需要配置). Ignored for a builtin plugin and for a
  template the super admin gave its own scope.
- c85f0b6: Connector templates shipped `"defaultEnabled": false` show up correctly in previews. Moving one
  from its own scope back to following its plugin lists the orgs it turns off in. A platform update
  no longer asks for input on an added template that is shipped off. An update that changes
  `defaultEnabled` on a template lists, for each org without a switch of its own, the template
  under `needsConfig` (now on) or under the new `turnedOff` (now off, with the agents using it and
  the connectors it keeps). OAuth hardening: an auth preset's `tokenTypes` refuses `DPoP`, and a
  token endpoint's HTTP 200 with RFC 6749's `temporarily_unavailable` or `server_error` counts as
  unavailable instead of a refusal.
- cafa6e4: A person's default environment left behind by a sandbox provider switch is now shown as
  「个人环境（Docker 沙箱）」 / "Personal (Docker sandbox)" (the provider's display name, not its
  plugin id), and switching back to that provider makes it the default again, with its files,
  instead of creating another empty default. Renaming such an environment makes it an ordinary one.
  
  Rolling deploys: replicas older than migration 0096 still rename a demoted default
  `Personal (<plugin id>)` instead of marking it; that is accepted before 0.1.0, so don't run old
  replicas alongside new ones across this upgrade.
- c3e12b3: A second enabled provider of a single-provider extension point now shows as a conflict (replica
  reason and status `conflict`, naming the provider in the way) instead of a missing dependency, and
  loads by itself once the other provider is disabled.
- 60ce217: IM approval cards show what the web shows, never the raw call input: the approval card's
  `inputPreview` now carries one line, the tool's confirmation summary in the card language (a
  Platform operation's `summary`), else the tool's title and key argument (`Title: arg`), redacted
  and at most 300 characters; the full input stays behind the card's web link. `renderCardAsText`
  labels the line Summary / 摘要 and leaves it out when it is empty.
- 3cbf6e8: Kernel-generated IM text speaks the person's language, not the org's: `/new`, `/env`, bind prompts
  and card-click replies use the sender's platform language, else the bound person's latest web
  message language, else the org's; delivered cards and notices use the language recorded on the
  conversation's latest user message (in a group thread, the person who triggered the run).
  `ChannelSendArgs.locale` carries that language to the extension.
- ff9cd78: The workspace 插件 → 市场 tab shows plugin icons too: the org marketplace entries carry `icon`, the
  item's org icon when the org sees the imported plugin, else the marketplace icon on
  `GET /api/v1/orgs/:orgId/marketplaces/:id/icons/:sha256` (org admins, gated like the org browse).
- 2435645: Marketplace rows show icons: an imported plugin its catalog icon, otherwise the icon its
  marketplace entry names. The kernel downloads entry icons on refresh through the marketplace
  network rules (or reads them from a git marketplace's commit), keeps real svg / png files of at
  most 64 KiB in PG (migration 0101) and serves them to super admins on
  `GET /api/v1/admin/marketplaces/:id/icons/:sha256`; the admin entries carry `icon`. A bad icon never
  fails the refresh.
- ebe127f: OAuth connectors work with Slack-like token endpoints. A token response with `token_type: "user"`
  (Slack's `oauth.v2.user.access`) is accepted and sent as `Authorization: Bearer`, like `Bearer`;
  an `oauth_code` / `oauth_client` auth preset may list more accepted types in `tokenTypes`, and
  any other type is still refused (`unsupported_token_type`). A token endpoint error reported as
  HTTP 200 with `{ "ok": false, "error": … }` (or an `error` and no token) is a refusal with that
  code, like a 400: `invalid_refresh_token`, `token_revoked` and `token_expired` join `invalid_grant`
  in deleting the person's connection so they are asked to reconnect, transient codes such as
  `ratelimited` count as unavailable, and other codes keep the credential.
- 48b244e: Plugin icons wherever the kernel shows something a plugin brings: channel connections
  (`pluginIcon`, `pluginDisplayName`), org and admin extensions, model providers and the catalog
  lists carry the URL of their plugin's icon for the reader's scope (org or admin icon route; null
  without one, or when the org may not see the plugin). The web draws it as the mark, falling back to
  the initial, and the org channels page is a card list.
- 733a954: After an environment's files are reset (on the environments page, by the Platform operation, or
  after they were lost), each conversation of the environment now learns on its next sandbox command
  that the files were reset, instead of being told the instance restarted with its files kept. The
  kernel counts resets itself, since a provider may give the new file system the old id. A connected
  machine's lost directory recreated by a new `capybara-device login` counts as a reset too. So does a
  new login from another machine, or from another directory or mode on the same machine.
- a4ab6e3: A sandbox provider that can't be reached (connection refused, unknown host, a dropped connection)
  now gives the sandbox tools an actionable error instead of a generic failure: a connection that
  never opened says nothing ran and an admin must check the sandbox extension; one that broke
  mid-call says to check the sandbox before retrying. The raw error stays in the kernel log.
- f035baa: Switching a channel connection's inbound mode no longer clears the setup guide update notice: the
  mode switch moves the recorded guide on only when it shows no drift, so the notice stays until a
  person confirms 「我已更新应用」. The 接入指南 says why a variable has no value (saving the
  channel on 新建渠道, or the public address and webhook address a super admin sets in the
  deployment settings), and the guide read is keyed by the plugin version so an upgrade shows the
  new manifest.
- 0e8592b: A single-provider extension point (sandbox, object store, secret store, config source) takes one
  enabled provider: enabling a second one is refused with 409 `extension.single_provider_enabled`
  (disable the current one first), an import or bootstrap preinstall of a second one is installed
  disabled and says why, and two left enabled from before load the earliest enabled on every replica
  and after every restart (`extension_installs.enabled_at`, migration 0097). The admin console turns
  启用 off with a line naming the provider to disable and a link to it.
- cb6f42d: Single-provider extension points, follow-ups. An upgrade of an enabled extension whose new version
  newly provides a single-provider point another extension holds installs the new version disabled
  and says why (`leftDisabled`, the import / update / bootstrap results) instead of silently taking
  the point over. A required bootstrap entry whose point is held fails the bootstrap ("disable
  <other> and run the bootstrap again"). A point a required plugin holds cannot be replaced: 409
  `extension.single_provider_required`, and the admin console says so. Refusals name the provider
  actually loaded. When the elected provider fails to load, the admin console warns that the point
  has no running provider.
  
  Upgrading: a deployment that already had two enabled providers of one point (from before the
  one-provider rule) could switch providers on the rolling deploy, because migration 0097 picks the
  one enabled first by the audit. Migration 0098 prefers the provider replicas are running (a
  `loaded` replica status row, most recent heartbeat); with no such row the 0097 order stays, and the
  provider may change: check the admin console after the upgrade and disable the one you don't want.
- Updated dependencies [09dea3e]
- Updated dependencies [c85f0b6]
- Updated dependencies [60ce217]
- Updated dependencies [3cbf6e8]
- Updated dependencies [5ec789c]
- Updated dependencies [2435645]
- Updated dependencies [ebe127f]
- Updated dependencies [d6fd4a9]
  - @capybara-hq/plugin-sdk@0.1.0-rc.7

## 0.1.0-rc.9

### Patch Changes

- fe7c389: Connected environments groundwork: `device` environments and the `environment_machines` table
  (migration 0093), the `environments.device` config section, and the `environment.offline`,
  `environment.program_outdated` and `device.*` error codes.
- cfc888b: Device sign-in for connected machines: `POST /api/v1/device/authorize` and `/token` (RFC 8628
  shape, public), the confirmation routes `GET /api/v1/device/pending/:userCode`,
  `POST /api/v1/device/confirm` and `/deny` (web session), per-machine `cap_dev_` credentials
  accepted only by the device connection, `DELETE /api/v1/orgs/:orgId/environments/:id/machine`,
  and deleting a device environment revokes its machine.
- 60fe3b6: The gateway role holds connected machines' WebSocket connections at `GET /device/connect`: the
  machine credential and protocol are checked before the upgrade, one connection per environment
  across replicas under a Redis lease (the newest connection wins), relayed requests are forwarded
  and results written back; revocation, takeover, lease loss and shutdown close the socket.
- af3c477: The `@device` sandbox provider: sandbox operations on a connected environment are relayed through
  Redis to the gateway replica holding the machine's connection, waiting up to the operation's
  deadline plus `environments.device.reconnectGraceSeconds`; registered on every role.
- ebbfeb5: Sandbox tools use the instance's real paths: `validateSandboxPath`, `skillSandboxDir`,
  `skillSandboxPath` and `renderSkillBody` take an optional instance root, `validateSandboxPathShape`
  checks a path without its roots, and device protocol roots must be clean absolute paths; the
  kernel builds every model-visible path from the held instance's roots, tool descriptions say "the
  workspace directory", and each conversation records its environment's directories in an
  `environment_paths` system line on its first sandbox call and whenever they change.
- Updated dependencies [c505b45]
- Updated dependencies [ebbfeb5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.6

## 0.1.0-rc.8

### Patch Changes

- b98e6d1: Platform: `platform.preferences` and `platform.set-preferences` read and set your own time zone
  (mirroring `GET` / `PUT /api/v1/me/preferences`); the set is a personal, rememberable write.

## 0.1.0-rc.7

### Minor Changes

- fac6134: A builtin `CurrentTime` tool: the current local date-time with its UTC offset, the weekday, the time
  zone and the UTC instant. Without `timeZone` it uses the conversation's run context zone (else the
  org default, else UTC); an unknown zone is an actionable tool error. Read-only, allowed by default,
  and on for new agents with the other default builtins.
- 489ef01: Platform tool phase 2: the rest of the UI.
  
  - **Inbox and pending reads.** These cover:
    - your inbox and the platform inbox;
    - approvals waiting for you (summaries, never the call's input);
    - pending requests;
    - extensions waiting for permission confirmation (permissions, never config);
    - dismissing notices.
  
    Decisions stay on the web.
  - **Channels and org settings.** Channel connections are read without credentials (the webhook URL
    is included). An agent can change a channel's binding or remove it. Org settings can be read and
    changed, including the Platform tool switch, which applies from the next call.
  - **Evals.** Sets, cases, runs, labels and estimates are available as metadata and scores only.
    Case content and outputs stay on the web, and cases are labelled "case <n>".
  - **Connectors, agents and the rest.** Connectors can be refreshed and deleted. Agents can be
    deleted (never remembered) and have their versions read. A pending connector can be bound to an
    agent, and connector setup can be requested and its status read. Agent templates can be updated,
    shared and deleted. Background tasks can be listed and stopped (each stop is asked, never
    remembered). File previewers and model reads
    are covered too.
  - **Environments** (personal): list, read, create and rename. Delete and files reset are never
    remembered, and their cards warn that files are destroyed and that bound conversations lose their
    sandbox. The environment the conversation itself works in is refused.
  - **Agent skills and skill changes**: list and remove an agent's skills (shared agents are always
    asked) and list invocable skills. Skill changes can be read as a summary; deciding stays on the web.
  - **Prechecks** deny known failures before the card.
  - **Admin results.** Platform component writes name the orgs a component is on in and is named for.
    The platform inbox keeps the admin console's total when more than 100 items wait, and says how
    many of the newest it listed.
  - **Audit detail.** A write made through the Platform tool records
    `{ via: "agent", operation, agentConversationId, agentRunId }`, so the row's own `conversationId` /
    `runId` (an eval case's source run, for example) are no longer overwritten.
  - **Tool description.** The `Platform` tool's description names the current operation families.
    Its spec hash changes once, so remembered `Platform` grants and approvals pending at deploy are
    asked again (never wrongly allowed).
- 8a016b4: Platform tool phase 2, workspace and admin operations: about 95 new operations.
  
  - **Conversations** (your own): list, read, events, usage, files, sub-agents, the agent tree, the
    environment, rename, archive and unarchive. Delete and stopping another run of yours are never
    remembered. The new static `rememberable: false` marks an operation that always asks.
  - **Skills and components**:
    - switch a skill, agent template or connector template on or off in the org;
    - share and delete skills;
    - for the super admin, component scope, deployment disable and "shown to other orgs" (all with
      previews), and updating an agent template.
  - **Admin console** (super admin, own private agent only):
    - accounts: list, read, create, disable and enable;
    - orgs and their limits, deployment settings, models, prices and the default model per purpose;
    - plugins, extensions and marketplaces: deployment state, enable, disable, upgrade, scope, and
      import prepare.
  
    Admin data is shown in full. Items owned by other orgs are counted and refused.
  - **Creating a user** takes no password:
    - the kernel generates a one-time initial password;
    - it is shown once, on the web, only to the super admin who approved;
    - it expires after 24 hours, and an hourly job removes unread ones;
    - the account must change it at first login.
  - **Fence**: `check:platform-ops` gains `platform-op-double`, which reports a route that is both
    mirrored and excluded.
- 89b1439: Platform tool phase 2, foundations:
  
  - **Shared schemas.** Operations build their input from their route's exported schema. A parity
    test fails when they drift apart: a type, bound, pattern or required field, a nested or renamed
    field, or an undeclared omission or extra. Deliberate differences are declared with `omits`,
    `extras`, `renames` and `loosens`.
  - **Checks before the card.** Writes run a read-only `precheck` before the confirmation card. When
    the write is known to fail, the tool returns the reason and no card appears. The precheck runs
    again on resume after approval.
  - **Errors with a next step.** Errors name the next step for the actor's role (super admin, org
    admin or member). `check:platform-ops` gains `platform-op-errors`.
  - **Why an extension is unavailable.** An installed extension that is not loaded now says why. The
    org extensions API gives its deployment `status` and a `reason`, such as
    `needs_deployment_config`, `pending_approval` or `failed`. A plugin not on in the org whose
    extension cannot run is `unavailable` with the same reason.
    - The 扩展 and 插件 pages show it (不可用 · 缺少部署配置) with the next step for the viewer's
      role. The super admin also gets the admin console link.
    - `plugins.set-enabled` refuses such a plugin before the card.
    - `plugins.list` and `extensions.list` return compact rows with `state`, `reason` and `next`.
- ca3c570: Agents know who they are and who they talk to (run context): run start writes a `run_context`
  event (the agent version's name and description, the org, today's date, the time zone and language
  of the person whose message started the run; a sub-agent's own name and who dispatched it), first
  in full, then only what changed; the model sees it as a system message at its position and in full
  again after a compaction summary. Every message records its sender (display name and org role; an
  anonymous IM guest by IM name) and a sender line names it when the sender changes. Messages take
  the browser's `timeZone` and `locale`; `GET` / `PUT /api/v1/me/preferences` sets a person's time
  zone, the org settings an org default (`timeZone`). The agent definition gains `description`
  (saved as a version; the profile PATCH no longer takes it). model-fake reads a message's script
  without the sender line.
- 40c8ee0: Tools are on by default: an agent has every builtin, every tool of the extensions enabled in the
  org and every tool of the org's connectors, and its definition stores only what it turns off
  (`disabledTools`, replacing the enabled `tools` list; migration 0092 rewrites stored agents and
  org-made templates to "nothing turned off"). A newly added builtin reaches existing agents; a
  connector the org sets up is on for every agent; tools that cannot run now are left out quietly.
  The Platform tool's agent operations and `platform.me` use the new shape. `createAgent` in
  `@capybara-hq/testing` takes `disabledTools`; model-fake calls a tool on its own only when a
  request offers exactly one.

### Patch Changes

- 58dc1ae: Bootstrap preinstalls the native model platform providers `deepseek`, `bailian` (Alibaba Cloud Model
  Studio) and `ark` (Volcengine Ark) at 0.1.0-rc.0, off in every org until switched on; the official
  marketplace pin moves to capybara-hq/plugins d0cd2d17.
- e0f22ae: Platform tool: `agents.update-profile` sets an agent's preset avatar (or none) and its quick
  actions, confirmed like `agents.update` (rememberable only on your own private agent).
  `agents.update` takes the agent's description (saved with the definition), and `platform.me`
  returns the agent's profile. The last `later` exclusion is gone: the category is removed and
  `check:platform-ops` fails any `later` entry.
- 71858cf: An extension unloaded because a required extension point lost its provider re-reads its deployment
  config when the provider returns: it comes back on the config saved meanwhile, and stays pending
  configuration when its config was cleared, instead of returning on the old values and secrets.
- Updated dependencies [f31ec88]
  - @capybara-hq/plugin-sdk@0.1.0-rc.5

## 0.1.0-rc.6

### Minor Changes

- 4a92acb: Model kinds and display fields on `ModelInfo`, an optional `embed` on `ModelProvider`, `{ orgId, config }` call options, `validateEmbedResult`, and an `embedding` usage purpose whose conversation fields are optional.
  
  `ctx.models.embed` / `describe` for extensions that declare embedding purposes in
  `permissions.models` (no longer reserved): the kernel resolves the org's model for the purpose,
  splits batches by `maxBatch`, validates results, records a `model_usage` row per call and delivers
  it through `usage.report` with purpose `embedding`. Each batch is limited by the new hot config
  `models.embedTimeoutMs`; `embed` takes an optional per-call `signal`. `capybara-plugin check` reports `ctx.models`
  without `permissions.models` as `perm-models` (was `perm-reserved`).
  
  `ctx.models.embed` fires the `model.request` hook once per call, before anything is sent, so policy
  hooks (DLP) see the texts sent to embedding vendors. `ModelRequestHookPayload` is now a union:
  `ModelCallRequestHookPayload` (steps, compaction, titles, `WebFetch`; the former interface) or
  `EmbeddingRequestHookPayload` (`purpose: "embedding"`, `orgId`, `extension`, `embeddingPurpose`,
  `provider`, `model`, `input`, `dimensions?`, `inputType?`, no conversation fields); narrow on
  `purpose` before reading `request`. A policy denial rejects the call with the new error code
  `model.hook_denied` (403; an extension route that lets it escape answers 403, not 500), writes a
  `hook.denied` audit row and records no usage. `model.response` does not fire for embeddings.

### Patch Changes

- Updated dependencies [4a92acb]
  - @capybara-hq/plugin-sdk@0.1.0-rc.4

## 0.1.0-rc.5

### Minor Changes

- 49ae0b5: Agents can select extension tools: the agent page's Tools section lists the tools of the extensions
  enabled in the org (new `GET /api/v1/orgs/:orgId/tools/extensions`) and adds or removes their
  references; a selected tool that is unavailable stays listed as unavailable with the reason.
- d423777: Agent templates (plugin component management phase 4): any member creates a private agent from a
  usable template (`POST /api/v1/orgs/:orgId/agents/from-template`, with `…/preview` and a `previewHash`
  that goes stale with 409 `agent.template_preview_stale`; an org admin may choose another visibility).
  The agent records its provenance (migration 0085: `created_from_template_id`, `_version`, `_name`) and
  carries the connectors the org lacks as model-invisible `pendingConnectors`, bound with
  `POST …/agents/:agentId/pending-connectors/:key/bind` or, for a member, requested through one
  `connector_setup` inbox request per agent that the org admins configure or reject. Org admins save an
  agent as an org template (`POST …/agents/:agentId/save-as-template`: platform connectors become
  `{ template }` entries, others a "needs a connector" entry with no credentials) and edit, delete and
  share org templates. Connector views name their platform connector template (`platformTemplateId`).
- 0f383d7: `GET /api/v1/orgs/:orgId/conversations/:id/agent-tree` returns a root conversation's agent tree (each
  node's status, model, time, tokens, tool calls and children; owner only), and `subagent_progress` now
  reaches the stream of every ancestor of the progressing sub-agent.
- 8f7a0a5: Background sub-agents (agent map spec `docs/superpowers/specs/2026-11-06-agent-map-design.md`).
  `Agent` dispatches sub-agents in the background: its result is immediate (the agentId), the parent
  run goes on or ends while the child works, and a child's finish reaches its parent as a
  `subagent_delivery` event (the final reply when it handed back nothing). `resume` is removed from
  the `Agent` input. A run that ends no longer stops its background children; only a forked skill's
  sub-agent still runs in the foreground. The wait sweep writes a finish delivery its finisher never
  wrote.
  
  New builtin tools: `SendMessage` (`{ to, message }`) sends to one of the caller's own sub-agents
  by agentId (absorbed by a running one at its next step; an idle one starts again with its context,
  counted as a dispatch and run as the sender's trigger account) or, from a sub-agent, to `"parent"`
  (a `note` delivery); `SubagentHandback` (`{ message }`, sub-agents only) delivers a report and the
  sub-agent keeps its turn. Sub-agents may dispatch their own sub-agents down to `subagents.maxDepth`
  levels below the root, each with its frozen `subagents` block. `subagent_delivery` is absorbable
  like a message (`user_message.dispatch.kind` tells a parent's message from the task); full-run
  replays feed recorded deliveries at their step, seed a sub-agent wake run from
  `run_started.triggerSeq` and never dispatch, send or hand back, and logs written before this change
  still rebuild with zero drift. The Claude Code tool map names `SendMessage` as a same-name tool.
  
  Upgrade note: do not mix replicas across this change. A worker without it stops a finished run's
  children (all of them are background children now) and reports a child's finish without the
  delivery; stop every old worker before new ones take sub-agent jobs. A parent run left in a
  (non-fork) `subagents` wait by the old version is resumed by the wait sweep (`sweepStuckRuns`,
  after its grace period); a child still running then delivers its finish in the background, and one
  that already finished under the old version gives its report as that `Agent` call's result, since
  the old finisher wrote no delivery for it.
- 90c6125: Bootstrap plugins: `openai-compatible` and `object-store-s3` move to 0.1.0-rc.1, and the manifest preinstalls `anthropic`, `openai`, `connector-mcp`, `connector-openapi`, `jina`, `sandbox-docker` and `todo` as optional entries (installed and enabled on the deployment, off in each organization until an org admin switches them on). `marketplace.commit` and the compose sandbox build contexts move to the plugins commit that lists them.
- 16225b1: `GET /api/v1/orgs/:orgId/connectors/kinds` lists the connector kinds whose extension is enabled in the org, with the plugin providing each. The connector install wizard offers only those kinds, and with none it points to Plugins instead of failing at the end.
- 789068d: Environments (phase 1, spec 2026-11-07-environments-design): conversations run their sandbox tools
  in a person's environment instead of a sandbox of their own. Each member gets a default personal
  environment per org (created on first need) and can create more, at most `environments.maxPersonal`
  (new config, default 10, hot). A conversation is bound to one environment when it is created
  (`environmentId` on `POST /api/v1/orgs/:orgId/conversations`, else the owner's default) and keeps
  it; its sub-agents share it, and access is checked on every sandbox tool call. New API
  `/api/v1/orgs/:orgId/environments`: list, create, get, rename, delete (the instance and files are
  destroyed by a job) and `POST /:id/files/reset` (a `sandbox-reset-files` job empties lost files,
  202). In IM, `/env` in a direct message lists the person's environments and `/env <name>` picks the
  one the next new conversation uses. Instances are suspended and destroyed when idle; files stay
  until the environment is deleted. Attachments go to `/workspace/attachments/<conversation>/` and
  skill files to `/skills/<name>@<digest>/`. The kernel drives `sandbox@2` providers only (separate
  file systems and instances; a `sandbox@1` plugin is refused). `sandbox.image` has no default any
  more: unset, each provider uses the image published with its own version. The worker job
  `environments-legacy-cleanup` destroys the per-conversation sandboxes of earlier versions (the
  legacy `sandboxes` rows; rows of a provider that is not loaded are kept). The web app has an
  environments page and an environment picker before the model in the composer.
- 7c8d05e: Extension points list the majors the kernel accepts (`EXTENSION_POINTS[name].majors`). The kernel
  refuses a plugin that provides an unsupported major (such as `sandbox@1`) with
  `extension.unsupported_extension_point` and asks it to upgrade.
- 2a12327: Marketplace entries accept `deprecated: true | { reason? }` (SDK `MarketplaceEntry.deprecated`,
  normalized by `marketplaceEntryDeprecation`; JSON Schema regenerated). A maintainer sets it by hand
  on a published version's entry; `capybara-plugin marketplace --write` keeps it, and the `--base`
  integrity rules ignore it. The kernel returns `deprecated` on marketplace entries, never reports a
  deprecated version as newer or as an item's latest marketplace version, picks the newest stable
  non-deprecated compatible version when an import names none, and refuses importing or requesting a
  deprecated version with 409 `marketplace.entry_deprecated`. The market lists show the newest stable
  version on each row (prereleases fold into 其他版本 unless no stable version can be imported) and
  list deprecated versions under 其他版本 as 已废弃, with the reason, not importable.
- 12fd552: Marketplaces list one entry per plugin. `plugin.json` `description` accepts `{ en, zh? }` as well as a string (English; read it with the SDK's `pluginDescription`), and marketplace entries accept an optional `displayName: { zh, en }`. `capybara-plugin marketplace --write` keeps one entry per public plugin at its current version, with `summary` from the localized description and `displayName` from `plugin.json`, replacing a plugin's entry when its version moves; `--check --base` replaces `marketplace-append-only` with `marketplace-version-decrease` (an entry's version only increases) and `marketplace-integrity` (a published version keeps its integrity). `capybara-plugin check` warns, without failing, when a public plugin's description has no `zh` (`release-description-zh`; findings may now be warnings). The kernel returns an entry's `displayName` (null without one) and searches it, and a single-plugin git marketplace takes the summary and display name from `plugin.json`; a catalog item keeps the English description. The market lists show the display name, else the name. model-fake gets a Chinese description.
  
  `--write` also refreshes a listed entry's `summary` and `displayName` from `plugin.json` (`marketplace-display-stale` in `--check`), and `marketplace-version-decrease` also fires when a plugin moves back to an older version a base in the older form lists. Catalog item views (admin and org) and the import review carry `descriptionZh` (the latest version's Chinese description, or null), and the plugin pages show the description in the UI language.
  
  Release order: release core and upgrade the deployed kernels before `capybara-hq/plugins` publishes
  plugins whose `description` is an object (older kernels reject it) and before the official
  marketplace drops older versions.
- 9f554a3: Org members can read the org's 扩展 page: `GET /api/v1/orgs/:orgId/extensions` is the new action
  `org.extensions.read` (member and up); a member gets each extension's state without its config, the
  secrets' state, the config schema or the permission list, admins keep the full view. The page
  hides every switch and config control for members.
- 99a00cd: Platform and org layering: org admins can switch off `all` plugins and components, deployment config
  fields carry org levels with per-org copies and an effective config delivered to every org-bound
  extension call, and org admins can turn off single extension tools.
- 5ac4bba: Org admins upload plugins and share what their org owns (plugin scope phase 3, migration 0084).
  
  - An org admin uploads a plugin `.tgz` from the workspace 插件 page (`POST
    /api/v1/orgs/:orgId/catalog/uploads/file`, then review and confirm). A package without an
    extension installs at once, owned by the org; one with an extension waits until the super admin
    confirms that exact package in 待确认 (or rejects it), and so does every later version that carries
    an extension. Plugin and extension names stay deployment-global (`plugin.name_taken` names the
    owner); names of bootstrap and marketplace plugins are reserved for org uploads
    (`plugin.name_reserved`).
  - Catalog items and platform components have an owner (平台 or an org). The owner org marks its own
    plugins and skills 可共享; only shareable items can be shown to or associated with other orgs
    (`catalog.not_shareable`), and turning it off keeps the orgs that use it. Shared items follow the
    owner's versions, with inbox notices for the orgs using them.
  - An owner deleting an item other orgs use, or an org being deleted, transfers it to the platform
    with a notice in the platform inbox; org skills become platform rows when first shared, keeping
    their ids, so agents and logs are unchanged (agent templates are not shareable until org-created
    templates exist).
  - 新建技能: `POST /api/v1/orgs/:orgId/skills` also takes `{ name, description, body }`, and the
    workspace 技能 page creates a skill from text.
  - The admin console shows owners, the share gate, org uploads in 待确认 and the new inbox kinds.
- 2fb7d41: The SDK ships agent docs (`agent-docs/`: platform concepts, plugin format, skills, agent and
  connector templates, tool naming, writing an extension, one topic per extension point), served by
  the kernel's `AgentDocs`. `ExtensionPointInfo` gains `description`, and `package.json` is an
  exported subpath. `check:agent-docs` keeps the generated field tables in step with the schemas.
- 2321382: A platform inbox for the super admin: `GET /api/v1/admin/inbox` (with `total`, and `GET /api/v1/admin/inbox/count` for the sidebar) lists the orgs' requests to the platform (`access` / `import`), plugins whose extension permissions wait for a confirmation, open plugin scope sync failures, including dependencies a platform update added that could not be installed (recorded per item and org in the new table `plugin_scope_sync_failures`, migration 0083, until a later sync of the pair does not fail) and the latest platform components migration run when it failed plugins or is stuck. The admin console gets a 收件箱 page (`/admin/inbox`) and a sidebar item with its count; each item links to the page where it is acted on.
- 3c45446: Agents gain the `Platform` builtin tool, on for new agents: an agent browses, searches and describes
  the platform's operations, calls them as the person who started the run, and reads the agent docs.
  Operations cover skills, agents, agent templates, plugins, marketplaces, requests, connectors and
  extensions (`skills.*`, `agents.*`, `plugins.*`, ...); results never carry secrets, and a super admin
  sees other orgs as counts only. Reads run; writes ask the person to confirm, and org and platform
  writes are confirmed every time and never remembered (`approval.scope_not_allowed` for any other
  scope). Tool policies can be keyed per call (`Platform:<operation>`); an approval stores its
  kernel-rendered summary (zh and en) and runs only with the exact input it showed. Confirmations show
  the operation and the summary on the web and in IM cards, and offer only the scopes the approval
  allows. Orgs gain the `platformTool` setting (`on` / `read-only` / `off`, default on) on the
  organization settings page; writes are unavailable when no person is present. Audit events of writes
  made through the tool carry `{ via: "agent", conversationId, runId, operation }`. `describe` lists an
  operation's notable errors and paged lists take `params.cursor`. `check:platform-ops` fails a kernel
  HTTP route that has neither an operation nor a reasoned exclusion.
- a965a1a: Plugin scope: enterprise plugins have a scope (all, optional, named orgs), built-in and disabled states, and the org switch, requests (access, import, enable) and a scope sync worker replace the catalog policy, grants and the install-deployment step. Importing a plugin installs its extension; the admin plugin and extension pages and the workspace plugin and extension pages move accordingly.
- 7278dec: Plugin scope phase 2: a plugin's skills, agent templates and connector templates are platform
  components, stored once for the deployment (migration 0081: `platform_skills`,
  `platform_agent_templates`, `platform_connector_templates` and their versions, files under
  `deployment/platform/`) and resolved at read time in each org where they are on; an org install no
  longer copies skills or agent templates. A component follows its plugin's scope or has its own
  (`/api/v1/admin/components/*`, preview then confirm), org admins switch single components off or on
  (`PUT /api/v1/orgs/:orgId/components/:kind/:id/switch`), and a super admin uploads a new component
  version on its own. The worker job `platform-components-migrate` (migration 0082) links org copies
  made by earlier installs to their platform components under their own ids (agent definitions and
  conversation logs are not rewritten; a copy changed in the org is pinned to its version) and renames,
  in its first run only, an org's own skill whose name a platform skill on in the org has, with an inbox
  notice. The per-org plugin upgrade routes are removed: the super admin updates a platform plugin once
  (`POST /api/v1/admin/catalog/items/:id/update/preview`, `PUT …/update` with `diffHash`), which moves
  its extension, components and every org install; connectors follow their template through
  `platform_template_id`, and an org creates connectors for added templates with
  `POST /api/v1/orgs/:orgId/catalog/:itemId/connectors`. The admin console gets 技能, 连接器模板 and
  智能体模板 pages with scope dialogs and version history, and the plugin detail's platform update
  preview.
  An org install or switch takes no `version` any more (400): an org installs the platform version, and
  dependencies resolve to their platform version (refused when it does not satisfy the range). A
  version-pinned org copy follows its platform component's availability (disable, switch-off, scope
  removal, uninstall) and counts in the previews' affected agents. The marketplace import default and
  the market row's version use one order.
- 77de995: A sub-agent's approval, question or connect card, at any depth, is shown in the root conversation
  of its tree: `subagent_waiting` is appended to the root's log (no longer to the direct parent's)
  and gains `path`, the child conversation ids from the root's child down to the waiting agent. The
  approval still goes to the trigger account inherited down the chain. "Approve for this
  conversation" grants of sub-agents are stored on and read from the root conversation, so every
  agent of the tree uses them, and the inbox links a sub-agent's approval to
  `/chat/<root>?subagent=<id>`.
- 11f56fa: Sub-agent depth, tree budget and per-conversation concurrency (agent map spec §6). New config
  `subagents.maxDepth` (1–5, default 3, hot) with an org override `maxDepth` in
  `subagentLimitOverrides`; `subagents.maxConcurrentPerRun` is renamed
  `subagents.maxConcurrentPerConversation` (config, env var and override key) and counts the active
  children of the parent conversation across its runs. Set `CAPYBARA_SUBAGENTS__MAX_CONCURRENT_PER_CONVERSATION`
  in place of `CAPYBARA_SUBAGENTS__MAX_CONCURRENT_PER_RUN`: the old env var and file key are ignored
  (the default 4 applies). Stored org overrides are migrated to the new key. Dispatch and token caps count the whole tree on
  its budget run (`runs.budget_run_id`, null for a person-triggered run). Migration 0074 adds
  `conversations.subagent_depth`, `runs.budget_run_id`, `subagent_dispatches.budget_run_id` and
  `subagent_dispatches.for_skill`.
- 927fad3: Stopping a sub-agent (`POST …/conversations/:id/abort` on its conversation) stops it and every
  sub-agent below it; the root conversation's stop still stops only its own run. Deleting a root
  conversation stops its whole sub-agent tree, and the wait sweep stops what a crash left running in
  a deleted tree. A conversation's background task list and stop routes include the tasks of every
  sub-agent below it, grandchildren too.
- 7a1e1ae: A sub-agent's delivery wakes its idle parent under the background task rules (the 60 s window,
  the paused queue, the trigger account's access), and a sub-agent is woken by its own background
  tasks and by deliveries from its own sub-agents; for a sub-agent the queue and the access checks
  are read on the root conversation. A wake run runs as the trigger account of the child run that
  delivered (or the task's), records `run_started.trigger: "subagent"` for a delivery and counts
  against the tree's budget window. A finished background sub-agent no longer stops its running
  background tasks. `runtime.wakeOnBackgroundTask` covers both kinds of wake.
  Every run of a sub-agent that ends, a wake run included, delivers its finish to the parent; a
  stopped sub-agent's finish never wakes anyone, a stopped sub-agent's background tasks all stop
  (`stoppedBy: "subagent_end"`), and resuming a root's queue releases the wakes it held for its tree.
- 0e38b13: The deployment-level role "enterprise admin" is now "super admin" (breaking, no compatibility
  aliases). Migration `0080_rename_enterprise_admin.sql` renames `accounts.is_enterprise_admin` to
  `is_super_admin` and the stored deployment setting `orgCreation: "enterprise_admin"` to
  `"super_admin"`; historical audit rows are not rewritten. API: the account field
  `isEnterpriseAdmin` is `isSuperAdmin` (`GET /api/v1/me`, the admin account list and
  `PATCH /api/v1/admin/accounts/:id`), account creation takes `superAdmin`, `orgCreation` accepts
  `"anyone" | "super_admin"`, and the error code `account.last_enterprise_admin` is
  `account.last_super_admin`. Kernel exports: the `SuperAdmin` route decorator, `SuperAdminLock` /
  `SuperAdminLockModule`, `AccountsService.countSuperAdmins` / `createSuperAdmin` /
  `createSuperAdminIfNone` / `setSuperAdminByLogin`, `authorizeSuperAdmin`.
  
  Deploying: migration 0080 renames a column, so replace all replicas at once; a rolling upgrade
  across this version breaks the replicas still running the old code.
- 26e8757: Workspace platform components: the 技能 page lists the org's own skills and the platform skills offered to the org with their state and the org admin's switch (已启用 · 平台统一 for `all`), a new 智能体模板 page lists agent templates the same way, the plugin detail lists its components with per-component switches, and an installed plugin missing a connector offers 补充配置. The kernel adds `GET /orgs/:orgId/components`, serves a linked skill copy's detail as its platform skill, and names the missing connector templates in the org catalog detail. The agent editor treats linked copy ids as their platform skill or template; the inbox shows decided requests.

### Patch Changes

- f222ff8: Agent templates describe a whole agent: `selectedSkills`, `connectors` (a connector template of the
  plugin, or a described need), `subagents` (general, template types, inline types), `modelRef`,
  `quickActions` and `instructionFiles`, all optional with limits; existing files parse unchanged.
  A connector entry may carry `policies` (tool name to `ask` / `deny`); an inline sub-agent's
  `tools` is optional (absent = all of the agent's tools, `[]` = none).
  A sub-agent dispatch resolves a template's `selectedSkills` names without pinning them.
- 3a4b54b: The agent page's Tools section puts each tool's policy on its row (a new `ToolPolicyList`): the
  built-in tools stay in the card, and each extension or connector is one row with a summary that
  opens a Sheet with its tools, select-all and a filter. A connector can now be taken tool by tool.
  The connector detail's tools carry their display `title`.
- da49ebd: The catalog's pending check reads only the packages of the items it shows: a bootstrap confirm no
  longer reads every installed extension package before the object store is loaded and no longer
  logs a warning with a stack for each one it cannot read yet.
- 3c0ad62: A conversation's history loads from the end: the page paints the log's last page and reads earlier
  pages as the reader scrolls up, without moving what is on screen. `GET …/conversations/:id/events`
  takes `before=<seq>` or `before=end` for a turn-aligned page (it starts after a run's end) with
  `turnsBefore`, the runs started before it. Sub-agents, usage and background tasks are read from
  the server when the loaded part may hide them.
- abc772e: Switching on an extension whose org config has a required field that was never saved is refused
  with the plain 400 `extension.config_invalid` and its field issues before the plugin installs
  (no 502 `plugin.install_failed`); a `config` sent in the same PUT goes into the install. On the
  扩展 page the switch of such an extension waits for the config (先填写组织级配置再启用), the
  config form offers 保存并启用 (config and switch in one PUT), and a refused config marks the
  form's fields.
- 8ee4c6c: A streaming reply is a live draft kept in Redis (coalesced to 200 ms, 10 minute TTL) and sent on the conversation stream as `event: draft` after the catch-up, so another replica or a reload sees the current text. `GET /api/v1/orgs/:orgId/conversations/:id/runs/:runId/draft` returns the drafts of a run (`[]` on a Redis error). Drafts are never written to the event log and never replayed.
- 3adad42: `GET /api/v1/orgs/:orgId/extensions` gives every extension's `provides` (the extension point names
  only), also to members, whose projection still leaves out config, secrets, the config schema and
  the permission list: the 扩展 page sorts members' lists by capability too.
- 8fd18a1: An extension tool is unavailable in an org whose effective config of the extension is not valid
  (reason `Plugin <name> needs configuration in this organization`), so the model never gets it.
- 9e90494: Bootstrap plugin `openai-compatible` moves to 0.1.0-rc.2: the DeepSeek dialect sends
  mid-conversation system notices (sub-agent reports, background notices, tool-change reminders) as
  in-place `[system]` user turns, so DeepSeek no longer moves them ahead of the conversation.
- e40774d: Every org-bound extension call (web search / fetch, directory sync, extension tools, UI views and actions, file previews, hooks including `usage.report`) carries the extension's effective config for the org; an org whose effective config is not valid gets no call (excluded from point resolution and directory sync, tool not dispatched, UI 409 `extension.needs_config`, previewers left out, policy hooks deny and observe hooks are skipped). The CLI context now provides `CacheService`, which `capybara extensions` commands need.
- e0a0d60: Deployment config fields carry org levels (hidden, read-only, overridable). The platform may leave
  required overridable fields empty: the extension still loads, its admin config view lists them in
  `orgMustConfigure` and tags each field with `org`.
- ffc33a2: Orgs may keep their own copy of an extension's overridable deployment config
  (`/api/v1/orgs/:orgId/extensions/:extension/overrides`: view, save, take, reset); platform secrets
  never enter a copy. The org extension list reports `overrideState` and `needsConfig`, and the admin
  lists the org copies of an extension (`/api/v1/admin/extensions/:name/org-overrides`).
- 45d7275: Org admins turn off single extension tools (`GET` / `PUT /api/v1/orgs/:orgId/extensions/:extension/tools[/:tool]`):
  switching off is previewed with the org's agents that selected the tool and confirmed with its
  hash; a turned-off tool is unavailable to every agent of the org, refused if called, and marked
  `switchedOff` in the agent editor's tool list. Audit `extension.tool_switched`.
- cc21d5c: Plugin and component management acceptance fixes.
  
  - The org's offered components (`GET /api/v1/orgs/:orgId/components`) and a platform skill in the
    org's skill library and detail carry their `owner` (the platform, or the org that owns it). The
    workspace pages name the owner from it everywhere: 本组织 for the org's own upload, the owner
    org's name for another org's shared item, 平台 only for the platform's.
  - Row and page head actions show their pending state until the call settles; menus never draw an
    empty group or a stray separator.
  - Plugin notices (`upload_confirmed`, `upload_rejected`, `item_shared`,
    `shared_item_updated`) carry the plugin's `displayName`; the
    inboxes lead each row with the item's display name, keep its version whole beside it
    (`v0.1.0`) and give the list column more room.
  - Plugin and component details are one centred column (facts as a KeyValue, actions and 删除 in
    the head, the license folded at the end); review and detail sections have real headings.
  - The `/` skill menu on an agent with no invocable skills explains why and links editors to the
    agent's skills.
- bdf5eba: `POST /api/v1/orgs/:orgId/conversations/:id/queue` is deprecated and now behaves as `POST …/messages`: the message is logged at once (an interjection while a run is active, a new run otherwise) and the route answers `202 { event }` instead of `201 { item }`. Nothing new is queued; items already queued by an earlier version are still sent by the dispatcher after each run and can still be listed, edited, deleted, sent now or resumed. The queue routes and the `conversation_queue` table are removed in a later release.
- 703c779: Generated conversation titles are shorter: the title prompt asks for a short noun-phrase topic of
  what the user asked (not the reply), and a generated title is capped at 48 display width (CJK counts
  2), cut on a character boundary. Renames keep their 120-character limit.
- cfee6f0: The model is told when its tool set changes mid-conversation: a step whose resolved tools differ
  from the previous request's logs a `tools_changed` event (added and removed tool names) before its
  request, rendered as a system message ("Your tools changed. Now available: … No longer available:
  …"). Step replay rebuilds it from the log with zero drift; the web timeline ignores it.
- Updated dependencies [f222ff8]
- Updated dependencies [7c8d05e]
- Updated dependencies [2a12327]
- Updated dependencies [12fd552]
- Updated dependencies [fddab56]
- Updated dependencies [99a00cd]
- Updated dependencies [2fb7d41]
- Updated dependencies [6b4da7f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.3

## 0.1.0-rc.4

### Minor Changes

- 9d134ee: Agents have a profile (avatar, description, quick actions) stored outside the agent versions:
  `profile` on the agent view, `PATCH /api/v1/orgs/:orgId/agents/:agentId/profile` with
  `expectedUpdatedAt` (409 `agent.profile_conflict`), and a random preset avatar on create.
  Avatars are a preset or an uploaded png, jpg or webp (`POST …/agents/:agentId/avatar/uploads`, at
  most 2 MB), served by `GET …/agents/:agentId/avatar`.
- 0344386: Agent definitions take the system prompt as named `.md` files (`instructionFiles`, 1–20 unique
  names, at most 100 000 characters joined). The kernel joins them into `instructions`, which stays
  the model-visible field (400 `agent.instructions_mismatch` when both are given and differ); a
  definition without files reads as one `AGENTS.md`, and a new agent with no prompt gets a starter. `PATCH /agents/:id` with a definition but no `instructions` (and no
  `instructionFiles`) now keeps the current prompt instead of clearing it.
- 1e092a6: Background Bash. `Bash` takes `run_in_background`: the call reserves a task in the new
  `capybara.background_tasks` table (at most `sandbox.background.maxTasks` per sandbox), starts the
  command with `bash` in a session of its own in the sandbox (`setsid` plus its own
  `timeout -s KILL`, output in `/workspace/.capybara/tasks/<id>.out`) and returns at once. The
  builtins `TaskOutput` (a task's status and its new output, optionally waiting for it to end) and
  `TaskStop` (SIGTERM, then SIGKILL after 5 s) come with `Bash` and read or stop those tasks; the
  Claude Code tool map names them as themselves. The worker's `background-task-poll` finds finished
  and lost tasks (`sandbox.background.pollSeconds`), a daily prune drops finished rows, a sub-agent's
  tasks stop when it ends, and tasks marked lost while their process may live on are killed after the
  sandbox resumes.
  A finished task reaches the model: its `background_task_finished` event is absorbed like an
  interjection and rendered as a system message (one short line when a tool call already reported
  it), and it wakes an idle conversation: a run attributed to the task's trigger account, at most one
  wake per conversation every 60 s (`bg-wake` delayed job), never for a sub-agent's task, a person's
  stop, a paused queue, an account that can no longer send, or with `runtime.wakeOnBackgroundTask`
  (or the org setting `wakeOnBackgroundTask`) off. `run_started` records
  `trigger: "background_task"` and `triggerSeq` for such a run; full-run replays feed recorded
  finishes and seed a wake run from its finish. New routes list a conversation's tasks (with its
  sub-agents'), stop one (audited `background_task.stopped`) and read the end of its output; the SSE
  stream gains `changed: "background"`.
  
  The conversation page shows background Bash tasks: the properties panel's background section lists
  running tasks next to the sub-agents (a sub-agent's own tasks nested under it) with stop, a task
  opens its output in the right panel (`#bg-<taskId>`, read again every 2 s while it runs), a
  background `Bash` row reads "In background" and links its task, `TaskOutput` / `TaskStop` rows name
  the task, and a finished task is a one-line notice in the thread. Design: task rows in
  `BackgroundTasks`, `TaskOutputPanel`, the `notice` divider and the tool row's link slot.
- 3455513: Kernel: an org chooses the default provider of an `org-default` extension point (`web-search`,
  `web-fetch`): table `org_extension_point_defaults` (migration 0073), `ExtensionPointDefaults`
  (`resolve`, `list`, `setDefault`) and the routes `GET /api/v1/orgs/:orgId/extension-points`,
  `PUT …/extension-points/:point/default` and `GET …/extension-points/available`. Testing: the fake
  extensions `fake-web` and `fake-web-2` (scripted `web-search@1` / `web-fetch@1` providers).
  
  Kernel: the `web.*` config section (`web.search.maxResults`, `web.fetch.maxPageChars`,
  `web.fetch.maxAnswerTokens`, `web.fetch.cacheSeconds`, `web.fetch.timeoutMs`, all hot), `BuiltinTool.unavailable` may be
  async and receives `{ orgId }`, and builtin tools get `parentRunId` in their call context.
  
  Kernel: `WebSearch` and `WebFetch` are builtin tool names (`BUILTIN`, `WEB_TOOL_NAMES`) with the
  display kinds `search` / `read`; the Claude Code tool-name map lists both as same-name tools
  (new snapshots only) and Claude agent import maps `WebFetch` / `WebSearch` to them.
  
  Kernel: the builtin `WebSearch` tool (default `ask`, read-only, open-world): searches with the
  org's default `web-search@1` provider, filters the results again (absolute http(s) URLs, titled,
  unique, within `allowed_domains` / `blocked_domains` (IDN entries matched in punycode), at most
  `web.search.maxResults`) and heads
  every result with `Search date: YYYY-MM-DD (UTC).`; provider errors map to fixed texts. Calls to
  `web-search@1` and `web-fetch@1` providers are counted in flight and drained on disable / upgrade.
  
  Kernel: the builtin `WebFetch` tool (default `ask`, read-only, open-world): checks the URL
  (absolute https after upgrading `http`, no credentials, at most 2000 characters after
  normalization, a public host, also for the provider's final URL), fetches the page with the org's default `web-fetch@1`
  provider through a Redis page cache (`cache:web_page:<orgId>:<provider>:<sha256(url)>`, TTL
  `web.fetch.cacheSeconds`), returns the new URL for a redirect to another host (apex ↔ www is the
  same host), cuts pages to `web.fetch.maxPageChars` with a `[truncated]` marker, and runs under its
  own time limit `web.fetch.timeoutMs` (default 180 s) instead of `tools.timeoutMs`.
  
  Kernel: `WebFetch` answers the prompt from the page with one call on the new kernel model purpose
  `web_fetch` (label "Web page extraction"; unmapped, the calling conversation's model, a
  sub-agent's for a sub-agent's call): a fixed system prompt (`WEB_FETCH_SYSTEM_PROMPT`, plus the
  call's random page tag the page sits between, `webFetchSystemPrompt`), no tools, output capped at
  `web.fetch.maxAnswerTokens`; the page is cut with `[truncated]` to fit the target model's context
  window, read with the new `ModelPurposesService.chatLimits`. The result is the answer headed by the URL, never the
  page; a failure is a tool error and a `model.request` policy denial is the tool error "An org
  policy blocked reading this page; continue without it or ask the user." with its `hook.denied`
  audit row and `hook_denied` event. The call fires `model.request` / `model.response` with
  `purpose: "web_fetch"` and logs a `usage` event with `purpose: "web_fetch"` and the call's
  `callId` (reported through `usage.report`, counted on a sub-agent's parent run). `StepLog` has a
  module of its own (`StepLogModule`) and builtin tools get the run's hook scope in their call
  context.

### Patch Changes

- ce0e90c: Personal settings moved to `/account/*`: the OAuth default return path and the connect link in
  channel cards now point at `/account/connections`.
- 9e9ce5b: Config forms review fixes. Kernel: a config UI hint conversion that throws (a hand-made package)
  no longer fails the org extension list, the org config refusal or the channel connection schema:
  one never-throwing conversion serves the plain schema (hints stripped), else none, with one
  warning per schema. Plugin-tools: the packer refuses a packed `plugin.json` whose text is over
  `PLUGIN_MANIFEST_LIMITS.manifestChars`. Web: saving a replaced secret resets the deployment config
  form even when the view comes back unchanged; the install wizard and the upgrade dialog title the
  extension config card with its display name.
- 0ec51d1: Config UI hints: `ui(schema, hints)` attaches presentation hints (labels, help, widgets, options,
  sections, array items, presets, secrets drawn per item) to an extension config schema;
  `configJsonSchema` turns a config schema into the JSON Schema for forms (`x-ui`, `x-secret`,
  `x-hot`, titles from labels, no values under secrets) and `validateConfigUi` checks the hints.
  `secret()` now merges with existing meta. `plugin.json` accepts `extension.configSchemas`. The
  kernel's config JSON Schema now comes from the SDK (`hot` is emitted as `x-hot`).
  
  Compatibility (pre-1.0 ruling): a plugin packed by the new plugin-tools that declares config
  carries `extension.configSchemas`, which an older kernel's strict section parser refuses
  ("unrecognized key") rather than through the SDK range. Kernel and plugins move together before
  1.0, so upgrade the kernel before importing such plugins.
- 8e43ed7: A run waiting on its sub-agents reports `activity: "running"` (only a wait for a person is
  `waiting`, also for `state=waiting`), and a queued message sent to an archived conversation brings
  it back to the default lists, as a direct message does.
- 9b89920: A person can archive and delete their conversations. `PATCH …/conversations/:id` takes
  `{ title?, archived? }` (at least one), `DELETE …/conversations/:id` soft-deletes: it stops an
  active run, hides the conversation everywhere for its owner and drops its channel bindings, while
  the event log and trajectory stay. Archived conversations leave the default lists and a new message
  brings them back; views carry `archivedAt`.
- 258d286: Conversation lists and groups accept `q` (title search), `state` (running / waiting) and `archived=1`; rows carry `activity`, and groups report `archivedCount`.
- 69b3bbe: Create an organization from the web app. Skipping the organization in the setup wizard used to
  leave no way to create one in the UI.
  
  - `GET /api/v1/me` returns `canCreateOrg` (the deployment's `orgCreation` setting for this account).
  - With no organization and `canCreateOrg`, the status page offers "Create organization" (a name,
    then the new organization becomes the current one); the overview's header offers it too.
  - A page that needs an organization keeps its own title (e.g. Agents) instead of showing the status
    text as the title.
- 489d640: The current organization is remembered, and choosing or creating one covers the app until done.
  
  - **Remembered org:** choosing an org (`PUT /api/v1/me/current-org`) also stores it on the account
    (migration `0064_account_last_org`: `accounts.last_org_id`). A new web session (login, SSO, setup,
    an accepted invitation) starts in it while the account is still a member and the org is not
    deleted, else in the only org when there is exactly one. Setup with an organization name signs
    in with that org current. `GET /api/v1/me` reports no current org for an org the account left.
  - **Org chooser:** signed in without a current org, a full-page chooser (on the auth layout)
    replaces the shell: open one of your orgs or create one; the admin console stays reachable for
    enterprise admins. Creating another org later is at the end of the account menu's Organization
    submenu (it left the overview's header).
- 58d08b1: A deployment config secret whose only value is its schema default (for example openai-compatible's
  `apiKeys`, which defaults to `{}`) now reads as not set in the admin console instead of "set".
- 70688ca: Deployment config secret records drawn per item: for a secret record some `x-ui.secrets[].path`
  names, the admin config view adds `keys` (the record's keys that are set, never values), and
  `PUT /api/v1/admin/extensions/:name/config` accepts `secretEntries` (`{ path, key, value?,
  renameFrom? }`: set, remove or rename one key) applied under the config lock and validated with
  `values`. A path no hint names is 400 `validation_failed`, one in the startup config 409
  `extension.config_readonly`. The config view no longer fails when a schema's hint conversion
  throws (the hints are dropped with one warning), and a config-declared extension takes its display
  name only from a plugin.json of its own name.
- 49fa38b: A kernel whose stdout reader is gone no longer spins and ignores signals. When the reader of
  the console exits (the `tee` of `pnpm dev:kernel` stopped by Ctrl-C, a closed pipe), every log
  write failed with EPIPE as an uncaught exception, the process guard logged it (another write,
  another EPIPE), and the endless chain of errors held the CPU at 100% and starved the exit, the
  stop budget and a second signal. The logger now stops writing to a console stream after its first
  error, and the guard logs nothing more once it decided to exit. `pnpm dev:kernel`'s log file
  writer ignores Ctrl-C, so the shutdown's records reach `/tmp/capybara-dev-kernel.log` too.
- 0f1507e: Extension display names: an extension package stores its plugin.json `displayName`
  (`extension_packages.display_name`, migration 0066; packages stored before it have none until
  their next version), a config-declared extension reads it from its plugin directory's
  `.capybara-plugin/plugin.json`, and one resolver (`ExtensionDisplayNames`: the package, else the
  live catalog item of the same name, else null) adds `displayName` to the admin extension list and
  detail, the org extension list, both models lists (`providers[].displayName`) and the deployment
  config view. The config UI hint check can no longer throw out of an extension load, and stripping
  invalid hints leaves `default` / `const` / `enum` / `examples` values untouched.
- 80f4844: Extension config forms in the kernel: deployment, org and channel connection JSON Schemas carry the
  config UI hints (`x-ui`); invalid hints never fail a load, they are stripped from the schema with
  one warning per extension version and a note in the replica status. Config issues gain `segments`
  (the unjoined path) and `messageKey` (a custom issue naming a root `x-ui.messages` key). An
  unloaded install record's deployment config view returns the package's
  `extension.configSchemas.deployment` as `schema` (`validated: false`).
- 76da814: A background launch reservation is failed as `launch_abandoned` after twice the launch call's
  pipeline limit (the launch exec, the tool timeout, `sandbox.lockWaitSeconds` and the setup margin,
  at least 2 minutes) instead of a fixed 2 minutes, so a slow legitimate launch is never cut off.
- 8e928cb: Leaving an organization (`POST /orgs/:id/leave`) keeps the account's sessions and personal tokens;
  only that org's access ends. Removal by an admin and directory offboarding still revoke them.
- 81adaff: `GET /api/v1/orgs/:orgId/readiness` tells whether an organization can run: `modelProvider` is `ready` when a model-provider extension is loaded (from extension state, never a vendor call) and `agents` counts the agents the caller can see. The web app decides between the shell and the guided setup layout with it.
- 4ef89b8: Readable logs in the octok layout.
  
  - **Pretty console:** `[2026-10-30 12:00:00.000 +0800] INFO: [pid=…] - [traceId=…] [reqId=…]
    [queue=…] [jobId=…] [runId=…] [context=…] [plugin=…] msg`, each bracket only when present, with the
    other fields as indented `key: value` lines below instead of trailing JSON, and an error's stack
    below its message. The access line reads `GET /api/v1/me 401 2ms`. The process roles are no longer
    on every line (the start line names them; JSON records keep `role`).
  - **Context per class:** every kernel class's records carry `context` = its class name (JSON too).
    `KernelLogger` gains `child(fields)`.
  - **Nest's own lines** (`Mapped {/api/v1/…, GET} route` and module loading at startup) are logged at
    `info` with Nest's context, as octok does; they were at `debug`.
  - **Colors:** `FORCE_COLOR=1` forces colors in pretty output, `NO_COLOR=1` turns them off.
    `pnpm dev:kernel` forces them in the terminal and strips them from `/tmp/capybara-dev-kernel.log`.
- c01c117: The refresh cookie `cap_rt` is now set on `Path=/` instead of `/api/v1/auth`, so the web tier can
  renew a session while rendering pages on the server, and is `SameSite=Lax` instead of `Strict`, so
  a link opened from another site (an IM card, an email) still renews the session (the refresh
  endpoint stays POST-only behind the CSRF header). Every response that sets or clears session
  cookies also clears the legacy-path cookie, and `POST /api/v1/auth/refresh` accepts a `cookie`
  header carrying both values (it uses the first one that verifies). A browser that holds only the old
  cookie and an expired access token has to sign in once after upgrading.
- f28ed05: The PostgreSQL pool keeps idle connections for `db.idleTimeoutMs` (default 60 s, was pg's 10 s)
  with TCP keepalive, so requests after a pause no longer pay a new connection each against a distant
  database; long-lived Redis connections probe after 10 s idle and notice a dropped network early.
  Conversation titles ask the model for no thinking where it declares the `thinking` knob (a thinking
  model spent the 32-token budget on thinking and returned no title), and an empty title is logged.
- 2bd8351: Role pass: every page and action of the web app follows the viewer's org role.
  
  - A page the role may not open shows one designed "no access" state (what it is, the role it
    needs, who to ask) and loads nothing; the admin console uses the same state.
  - Navigation, ⌘K, the overview and agent actions only offer what the role may do; organization
    settings are open to members (read-only), never to guests.
  - New: leave an organization, delete an organization (owners, a danger zone with a typed
    confirmation), service tokens in organization settings (admins; the token is shown once), and
    changing an agent's owner (admins).
  - The kernel's readiness endpoint documents that `modelProvider` is deployment-wide and read per
    replica; role tests cover leaving, deleting an organization, service tokens and agent owners.
- c9c8625: A wait in a shared conversation names who has to act. `approval_requested` (and a sub-agent's
  `subagent_waiting` for an approval) records the approval's `requestedFor` and `approverRole`
  (display only, not model-visible; absent in older logs). The conversation page words a waiting
  call by it: "等待你批准" for the viewer, "等待 张三 批准" / "Waiting for 张三 to approve" for a
  member, the role for an approval escalated by role, and the run's starter for a question or a
  connection. The approval card tells a viewer who cannot decide whom it waits for, and a decision
  by someone else shows their name instead of their account id. The member list is read only when
  the log names someone other than the viewer.
- 8f7ba64: Sending in a conversation is instant: the composer clears on ↵ and the message shows at once as
  a pending bubble, replaced by the logged message without showing twice; a failed send puts the
  text and files back. A new conversation switches to the conversation layout at once and its page
  paints from what the create answered. From the send until the first output a walking capybara
  with a rotating caption ("规划中…" / "Planning…") shows where the answer will appear. While a run
  is going ↵ now queues the message for after the turn and ⌘↵ / Ctrl+↵ sends it now; a queued
  message shows in the queue at once.
  
  `POST /conversations` with a first message now also answers `events`: every event the create
  wrote, in seq order (a `model_switched` before the message when the send switched model or
  effort), so the new conversation paints without reading its log again.
- Updated dependencies [0ec51d1]
- Updated dependencies [8892d50]
  - @capybara-hq/plugin-sdk@0.1.0-rc.2

## 0.1.0-rc.3

### Minor Changes

- a1bfe76: `Write` on an existing file and `Edit` now fail unless the conversation has read the file (or wrote it itself) and it has not changed since. The decision comes from the file state each `Read`, `Write` and `Edit` result records in its display-only `view.file`, so every replica decides the same.
- 0f4b28a: The `Skill` tool takes an optional `args` string and renders the skill with it, as a person's `/name args` does.
- 8881b9a: Tool rows follow the Claude Code display: a builtin by its name (`Bash`, `Read`), a connector or
  extension tool as `<display name> [<tool>]` with the declared title as the tooltip, the key
  argument cut with `…`, and the expanded detail in `IN` / `OUT` blocks. `GET …/conversations/:id/tools`
  returns the parsed local tool name (`tool`) and an extension's plugin display name
  (`source.displayName`); approval views carry the extension and its display name; IM approval cards
  name the tool `<display name> [<tool>]` (no separate `appName`). Approval, inbox, grants, trajectory,
  agent policy and right-panel labels use the same rule; a `Write` that could not be diffed no longer
  shows `+0 −0`.

### Patch Changes

- 8bf0b04: The builtin tools take Claude Code's names: `Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`,
  `Deliver`, `Skill`, `SkillWrite`, `AskUserQuestion`, `ReadToolOutput`, `ToolSearch` and `Agent`
  (formerly `sandbox_bash` … `sandbox_deliver`, `skill_load`, `skill_write`, `ask_user`,
  `read_tool_output`, `tool_search` and `agent`). Every description, error and system text that names
  a builtin uses the new names; a request recorded before the rename is rebuilt with the old texts,
  so it replays with no drift. Several parameters are renamed as well (see the builtin tool
  parameters changeset).
- e1127f5: The builtin tools take Claude Code's parameters: `file_path` (`Read`, `Write`, `Edit`, `Deliver`),
  `old_string` / `new_string` / `replace_all` (`Edit`), `timeout` in milliseconds (`Bash`, a value
  above the deployment maximum is lowered to it), `skill` (`Skill`), `max_results` (`ToolSearch`)
  and, for `Grep`, `-i`, `output_mode` (`files_with_matches` by default, `content`, `count`), `-n`,
  `-A` / `-B` / `-C`, `head_limit` and `offset`. Calls recorded under the old names still replay.
- 307c611: The Claude Code tool-name map written into new skills snapshots is shorter: the tools that share a
  name with Claude Code are listed as unchanged. Importing a Claude Code agent maps `tools:` entries to
  the new builtin names (`Task` to `Agent`, `MultiEdit` to `Edit`, `TodoWrite` to
  `plugin__todo__write`); `mcp__*` entries are still dropped and reported in the translation report.
- 1beea7e: Full-run replay of recordings made under the release-candidate tool names: the recorded side is
  read in the current names (builtin keys and parameters, `<x>__<tool>` keys of connectors and
  extensions) before matching, so an old run replays with its recorded results and no tool-call
  difference; the result carries `legacyKeyMatch: true`.
- 56e83dd: A tool call logged under a release-candidate builtin key (`sandbox_bash`, `skill_load`, ...) that was
  still open when the tool names changed runs as the renamed tool with its parameters translated, and
  its result keeps the logged key. An approval of such a call given after the upgrade lets it run
  without asking again, and an `agent` call whose sub-agent was dispatched before the upgrade gets its
  result when the sub-agent finishes. A call to an old key that the request never offered gets the
  unknown-tool error plus a hint naming the new tool and its parameters.
  `GET …/conversations/:id/tools` answers an old builtin key as its current tool with `aliasOf`, so
  the conversation page shows old `agent` calls as sub-agent rows and old builtin calls with their
  current label.
- 48d3983: Stored release-candidate tool keys keep working. Migration 0063 rewrites the keys of tool grants,
  conversation grants, pending approvals and pending questions (`sandbox_bash` -> `Bash`,
  `<slug>__<tool>` -> `mcp__<slug>__<tool>`, `<extension>__<tool>` -> `plugin__<extension>__<tool>`);
  a key it cannot map (both a connector slug and an extension name, or neither) stays, and the
  kernel logs one `tools.legacy_key_unmapped` WARN with their count at start. Agent versions, agent
  templates and eval snapshots are read with the new keys. Saving a definition with an old key is
  refused with a message naming the new key. Remembered grants of builtin tools are asked again
  once (their tool definitions changed); connector and extension grants carry over. The migration
  also adds an index for the read-before-write lookup of `Write` / `Edit`.
- 32580d3: Model-visible tool keys of connectors are `mcp__<slug>__<tool>` and those of extensions
  `plugin__<plugin>__<tool>` (aligned with Claude Code). The SDK exports `parseToolKey`,
  `connectorToolKey`, `extensionToolKey`, `ParsedToolKey` and `BUILTIN_TOOL_NAME_RE`; hook payloads'
  `toolKey` carry the new keys, so an extension that matches keys should use `parseToolKey`.
- 75b1aaf: `Write` over an existing file now reads up to 10 MB of the old content to record its digest in
  `view.file`, and fails (instead of writing) when the old content cannot be read for a reason other
  than the file being gone.
- Updated dependencies [8bf0b04]
- Updated dependencies [32580d3]
  - @capybara-hq/plugin-sdk@0.1.0-rc.1

## 0.1.0-rc.2

### Patch Changes

- e23c2b6: `extensionHost.dir` defaults to `.capybara/plugins` under the working directory instead of
  `/var/lib/capybara/plugins`, so a kernel run from a source checkout can unpack its extensions
  without root; the image keeps `/var/lib/capybara/plugins` (set by `CAPYBARA_EXTENSION_HOST__DIR`).
- a0bc577: The Nacos config source also sends `tenant` with its config and listener requests, so a Nacos
  2.3 user granted only the configured namespace can read it (Nacos authorizes by `tenant` and
  answered 403 before).
- de0d460: The kernel is now one standard NestJS application (`createKernelApp` / `startKernelApp`): global
  infra modules (config, logging, the database with transactions, Redis, locks, cache, queues,
  schedules, throttling, health, validation), one module per domain whose services are injectable
  providers with one instance each, and the role modules `roles` selects (api, worker, gateway).
  One lifecycle provider owns the start order and the stop phases. Every concern is done one way,
  enforced by the new check `check:kernel-conventions`. Extensions are unchanged: they see only the
  SDK `ctx`, which the extension host builds from the injected services. HTTP routes, status codes,
  error codes and bodies, queue names, job ids, the event log, config keys and the SDK are unchanged
  except where noted below. The decisions made during the work are recorded in the appendix of the
  design spec (`docs/superpowers/specs/2026-10-28-nest-kernel-design.md`).
  
  **Operations**
  
  - **`capybara bootstrap` needs Redis.** The bootstrap step runs under the Redis lock
    `lock:bootstrap` (120 s TTL, renewed while it runs), in a starting kernel and in
    `capybara bootstrap` alike, instead of a PostgreSQL advisory lock, so compose `init` and a
    Kubernetes init Job need `CAPYBARA_REDIS__URL` as well as the database; the compose `init` service
    waits for valkey. During the rolling deploy that brings this change an old and a new process do
    not exclude each other; the step is recorded once per manifest and its writes are idempotent. The
    CLI's Redis connection keeps reconnecting, so a `capybara bootstrap` holding the lock survives a
    Redis blip.
  - **Periodic jobs** were BullMQ repeatable schedulers on the maintenance queue; they are now
    schedules inside the worker processes, each run once per period across all worker replicas
    (another replica's attempt logs at info). Names and periods are unchanged: `wait-sweep`,
    `usage-report-sweep`, `attachment-cleanup`, `storage-org-purge`, `sandbox-suspend-idle`,
    `sandbox-destroy-inactive`, `drift-scan`, `catalogs-refresh`, `output-cleanup`,
    `app-staging-cleanup`, `directory-scan`, `offboard-sweep`, `plugins-reconcile`,
    `channel-gateway-check`. A starting worker removes the old schedulers from Redis. They still run
    only on processes with the `worker` role, as do all queue consumers; an `api`- or `gateway`-only
    process builds no BullMQ worker and no scheduler.
    - A worker runs no periodic job before its start sequence (migrations, the bootstrap step, the
      extension load) has started its queue consumers; a tick that fires earlier is skipped with the
      info line `cron skipped: the scheduler is not started`. `catalogs-refresh` and `drift-scan` run
      once at that point, as their schedulers' first run did. At shutdown the schedules stop first and
      runs in progress are awaited within the stop budget, so a stop leaves no run lock behind.
    - Every hourly job now fires at the top of the hour (`attachment-cleanup`, `output-cleanup`,
      `app-staging-cleanup`, `directory-scan`, `storage-org-purge`, `sandbox-destroy-inactive`): the
      first run after an upgrade is at the next full hour. The 10-minute and 1-minute jobs fire on
      clock boundaries; their periods are unchanged.
    - A job whose run lock is lost (Redis outage, another holder) has its abort signal fired and a
      failure after the loss is logged at warn; only a job that reads the signal stops early (today
      `catalogs-refresh`). The others are idempotent sweeps and finish their pass.
    - A periodic job's name enqueued on `cap-kernel-maintenance` (by an operator or a test) runs that
      job once, as before; it is not a second schedule.
    - `sandbox-destroy-for`, `wait-timeout`, `drift-connector` and `directory-sync` stay one-off jobs
      on the maintenance queue (names, data, ids and retries unchanged: `drift-connector` still runs
      once), consumed by one maintenance processor on the worker role.
  - **Shutdown.** `capybara start` handles SIGTERM / SIGINT from before the start: a signal turns
    `/readyz` to 503 at once and aborts a start in progress at its next step; the stop phases, the
    queue and worker closes, and finally Redis, the bus and the pool (closed together) share the 30 s
    stop budget; a second signal exits 1 at once. Event streams close when the shutdown begins and
    later ones end at once. In-process events raised while the stop drains runs (a run finishing,
    an approval decided) are still handled, so IM final deliveries and resumes are not lost during a
    rolling deploy. With Redis unreachable the stop now uses the whole budget: queues and workers
    that cannot close are abandoned instead of holding the exit, and the pool still gets its share.
    The main Redis connection closes with QUIT.
  - **Unhandled errors.** `capybara start` logs an unhandled rejection or uncaught exception and exits
    1 only after more than 5 within 60 s (it exited on the first); other commands still exit on the
    first. A PostgreSQL restart while a pooled client is checked out is logged (`pg client error`,
    warn) instead of crashing the process.
  - **Leases give up on a deadline.** Every Redis lock and lease (the conversation run lease
    `capk:conv-run:<id>`, channel long-connection leases, sandbox and path leases, org run and eval
    quota slots) is renewed every third of its TTL and is lost at the send time of its last successful
    renewal + TTL − TTL/3, even with a renewal in flight, so a holder lets go one renewal period
    before the key can be taken elsewhere. Before, a conversation lease whose renewals failed until
    expiry kept running, so a second replica could start a second run on the conversation. After a
    Redis outage longer than about two thirds of a TTL a run is now re-queued (and resumes), a long
    connection reconnects, and a sandbox path lease is lost too; a lapsed quota slot lets the run or
    eval go on, so an org may briefly run more than its concurrency (for evals after an outage of
    about 40–60 s). A lost lease logs one `lock lost: <key>` warning (it replaces `channel lease lost;
    disconnecting`, `sandbox lease lost`, `sandbox path lease lost`, `org quota lease lost` and `eval
    quota renew failed`); a failed release logs `lock release failed` at warn (the key expires within
    its TTL). Keys and values are unchanged. A channel lease lost while its connection's config is
    read is no longer connected on. A shared sandbox lease renewed while it is being downgraded is
    no longer lost.
  - **Rate limits.** The credential limits (login, change password, setup token, invitation accept)
    keep their limits, codes, bodies and `retry-after`, and still fail closed when Redis is down;
    their counters move to `throttler:{cred:<group>}:…` (from `capk:login-fail:*` / `capk:rl:*`),
    so the counts reset once at deploy.
  - **Directory sync** takes its per-(org, extension) lock as `lock:directory-sync:<org>:<plugin>`
    (was `capk:directory-sync:<org>:<plugin>`): during a rolling deploy an old and a new replica may
    each run one sync of the same pair (harmless: the dirty flag and idempotent writes cover it).
  - **Model list cache** keys are `cache:capk:models:…` (old keys expire by TTL), and the cache fails
    open: a Redis error lists the provider's models again instead of failing the request.
  - **After-commit work.** Notifications after an org extension config write, an extension install,
    state change or uninstall, and an org plugin uninstall run after the commit; a failing one is
    logged and no longer turns the committed request into a 500. After-commit work always runs
    outside any transaction, and kernel bus handlers run outside any transaction and without the
    log context of the code that subscribed.
  - **New error code** `lock.acquire_failed` (409, with the lock key in `details[0].lockKey`; en and
    zh copy in the web app): raised when a kernel lock cannot be taken in time. No route raises it
    today.
  - **Validation.** The UI `:plugin/:id` and file preview `:plugin/:previewerId` routes validate their
    parameters with DTOs: `validation_failed` names the parameter in `details[].path` (was `""`);
    code and status are unchanged.
  - **Swagger.** New config `http.swagger` (default `false`, `CAPYBARA_HTTP__SWAGGER`) serves the
    OpenAPI document and UI at `/docs` (unauthenticated: development and trials only).
  - **CLI.** A kernel that cannot even be built now logs `kernel start failed` (was `cannot load
    configuration`); the exit code is still 1. `capybara admin create` / `admin grant` still need
    only PostgreSQL.
  
  **`@capybara-hq/kernel` API (breaking)**
  
  - Removed: `createKernel`, the `Kernel` facade type, `KernelOptions` and `KernelRuns`. Build the
    kernel with `createKernelApp(config, options)` (started, not listening, no signal handlers) or
    `startKernelApp(config, options)` (started, listening, SIGTERM / SIGINT handled), stop it with
    `closeKernelApp(app)`, reach its HTTP side with `kernelAppHttp(app)` / `kernelAppPort(app)` and a
    service with `app.get(Class)`. The options are `KernelAppOptions` (the old `KernelOptions` fields
    `loop`, `runHooks` and `evalHooks` are gone).
  - Removed: `createHttpApp`, `CreateHttpAppOptions` and `HealthOptions`; there is no standalone HTTP
    app any more, only the kernel application's (`KernelHttp` and `KernelHttpApp` stay).
  - `KernelAppOptions.overrides` is for the kernel's own tests only: it takes values for the named
    seam tokens of `KernelOverride` and refuses any other token when the application is built, so no
    kernel service can be replaced. The seam tokens are not exported.
  - The type `KernelDb` (the `capybara` schema view, a `Kysely<KernelDatabase>`) is renamed
    `KernelSchemaDb`; `KernelDb` is no longer exported.
  - Every exported service class (`ExtensionHost`, `ExtensionInstalls`, `ExtensionLifecycle`,
    `ExtensionAdminOps`, `BootstrapService`, `SandboxService`, `StorageService`, `AccountsService`,
    `SetupService`, `SessionService`, `SettingsService`, `OrgsService`, …) is a Nest provider whose
    constructor takes the kernel's providers: take instances with `app.get(Class)` from an
    application or a CLI context instead of constructing them. Removed with that:
    `BootstrapServiceDeps`, `ExtensionAdminOpsDeps`, `ExtensionLifecycleDeps`, `LifecycleHost`,
    `SandboxServiceDeps` and `StorageServiceDeps`. The prefixing storage is the plain class
    `PrefixedStorage` over a `StorageSource` (an extension's `ctx.storage` and the CLI use it), which
    `StorageService` extends.
  - Moved or changed: `SetupService.createEnterpriseAdmin` / `createEnterpriseAdminIfNone` are on
    `AccountsService`; `BootstrapService.run` takes the plugin import it uses (`imports`);
    `rewrapDataKeys(handles, keyring)` takes the database handles of an application context
    (`{ db, txHost }`) instead of a Kysely and opens its own transaction; `ExtensionCli` exposes the
    command's application context (`app`) and `bootstrap` instead of `db`; `ExtensionLifecycle` no
    longer publishes the periodic reconcile itself (the worker's `plugins-reconcile` job does).
  - New: the type `KernelOverride`; `openKernelCli(config, opts)` (a CLI command's application
    context; `redis: false` leaves Redis and the lock service out), `openKernelCliOverPool(pool,
    opts)` (a context over a pool the caller owns and keeps open), `KernelCliOptions` and
    `AccountsModule`; `handleShutdownSignals` with `ShutdownSignalOptions` / `ShutdownSignalHandle`,
    and `installProcessGuards` with `ProcessGuardDeps`, `GUARD_CIRCUIT_LIMIT` and
    `GUARD_CIRCUIT_WINDOW_MS`.
  
  **`@capybara-hq/testing` API (breaking)**
  
  - `startTestKernel(config, opts)` (options unchanged, no `overrides`) starts the kernel with
    `startKernelApp` on a signal source of its own (no process-wide handlers) and returns a
    `TestKernel` `{ app, http, port, close() }` instead of the `Kernel` facade; `port` is
    `number | undefined` (undefined after `close()`). `app` is the kernel's Nest application, for
    tests that can import kernel classes; a plugin test drives the kernel through `http` and the
    helpers of this package.
  - The `Kernel` and `KernelDb` re-exports are removed; `TestKernel`, `KernelApp` (the Nest
    application type) and `KernelSchemaDb` are exported. `login(k, …)` / `joinOrg(k, …)` take any
    `{ http }`.
  - `createDualReplicaHarness` keeps its API; each replica starts with `startKernelApp`, and the
    harness's stop sends SIGTERM to the replica's own signal source, so a replica stops through the
    same shutdown path as `capybara start`. `createLocalAccount` keeps its signature.
  - Migration for extension tests: type the kernel as `TestKernel` instead of `Kernel`, call
    `k.close()` instead of `k.stop()`, treat `k.port` as `number | undefined`, and import the type
    `KernelSchemaDb` instead of `KernelDb`; `k.http` is unchanged. The official plugins'
    (capybara-hq/plugins) tests need the same migration.

## 0.1.0-rc.1

### Patch Changes

- 75d7a0c: The kernel logs through pino: records are `{ level, time, role, msg, ...fields }` (`time` replaces
  `ts`), redacted as before. New config `log.format` (`auto` | `pretty` | `json`) and optional Loki
  push (`log.loki.url` / `username` / `password` / `labels`). HTTP requests get a request id
  (`x-request-id`) and an access line; records carry `reqId`, or `queue` / `jobId` / `runId` in jobs.
- e69c9d6: The bootstrap step obtains its packages itself: once it is not done for the manifest, under the
  advisory lock and before writing anything, each pinned plugin comes from a `*.tgz` of the offline
  directory whose sha512 matches (any file name), else from `packages.npmRegistry`, verified against
  the pin (new error `bootstrap.download_failed`, 502). A done run reads no directory and no network.
  New config key `bootstrap.dir` (`CAPYBARA_BOOTSTRAP__DIR`, default `bootstrap`). `createKernel`
  takes `bootstrap: { dir? }` instead of `bootstrapDir`, and the dual-replica harness's
  `bootstrap.dir` is optional.
