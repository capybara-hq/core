# @capybara-hq/testing

## 0.1.0-rc.155

### Patch Changes

- Updated dependencies [9246855]
- Updated dependencies [c058f91]
- Updated dependencies [34f815f]
- Updated dependencies [54ef9b8]
- Updated dependencies [43a0e40]
- Updated dependencies [15dc6c2]
- Updated dependencies [b0add29]
- Updated dependencies [d19ea62]
- Updated dependencies [7706ae2]
  - @capybara-hq/kernel@0.1.0-rc.248
  - @capybara-hq/plugin-sdk@0.1.0-rc.167
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.154

### Patch Changes

- fecc4fe: Mount the dedicated isolation Engine's socket subdirectory read-only (`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`) and preserve it across systemd restarts (`RuntimeDirectoryPreserve=yes`) so `extension-engine-guard` recovers automatically without restarting after a dedicated Engine restart (#2410). Verify the Engine socket directory ownership/permissions at guard startup, re-verify socket type, root UID, GID and permissions before every Engine connection, log single-transition disconnect/reconnect events on explicit connection failures, and extend `@capybara-hq/testing` production-engine path guards to `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`.
- Updated dependencies [1632fad]
- Updated dependencies [fecc4fe]
- Updated dependencies [19bb7e9]
- Updated dependencies [a150c7a]
- Updated dependencies [7982ac3]
  - @capybara-hq/kernel@0.1.0-rc.247
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.153

### Patch Changes

- Updated dependencies [245ff1a]
- Updated dependencies [41f5075]
- Updated dependencies [307502d]
- Updated dependencies [2a26e56]
  - @capybara-hq/kernel@0.1.0-rc.246
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.152

### Patch Changes

- Updated dependencies [0bb2a51]
- Updated dependencies [4e2052f]
- Updated dependencies [9eccc0f]
- Updated dependencies [44b49f7]
  - @capybara-hq/kernel@0.1.0-rc.245
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.151

### Patch Changes

- Updated dependencies [1ba4053]
- Updated dependencies [8ce155f]
- Updated dependencies [312bdec]
- Updated dependencies [dd890d6]
- Updated dependencies [9184f28]
- Updated dependencies [62f0e55]
  - @capybara-hq/kernel@0.1.0-rc.244
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.150

### Patch Changes

- Updated dependencies [0a7e12f]
- Updated dependencies [f947cca]
- Updated dependencies [1d7e1ed]
- Updated dependencies [3941baf]
- Updated dependencies [2f0824f]
- Updated dependencies [8fbd3a0]
- Updated dependencies [6233766]
  - @capybara-hq/kernel@0.1.0-rc.243
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.149

### Patch Changes

- Updated dependencies [befdae3]
- Updated dependencies [13b4231]
- Updated dependencies [438d3df]
- Updated dependencies [36a1a5f]
- Updated dependencies [16066be]
- Updated dependencies [9b8196d]
- Updated dependencies [17e9652]
- Updated dependencies [dfa21ed]
- Updated dependencies [9f33e2d]
- Updated dependencies [e13e3d8]
- Updated dependencies [9af8f88]
- Updated dependencies [7f12079]
- Updated dependencies [972d2f7]
- Updated dependencies [7daceaa]
- Updated dependencies [d04a03d]
- Updated dependencies [e9e9d3a]
- Updated dependencies [0bd09f1]
- Updated dependencies [71cd9d4]
  - @capybara-hq/kernel@0.1.0-rc.242
  - @capybara-hq/plugin-sdk@0.1.0-rc.166
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.148

### Patch Changes

- Updated dependencies [bbd0cbc]
- Updated dependencies [4f8a523]
- Updated dependencies [cfbfe80]
- Updated dependencies [9c03cc8]
- Updated dependencies [320863f]
- Updated dependencies [e4dbc07]
- Updated dependencies [03e38d0]
- Updated dependencies [3a8ef45]
- Updated dependencies [8406010]
- Updated dependencies [b68ebec]
- Updated dependencies [aff96ac]
- Updated dependencies [b657fd1]
- Updated dependencies [872b1b4]
- Updated dependencies [167464d]
- Updated dependencies [9413e24]
  - @capybara-hq/plugin-sdk@0.1.0-rc.164
  - @capybara-hq/kernel@0.1.0-rc.241
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.147

### Patch Changes

- Updated dependencies [1d35808]
  - @capybara-hq/kernel@0.1.0-rc.240
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.146

### Patch Changes

- Updated dependencies [7f7736d]
  - @capybara-hq/kernel@0.1.0-rc.239
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.145

### Patch Changes

- Updated dependencies [44e7f7b]
- Updated dependencies [2550624]
- Updated dependencies [5b6be44]
  - @capybara-hq/kernel@0.1.0-rc.238
  - @capybara-hq/plugin-sdk@0.1.0-rc.163
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.144

### Patch Changes

- Updated dependencies [08f9067]
- Updated dependencies [6551543]
- Updated dependencies [4b951c8]
- Updated dependencies [d232373]
- Updated dependencies [ca65184]
- Updated dependencies [274fb04]
- Updated dependencies [a657fd9]
- Updated dependencies [82b724d]
- Updated dependencies [c9bd1f6]
- Updated dependencies [66c0a7b]
- Updated dependencies [e5a888d]
- Updated dependencies [4409e4a]
  - @capybara-hq/kernel@0.1.0-rc.237
  - @capybara-hq/plugin-sdk@0.1.0-rc.161
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.143

### Patch Changes

- Updated dependencies [6204019]
- Updated dependencies [0ee0e1c]
  - @capybara-hq/kernel@0.1.0-rc.236
  - @capybara-hq/plugin-sdk@0.1.0-rc.160
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.142

### Patch Changes

- Updated dependencies [a675907]
- Updated dependencies [c8d5893]
- Updated dependencies [15c84a5]
- Updated dependencies [13d7092]
  - @capybara-hq/kernel@0.1.0-rc.235
  - @capybara-hq/plugin-sdk@0.1.0-rc.159
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.141

### Patch Changes

- Updated dependencies [5dc239c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.158
  - @capybara-hq/kernel@0.1.0-rc.234
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.140

### Patch Changes

- Updated dependencies [1a3feb2]
  - @capybara-hq/kernel@0.1.0-rc.233
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.139

### Patch Changes

- Updated dependencies [e28899f]
- Updated dependencies [a0ff267]
  - @capybara-hq/plugin-sdk@0.1.0-rc.156
  - @capybara-hq/kernel@0.1.0-rc.232
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.138

### Patch Changes

- Updated dependencies [7a02a7b]
- Updated dependencies [c6997a8]
  - @capybara-hq/plugin-sdk@0.1.0-rc.155
  - @capybara-hq/kernel@0.1.0-rc.231
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.137

### Patch Changes

- Updated dependencies [1bcd47d]
- Updated dependencies [7c831ce]
  - @capybara-hq/plugin-sdk@0.1.0-rc.154
  - @capybara-hq/kernel@0.1.0-rc.230
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.136

### Patch Changes

- Updated dependencies [fef0c77]
  - @capybara-hq/kernel@0.1.0-rc.229
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.135

### Patch Changes

- Updated dependencies [00b42f9]
  - @capybara-hq/kernel@0.1.0-rc.228
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.134

### Patch Changes

- Updated dependencies [bfe5393]
- Updated dependencies [29e88d3]
  - @capybara-hq/kernel@0.1.0-rc.227
  - @capybara-hq/plugin-sdk@0.1.0-rc.153
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.133

### Patch Changes

- Updated dependencies [5dbd58e]
  - @capybara-hq/kernel@0.1.0-rc.226
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.132

### Patch Changes

- Updated dependencies [82d13b4]
- Updated dependencies [a016490]
- Updated dependencies [c89a2bb]
  - @capybara-hq/kernel@0.1.0-rc.225
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.131

### Patch Changes

- Updated dependencies [33d97b5]
- Updated dependencies [cc0284c]
- Updated dependencies [18dd934]
  - @capybara-hq/plugin-sdk@0.1.0-rc.152
  - @capybara-hq/kernel@0.1.0-rc.224
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.130

### Patch Changes

- Updated dependencies [07339a5]
- Updated dependencies [8795512]
- Updated dependencies [e6f6f03]
  - @capybara-hq/kernel@0.1.0-rc.223
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.129

### Patch Changes

- Updated dependencies [a380466]
- Updated dependencies [8249ada]
- Updated dependencies [df77674]
  - @capybara-hq/kernel@0.1.0-rc.222
  - @capybara-hq/plugin-sdk@0.1.0-rc.151
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.128

### Patch Changes

- 0b9f5b6: Distinguish full preflight wait queues from timeouts in isolation metrics and report the last blocking limit per replica.
- 6ef76f8: The isolation stream comparison in the testing package imports the kernel and the SDK by package name
  instead of by source paths that do not exist in an installed package. The kernel exports the isolated
  stream helpers it needs.
- Updated dependencies [ac3bba0]
- Updated dependencies [b30cba7]
- Updated dependencies [fb57151]
- Updated dependencies [0b9f5b6]
- Updated dependencies [6ef76f8]
  - @capybara-hq/kernel@0.1.0-rc.221
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.127

### Patch Changes

- Updated dependencies [252a985]
- Updated dependencies [9bfeae9]
- Updated dependencies [fa94a4b]
- Updated dependencies [bbda508]
- Updated dependencies [8a26590]
  - @capybara-hq/plugin-sdk@0.1.0-rc.150
  - @capybara-hq/kernel@0.1.0-rc.220
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.126

### Patch Changes

- 9b5c91b: Allow isolated kernel tests to acknowledge the exact host services of each plugin with `deviceHostServices`. The server stays isolated and device full access remains opt-in.
- Updated dependencies [36a24b6]
- Updated dependencies [7781102]
- Updated dependencies [36a24b6]
- Updated dependencies [36a24b6]
- Updated dependencies [6a73df1]
- Updated dependencies [fd4c4d7]
  - @capybara-hq/kernel@0.1.0-rc.219
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.125

### Patch Changes

- Updated dependencies [b0ed403]
- Updated dependencies [b0ed403]
  - @capybara-hq/kernel@0.1.0-rc.218
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.124

### Patch Changes

- Updated dependencies [10854d3]
- Updated dependencies [66eab4e]
  - @capybara-hq/kernel@0.1.0-rc.217
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.123

### Patch Changes

- Updated dependencies [f7f9632]
  - @capybara-hq/kernel@0.1.0-rc.216
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.122

### Patch Changes

- Updated dependencies [17423fa]
  - @capybara-hq/plugin-sdk@0.1.0-rc.149
  - @capybara-hq/kernel@0.1.0-rc.215
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.121

### Minor Changes

- 90c1056: Add an in-house in-cluster Kubernetes API client to the kernel (pods, leases, PVCs, NetworkPolicies, resource quotas, TokenReview, SelfSubjectAccessReview, watch and `v5.channel.k8s.io` exec) with a pinned cluster CA, token rotation, strict parsing and bounded responses, and `startFakeKubernetes` in `@capybara-hq/testing`.

### Patch Changes

- Updated dependencies [90c1056]
- Updated dependencies [8df02e2]
  - @capybara-hq/kernel@0.1.0-rc.214
  - @capybara-hq/plugin-sdk@0.1.0-rc.148
  - @capybara-hq/plugin-tools@0.1.0-rc.50

## 0.1.0-rc.120

### Patch Changes

- 960cb88: Allow isolated extensions to use declared device services, loopback grants and site access
  in catalog 22. Host services still require device full access. Remove the deviceAccessFixture
  test switch and use the reviewed revision grant in the isolation harness.
  
  During a rolling upgrade, catalog 21 replicas can stop or refuse host services approved
  under catalog 22 with device full access alone. They fail closed until upgraded. This
  temporary availability impact does not grant additional authority.
- Updated dependencies [960cb88]
- Updated dependencies [e0b8834]
- Updated dependencies [32f27f8]
  - @capybara-hq/plugin-sdk@0.1.0-rc.147
  - @capybara-hq/kernel@0.1.0-rc.213
  - @capybara-hq/plugin-tools@0.1.0-rc.49

## 0.1.0-rc.119

### Patch Changes

- Updated dependencies [291ce10]
- Updated dependencies [de15204]
- Updated dependencies [61e9c8b]
- Updated dependencies [c4d2548]
  - @capybara-hq/kernel@0.1.0-rc.212
  - @capybara-hq/plugin-sdk@0.1.0-rc.146
  - @capybara-hq/plugin-tools@0.1.0-rc.49

## 0.1.0-rc.118

### Patch Changes

- b09dd23: Catalog 20 admits channel@1 in isolation. Once every live replica reaches catalog 20, the kernel retires the channel forcing key. Other full-access requirements still apply. The isolation test harness rejects the removed `channelFixture` admission flag.
- Updated dependencies [b09dd23]
- Updated dependencies [24de5c2]
- Updated dependencies [121b3fa]
  - @capybara-hq/plugin-sdk@0.1.0-rc.145
  - @capybara-hq/kernel@0.1.0-rc.211
  - @capybara-hq/plugin-tools@0.1.0-rc.49

## 0.1.0-rc.117

### Patch Changes

- 5e91f48: Mark the engine and cloud device transports at permission catalog 19. Require verified Docker and E2B brokers for isolated work. Keep third-party cloud providers on reviewed server full access in the kernel and plugin checks. Refresh Compose approvals and remove the device fixture placement override. Pin device-docker rc.46 and the matching sandbox and egress images. Enable the five Docker service methods for the reviewed plugin and agent pair. Use the rc.46 private h1 template when installing device-e2b from the marketplace.
- Updated dependencies [5e91f48]
  - @capybara-hq/plugin-sdk@0.1.0-rc.144
  - @capybara-hq/kernel@0.1.0-rc.210
  - @capybara-hq/plugin-tools@0.1.0-rc.49

## 0.1.0-rc.116

### Patch Changes

- Updated dependencies [4c61eb6]
  - @capybara-hq/kernel@0.1.0-rc.209
  - @capybara-hq/plugin-tools@0.1.0-rc.48

## 0.1.0-rc.115

### Patch Changes

- cd50bdf: Catalog 18 admits isolated model-provider@2 revisions. The kernel retires the provider forcing key once every live replica reaches catalog 18. Other full-access requirements still apply. Remove modelProviderFixture from test admissions before upgrading.
  
  Both tiers now reject embedding inputs over the listing's maxInputTokens or missing a valid limit with invalid_request before dispatch. Expected cancellations no longer emit isolated model failure warnings.
  
  Installed isolated model revisions now bind using the reviewed package identity even when the stored extension section omits the duplicate name and version.
- Updated dependencies [cd50bdf]
  - @capybara-hq/plugin-sdk@0.1.0-rc.143
  - @capybara-hq/kernel@0.1.0-rc.208
  - @capybara-hq/plugin-tools@0.1.0-rc.48

## 0.1.0-rc.114

### Patch Changes

- 99b1c8d: Pin the E2B supervisor to the shared v2 agent in sandbox image 0.1.0-rc.45.
  Use a private template built from that image. Network updates that return 404 or 409
  now refuse work while keeping the sandbox allocation. The fake returns 404 for a paused update.
- 87b16a2: Respect each embedding model's maxBatch in provider conformance tests.
- Updated dependencies [ade3d02]
- Updated dependencies [99b1c8d]
- Updated dependencies [2087f72]
  - @capybara-hq/kernel@0.1.0-rc.207
  - @capybara-hq/plugin-sdk@0.1.0-rc.142
  - @capybara-hq/plugin-tools@0.1.0-rc.48

## 0.1.0-rc.113

### Patch Changes

- 2ecb89d: Verify E2B network updates through sandbox details before continuing work or pausing for erasure.
  The fake E2B server now reports the internet switch and egress rules on sandbox inspection.
- e27b346: Use the reviewed E2B domain when sandbox responses omit it. Reject conflicting domains.
  The fake E2B server now omits the field by default, matching the hosted API.
- ad40b31: Allow packed model conformance and comparison tests to capture kernel logs from both tiers.
- Updated dependencies [ad40b31]
- Updated dependencies [ad40b31]
- Updated dependencies [cc46c4f]
- Updated dependencies [cfa242f]
- Updated dependencies [2ecb89d]
- Updated dependencies [e27b346]
- Updated dependencies [ad40b31]
- Updated dependencies [ad40b31]
- Updated dependencies [758ea12]
- Updated dependencies [f5f478b]
  - @capybara-hq/kernel@0.1.0-rc.206
  - @capybara-hq/plugin-tools@0.1.0-rc.48

## 0.1.0-rc.112

### Patch Changes

- 2c994fd: Support exact HTTPS trusted origins for configured model endpoints on both tiers of packed model conformance tests.
- Updated dependencies [2c994fd]
- Updated dependencies [d8668eb]
- Updated dependencies [fb55c93]
- Updated dependencies [6dd73c7]
- Updated dependencies [7a1008a]
- Updated dependencies [e77ac2e]
  - @capybara-hq/kernel@0.1.0-rc.205
  - @capybara-hq/plugin-sdk@0.1.0-rc.141
  - @capybara-hq/plugin-tools@0.1.0-rc.48

## 0.1.0-rc.111

### Patch Changes

- c1e81c6: Load the packed model comparison control through the kernel's archive review and approval path.
  Both tiers can now use the same fake HTTPS upstream without live credentials.
- Updated dependencies [647dd98]
- Updated dependencies [737ecb2]
- Updated dependencies [8dc1ae9]
- Updated dependencies [749bf35]
- Updated dependencies [aabd25d]
- Updated dependencies [60250e1]
- Updated dependencies [b3449c8]
  - @capybara-hq/kernel@0.1.0-rc.204
  - @capybara-hq/plugin-sdk@0.1.0-rc.140
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.110

### Minor Changes

- f1ff885: `@capybara-hq/testing` gains `startDeviceEngineGuardHarness`: the real device-engine guard started
  in-process with a fresh test caller secret, deployment ID, K and pinned images in temp
  directories, and a one-connection client that drives the challenge, the attest (its proof computed
  independently), business requests and the exec upgrade, directly or through sandbox-proxy, with extra headers on the challenge and attest. `socketDir`
  listens in a caller-prepared setgid directory, so the socket is in a group the test user need not
  join (production's 10005). The
  kernel exports `startDeviceEngineGuard`, `DeviceEngineGuardOptions` and `GuardReason` for it.

### Patch Changes

- 03db394: Wait for the isolation Engine to answer through the proxy and guard before starting the
  load harness calibration probes.
- 6db5cc1: Packed model suites leave a reviewed Ark management pair (`permissions.arkDiscovery`) unset instead
  of refusing it as an unbrokered secret, and pass a live pair through at its nested path. Every
  data-plane secret still needs a reviewed bearer placement. A live run on a host whose only egress
  is an HTTP(S) proxy sets `CAPYBARA_TEST_NET_HTTPS_PROXY` (and optionally `CAPYBARA_TEST_NET_NO_PROXY`),
  and both tiers then reach the vendor through that same `net.httpsProxy`.
- Updated dependencies [c66120c]
- Updated dependencies [35667f4]
- Updated dependencies [f1ff885]
- Updated dependencies [03db394]
- Updated dependencies [9be3c4a]
- Updated dependencies [f4d2391]
- Updated dependencies [96dd387]
  - @capybara-hq/kernel@0.1.0-rc.203
  - @capybara-hq/plugin-sdk@0.1.0-rc.139
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.109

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

### Patch Changes

- 3a0f7de: Run CLI test children with enforced row-level security and report unscoped queries to the parent test.
- a522140: Record `botId` (the numeric prefix before `:`) on fake Telegram `messages` and `edits`, and add `FakeTelegramServer.message(chatId, messageId, botId?)` for bot-scoped message lookup.
- 837da49: Bind the model registration of any isolated revision that provides `model-provider@2`, keyed by
  the reviewed archive sha512 its grant is bound to, with embedding inputs counted by the kernel's
  token estimator against the host-resolved listing. The point stays unmarked: until 4.4a a model
  provider runs isolated only under the isolation test seam, whose `modelProviderFixture` is now an
  admission flag per plugin instead of an archive pin.
- 837da49: An isolated lane start checks the package tree it stages for the child against the file digests
  of the reviewed archive (a configured archive's snapshot, an install's verified package bytes),
  held outside the cache, and refuses a tampered, planted or missing file before the guard sees it.
- 102a954: Run Lark event discovery and the long connection in the gateway under a reviewed channel grant.
- 173c26b: Run provider conformance against packed isolated plugins and compare model calls across tiers. Add a test-only dual-replica gate for holding a named plugin's KV writes.
- 86e9025: Export the kernel's `assertIsolatedToolSchema` check from `@capybara-hq/kernel` and re-export it
  from `@capybara-hq/testing`, so plugin test suites can validate their tool input schemas against
  the exact isolated tool-schema subset without copying it.
- Updated dependencies [bae5b73]
- Updated dependencies [66d4803]
- Updated dependencies [2d2586d]
- Updated dependencies [30cec88]
- Updated dependencies [b56acbc]
- Updated dependencies [a63abca]
- Updated dependencies [f59a447]
- Updated dependencies [c3b12b0]
- Updated dependencies [5437ca5]
- Updated dependencies [68a5b0b]
- Updated dependencies [837da49]
- Updated dependencies [15cf01b]
- Updated dependencies [7b9d452]
- Updated dependencies [e42bfa0]
- Updated dependencies [837da49]
- Updated dependencies [837da49]
- Updated dependencies [837da49]
- Updated dependencies [ed61534]
- Updated dependencies [102a954]
- Updated dependencies [0938544]
- Updated dependencies [837da49]
- Updated dependencies [173c26b]
- Updated dependencies [1a0b01c]
- Updated dependencies [9e15968]
- Updated dependencies [defe546]
- Updated dependencies [a89ea0e]
- Updated dependencies [6ccf683]
- Updated dependencies [88620c1]
- Updated dependencies [86e9025]
- Updated dependencies [bae5b73]
- Updated dependencies [bae5b73]
  - @capybara-hq/kernel@0.1.0-rc.202
  - @capybara-hq/plugin-sdk@0.1.0-rc.138
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.108

### Patch Changes

- 102f82e: The isolated PostgreSQL multiplexer no longer prepares a released backend ahead for its
  connection: every borrow runs its prelude (`DISCARD ALL` and the org scope) on its own path again,
  as before #2328. The paired 500-member round showed no gain and a regression (the extra prelude
  per call, few cold borrows prepared). Borrow traces and the load harness drop the prepare-ahead
  fields with it.
- 8325510: The 4.3b reference round (#1519): the `scale` agents run `normal` (N for 10 min) and `overload`
  (2N for 10 min, then back to N on the same stack) steps, and `scale-reference-entry.ts` runs normal
  and overload on two hosts and writes a plain markdown summary. A ramp step's burst may now
  be below its steady offer.
- Updated dependencies [4f020f8]
- Updated dependencies [b429ed5]
- Updated dependencies [b57164d]
- Updated dependencies [8ca9090]
- Updated dependencies [5ae659d]
- Updated dependencies [ee8405f]
- Updated dependencies [3a86ad9]
- Updated dependencies [102f82e]
  - @capybara-hq/kernel@0.1.0-rc.201
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.107

### Patch Changes

- 9bc0c34: Traced isolated calls report more of a cold burst's time (diagnostics only, nothing without a
  subscriber): a pool checkout (and whether it opened a PostgreSQL session) and an awaited grant
  epoch read are published as wait records of the kernel query trace, and three cheap stages cover
  the kernel's own work from the preflight's end to the request's send (`invoke-scope`,
  `invoke-entry`, `lane-bind`). The isolation load harness neither counts nor subtracts the waits,
  so no verdict input changes.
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
- 152b084: The isolated PostgreSQL multiplexer prepares a backend ahead: a clean release by a connection
  whose invocation is live, with no borrow waiting, runs the full prelude (`DISCARD ALL` and the
  lease's org scope) at once, so that connection's next transaction starts without the prelude's
  round trip on its path. The backend is marked for that one connection and lease; any other
  borrower, and the connection once it or its lease ended, gets the prelude again. Borrow traces
  say whether a borrow was prepared ahead or prepared one, and the isolation load harness reports
  the preludes per call.
- a731c45: The scale400 admission derives each step's expected windows and cold bursts from capacity's
  `stepPlan`, the plan `runCapacity` runs, so reports with #2217's lengthened windows are admitted.
  It also checks the fixed-demand heavy stream (#2187) and requires passed round gates. The
  diagnostic's deadline follows the 400 step's planned windows instead of a fixed 45 minutes.
- Updated dependencies [9bc0c34]
- Updated dependencies [d2ab517]
- Updated dependencies [2017b23]
- Updated dependencies [4da87d5]
- Updated dependencies [1558109]
- Updated dependencies [be1b181]
- Updated dependencies [d8a5e38]
- Updated dependencies [3f6bbd2]
- Updated dependencies [084d0a9]
- Updated dependencies [ee45380]
- Updated dependencies [b6dbc84]
- Updated dependencies [fd7b469]
- Updated dependencies [152b084]
- Updated dependencies [b84213e]
  - @capybara-hq/kernel@0.1.0-rc.200
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.106

### Patch Changes

- af9b5bc: The isolation harness accepts the `deviceAccessFixture` admission. It then records a revision's
  reviewed device realm in its grant, so a plugin with host services (Local Agents) can run on the
  isolated tier with its server isolated. The server realm is still never granted.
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
- Updated dependencies [4dc3158]
- Updated dependencies [547b474]
- Updated dependencies [ffa333d]
- Updated dependencies [683f53e]
- Updated dependencies [9322371]
- Updated dependencies [a85c617]
- Updated dependencies [d0d501b]
- Updated dependencies [01c6461]
- Updated dependencies [988b46e]
  - @capybara-hq/kernel@0.1.0-rc.199
  - @capybara-hq/plugin-sdk@0.1.0-rc.137
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.105

### Patch Changes

- 92f58c6: Export `@capybara-hq/testing/fixture-names` so package builders record fixture extension names without dynamically importing the full `@capybara-hq/testing` barrel inside unit tests.
- a671460: Isolation host CPU weights (#1519): `docker/isolation-host/setup.sh engine` installs
  `capybara.slice` (`CPUWeight=1000`) at the cgroup root and inside it `capybara-kernel.slice`
  (400), `capybara-data.slice` (400) and `capybara-lanes.slice` (100, with the existing sandbox
  caps), and sets the dedicated Engine's `cgroup-parent` to `capybara-lanes.slice` (it replaces
  `capyiso.slice`). `compose.isolation-host.yaml` puts the kernel roles, the guard and HAProxy in
  `capybara-kernel.slice` and PostgreSQL and Valkey in `capybara-data.slice`. `preflight` checks the
  weights, that a probe sandbox lands in the lanes slice and where each running container sits.
  Security agents, `docker.service` and `containerd.service` are untouched. The isolation-load
  harness refuses a `--reference-host` run outside `capybara-kernel.slice` or with other weights,
  and the capacity report records the cgroup weights the run used.
- 2a3131e: Isolation host CPU weights for a load harness Engine (#1519): `docker/isolation-host/setup.sh
  load-engine --engine-unit UNIT --engine-config FILE --engine-socket PATH` installs the same four
  slices as `engine`, sets the given Engine's `cgroup-parent` to `capybara-lanes.slice` and adds a
  `Slice=capybara-kernel.slice` drop-in to its unit, restarting it only when something changed and
  it runs no containers; nothing else of the production setup. The three options must name one
  Engine (the unit's `ExecStart` passes the config, the socket is served by it, canonical paths),
  never the default or the production one (also by Engine ID). `rollback-load-engine` puts back the
  original daemon JSON byte for byte and any slice file that existed before, and removes the
  drop-in and the other slices unless the production Engine is installed. The isolation-load
  reference host steps run both test dockerds as units and use it; the harness's placement errors
  name it.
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
- 2014389: The 4.3b scale agent runs as a socket-activated systemd unit (#1519): `docker/isolation-host/setup.sh
  scale-agent` installs `capybara-scale-agent.socket` and `capybara-scale-agent@.service` (the load
  account, `capybara-kernel.slice`, a read-only file system but the guard state directory, a private
  `/tmp`) and the root-owned forced command that relays the controller's SSH session to it;
  `rollback-scale-agent` removes them. The agent speaks over that session's stdio only: no loopback
  listener, tunnel or bootstrap token. `scale-smoke-entry.ts` proves the wiring with one small step
  and no rating.
- 6f99b32: Scale secondaries reach host 1's PostgreSQL and Valkey directly at its private address
  (`CAPYBARA_SCALE_SERVICE_ADDRESS`), no longer through an SSH forward, which added about 40 ms per
  statement. Valkey speaks TLS only with the run's CA; the replica processes alone trust that CA,
  through their own `NODE_EXTRA_CA_CERTS`. `setup.sh scale-agent` drops `--forward-user` and refuses
  `NODE_EXTRA_CA_CERTS` in the agent environment.
- 3b7467b: Scale runs keep a failing arm's own error ahead of close errors, record failed calls by class in each replica's row, name each host's stage on a barrier mismatch, and keep a failed step's logs and samples (bounded, pruned) in the guard state directory.
- 87d334e: A reference-host scale run on host 1 allows its two services' exact bindings on the private
  address in the run-level guard too, as the service start already did; any other binding beyond
  loopback is still refused.
- 9074285: The 4.3b wiring smoke measures its one step at a warm-sample floor of 100, so it takes minutes; formal scale steps keep the full floor and refuse any field that would change it.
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
- a10cdb2: `@capybara-hq/testing/isolation` accepts the kernel's `deviceProviderFixture` and `channelFixture`
  admission flags and maps them to `device-provider@2` and `channel@1`, so plugin isolated tests can
  admit a device provider or a channel before the catalog marks the point.
- Updated dependencies [aedeafe]
- Updated dependencies [1ed5858]
- Updated dependencies [b5f3638]
- Updated dependencies [ff63b67]
- Updated dependencies [d2cf04a]
- Updated dependencies [2745ca4]
- Updated dependencies [31475dd]
- Updated dependencies [35afa1c]
- Updated dependencies [d2cf04a]
- Updated dependencies [5ea2851]
- Updated dependencies [ca233c0]
- Updated dependencies [3286121]
- Updated dependencies [064d2d2]
- Updated dependencies [961b9cc]
- Updated dependencies [7e0e369]
- Updated dependencies [ca0cebd]
- Updated dependencies [67fa838]
- Updated dependencies [b24c099]
- Updated dependencies [33783dc]
- Updated dependencies [30ce6de]
- Updated dependencies [9365e1b]
- Updated dependencies [c123294]
- Updated dependencies [89d6d6c]
  - @capybara-hq/kernel@0.1.0-rc.198
  - @capybara-hq/plugin-sdk@0.1.0-rc.136
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.104

### Patch Changes

- a0e8c23: Isolated extension sandboxes: the class CPU limit is now a CFS quota over a 10 ms period
  (`CpuPeriod` / `CpuQuota`) instead of Docker's default 100 ms (`NanoCpus`), with the same CPUs.
  A lane that spends its quota early pauses for at most the rest of 10 ms, not up to 100 ms; on the
  4.3 reference host 4 of 22 warm tail calls ran in a throttled lane (#1519). Lane pressure now
  counts throttled time per elapsed time (sandbox CPU line `capybara-cpu-v2`), which means the same
  at any period: a lane opens another at 2.5% of its time throttled, recalibrated from 5% of 100 ms
  periods, and the isolation-load placement check uses the same limit. The isolation host setup
  probe checks the 10 ms period, also across a systemd daemon-reload; on systemd before 242 (RHEL 8),
  which cannot keep it, it warns and accepts the 100 ms fallback, still checking the quota.
- 3b79465: Breaking: single-login database mode is removed. Every deployment runs split database roles on
  PostgreSQL 16 or newer; `db.mode` and `db.extensionProvisioningUrl` are gone (the config refuses
  them), and so are the conversion from one login to split roles, the `capybara.database_mode`
  marker (dropped by migration 0288) and the `extension.db_login_unavailable` error. There is no
  upgrade path: a database that still runs one login must be reset and reinstalled with split roles
  (docs/deploy/upgrade.md). The testing helpers `testDbModeConfig` / `testDbModeEnv` are renamed
  `testDbRolesConfig` / `testDbRolesEnv`, and `startTestKernel` always prepares split roles (#1519).
- Updated dependencies [6c07c51]
- Updated dependencies [a0e8c23]
- Updated dependencies [1502738]
- Updated dependencies [8592e3a]
- Updated dependencies [3b79465]
  - @capybara-hq/plugin-sdk@0.1.0-rc.135
  - @capybara-hq/kernel@0.1.0-rc.197
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.103

### Patch Changes

- b12f210: Isolation load `capacity` profile: a budget window judges its warm p99 only on at least 1000
  isolated warm member samples (otherwise no data, a miss), and each step lengthens its steady and
  burst windows to reach that at its offered connector rate (#1519).
- Updated dependencies [65ceead]
  - @capybara-hq/kernel@0.1.0-rc.196
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.102

### Patch Changes

- 243927d: Isolated dual replicas: `replica.objects(command)` runs a call on the replica's kernel object
  storage (`StorageService`, with the kernel's key prefix for a kernel, plugin or deployment scope)
  through the generated isolated store, including held writes and reads that stay in flight until a
  revocation aborts them (#1519).
- 9ad41eb: Isolation diagnostics: a traced isolated invocation asks its child for the longest event-loop
  stall and the GC pause time while it ran, carried in the existing invoke reply (no extra frame)
  and published on `capybara.isolation.childPause`; the child samples only while traced
  invocations run. The isolation load harness records it per call as `kernelTiming.childPause`
  (#1519).
- d4997d6: Isolation load `capacity` profile: the fairness phase's heavy principal is a real heavy user at a
  fixed demand (`load.heavy.fairnessRate`, 50 calls/s; `--heavy-rate` for a business scenario)
  instead of a closed loop, per the maintainer ruling of 2026-12-18 (#1519). The report states the
  demand and flags a comparison whose control rose over 20% as invalid.
- e391604: The isolation load README states that the runtime image must come from the kernel's commit when
  diagnostics are on, since traced calls ask the child for its pauses (#1519).
- c36a509: isolation-load: add the `smoke` profile, the `ci` topology and load for one minute per arm judged
  for correctness only (any failed call or a sibling replica that never refused the revoked grant
  fails the run; budgets are recorded, not judged). Pull requests run it unless they touch a
  performance path or carry the `full-load` label.
- 2c4773d: PostgreSQL connection traces: a cancel request is no longer traced as a closed connection, the
  docs list what `closed` covers, and the load harness counts no lease wait for a child that leased
  before connecting (#1519).
- 7bf9e9a: Isolation diagnostics: each child connection's handshake on a lane's PostgreSQL socket (socket
  accepted, startup read, lease token issued, token verified, ReadyForQuery sent) is published on
  `capybara.isolation.pgConnect`, and the isolation load harness splits it per call into startup,
  lease, auth and ready times (#1519).
- Updated dependencies [2c4773d]
- Updated dependencies [9ad41eb]
- Updated dependencies [e16ca4b]
- Updated dependencies [dea9060]
- Updated dependencies [d3841c7]
- Updated dependencies [e391604]
- Updated dependencies [2c4773d]
- Updated dependencies [7bf9e9a]
  - @capybara-hq/kernel@0.1.0-rc.195
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.101

### Patch Changes

- Updated dependencies [5d5f1bf]
- Updated dependencies [ef49498]
- Updated dependencies [8d9598a]
  - @capybara-hq/kernel@0.1.0-rc.194
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.100

### Patch Changes

- 1697947: Keep the full steady workload in capacity fairness runs and reject mismatched reference evidence.
- b385142: Stop counting stale lane states in isolation load reports after a lane changes state or exits. Keep counters and histograms cumulative.
- 21bdc1f: The isolation load harness records per-call PostgreSQL borrow wait, prelude and execution, Redis
  enqueue-to-reply times and per-replica RPC frame receipt, decode and write times (#1519).
- de4f0c2: Report per-arm model connection pool waits and isolated callback coverage for the 500-member model-heavy capacity burst.
- 48cf171: Allow isolated dual-replica tests to supply a pinned offline required object store through
  `requiredStoreArchive`. Each replica checks the elected isolated install before IPC readiness
  and around the fixed storage operations.
- c4bec6c: Add a fixed 400-member reference diagnostic for two or three hosts. It records per-window evidence and cleanup acknowledgements separately from formal scale results.
- Updated dependencies [b3aecad]
- Updated dependencies [5a11b9e]
- Updated dependencies [b739637]
- Updated dependencies [6c16e0e]
- Updated dependencies [21bdc1f]
- Updated dependencies [e36dce8]
- Updated dependencies [db1ac64]
- Updated dependencies [9e9acaa]
- Updated dependencies [afb7dcd]
- Updated dependencies [6ef6ab7]
- Updated dependencies [121a714]
  - @capybara-hq/kernel@0.1.0-rc.193
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.99

### Patch Changes

- Updated dependencies [40bff55]
- Updated dependencies [8ea3ac6]
  - @capybara-hq/kernel@0.1.0-rc.192
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.98

### Patch Changes

- da6b771: Adopt the 2026-12-15 maintainer ruling for D3 isolation latency budgets (warm p95 <= 8 ms, cold-grant p95 <= 40 ms).
- Updated dependencies [4765304]
- Updated dependencies [58bf8f6]
- Updated dependencies [200909c]
- Updated dependencies [b5f3600]
- Updated dependencies [6cadd65]
  - @capybara-hq/kernel@0.1.0-rc.191
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.97

### Patch Changes

- 56a37b2: Test kernels now use the kernel default for `runtime.jobLockMs` so slow test workers can finish recording tool results. Crash recovery tests can still set a shorter lease explicitly.
- cc1e8a6: Keep owner device grants and conversation directories active until withdrawn. Require device protocol 10 and drain outstanding stops before new dispatch. Drain timed grants before upgrading the kernel.
  
  **Do not deploy these images.** They still pin the protocol 9 provider `device-local` 0.1.0-rc.31. This release carries the protocol 10 SDK. Deploy only the following release that pins the matching protocol 10 providers.
- 803b9f2: Include the worker role, pending method and channel closure category in isolation load IPC rejection diagnostics.
- Updated dependencies [9e00611]
- Updated dependencies [d3d81ca]
- Updated dependencies [cc1e8a6]
- Updated dependencies [a4d08b9]
- Updated dependencies [c219937]
- Updated dependencies [37bf94e]
- Updated dependencies [566ccc2]
- Updated dependencies [5728ea9]
- Updated dependencies [8f0a19b]
- Updated dependencies [280b42c]
- Updated dependencies [83f61b7]
- Updated dependencies [01dba97]
- Updated dependencies [0626fa2]
- Updated dependencies [3b1ae83]
  - @capybara-hq/kernel@0.1.0-rc.190
  - @capybara-hq/plugin-sdk@0.1.0-rc.134
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.96

### Patch Changes

- Updated dependencies [49a5d8b]
- Updated dependencies [08e5ba0]
- Updated dependencies [d835d54]
- Updated dependencies [32ec286]
- Updated dependencies [e175835]
- Updated dependencies [022bf8c]
- Updated dependencies [d0c30ab]
- Updated dependencies [6beaba0]
  - @capybara-hq/kernel@0.1.0-rc.189
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.95

### Patch Changes

- 4bd48ab: Attribute isolated model load streams to their synthetic driver accounts so multi-member capacity measurements exercise per-account scheduling.
- Updated dependencies [a067169]
- Updated dependencies [a4c1871]
- Updated dependencies [77bf303]
- Updated dependencies [ef48bab]
- Updated dependencies [7ea435a]
- Updated dependencies [4bd48ab]
- Updated dependencies [94e9184]
  - @capybara-hq/kernel@0.1.0-rc.188
  - @capybara-hq/plugin-sdk@0.1.0-rc.133
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.94

### Patch Changes

- be569e9: Parse Slack Web API multipart text fields in the fake server, including brokered messages, user lookups and external upload metadata.
- Updated dependencies [050d857]
- Updated dependencies [f64d1e6]
- Updated dependencies [e638423]
- Updated dependencies [94c930b]
- Updated dependencies [f463c94]
  - @capybara-hq/plugin-sdk@0.1.0-rc.132
  - @capybara-hq/kernel@0.1.0-rc.187
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.93

### Patch Changes

- 4f871af: Bind the device-provider loopback probe to an OS-assigned port and check a unique response from that listener when conformance cases run concurrently.
- @capybara-hq/kernel@0.1.0-rc.186
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.92

### Minor Changes

- f3cb97c: Check foreground command output and terminal status on nonzero exit, timeout and kill. Verify that a killed command cannot run again under its original tag.

### Patch Changes

- a4fb39f: Drive channel load through a gateway connection, inbound callbacks and channel sends and edits in both benchmark arms.
- 0a83c2f: Pin a trusted source fixture and its exact sensitive permissions in a disposable test kernel or dual replica harness.
- d74e704: Allow test kernels and dual replicas to pin a source channel fixture to its local fake service.
- Updated dependencies [86cebe4]
- Updated dependencies [4279a90]
- Updated dependencies [0a83c2f]
- Updated dependencies [d74e704]
- Updated dependencies [b001599]
  - @capybara-hq/kernel@0.1.0-rc.186
  - @capybara-hq/plugin-sdk@0.1.0-rc.131
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.91

### Minor Changes

- eb508bb: Allow fakeHostServiceHandler to record the original machine ID and verify host placement stops.
- eb508bb: Remove device signing helpers, permission templates and test authenticators. Host operations use kernel admissions and local machine consent. Remove signingTexts from extension manifests before upgrading.
- eb508bb: Replace `runSandboxPermissionConformance` and `runSandboxNativeConformance` with
  `runDeviceProviderConformance(options, expectedSkips = [])` for `device-provider@2`. The suite
  checks write roots, private and public network access, metadata refusal, loopback, aborts,
  lifecycle, tagged work, network changes during background work and across provider restarts,
  and durable cancellation. Protocol 9 removes the owner signing option and `fakeHostVerifySocket`.
  
  Use `deviceExecTag(Date.now(), randomUUID())` for each command. Both start methods must
  refuse UUIDv4, malformed and far-future tags before running anything. Keep the UUIDv7 stable
  for status, tail and kill. Before evicting a completed record, a provider must persist a
  monotonic watermark through its issue time. A missing tag at or below that watermark returns
  `too_old`. Its outcome is uncertain and it must never run again. Return `unknown` only with proof
  the command never started.
  
  `kill` accepts up to 1,000 whole tags. Only `stopped` acknowledges a command can never
  start or continue. Persist cancellations for unseen tags too. A retry after a lost reply
  must still acknowledge them after restart. Report live commands stopped on this call in
  `killed`.
  
  Pin all five expected capabilities in `options.declarations` independently of the provider.
  The helper registers only applicable tests and checks every provider against that profile.
  Unexpected skips fail. For a job with a known environment gate, pass the exact list of
  `{ name, reason }` entries as the second argument. Stale entries and changed reasons fail too.
  The separate `collectFailures(options)` helper reports `passed`, `failed`, `skipped`, `residuals` and
  `inapplicable` for custom runners.
  
  Provide a fresh `provider()` per case and a `handle(provider, { rules })` that creates the instance
  with those rules and returns its handle and cleanup function. Supply token-bearing `privateTarget`
  and `metadataTarget` controls and a `heldConnection` server for the corresponding probes.
  The metadata responder must return a 2xx and its exact token. For an isolated responder,
  `metadataTarget.control()` can supply the harness GET result as `{ status, body }`. The
  direct allowlist probe checks `example.org` on port 80 by default. A harness may supply a public
  `directPublicTarget` outside the allowlist with a known token. The `policyFixture` option
  skips confinement probes, so a policy fixture cannot establish provider conformance.
  
  The E2B harness must supply `makeGone` that destroys the entire file system and VM.
  The suite checks that subsequent kills acknowledge every requested tag on the original
  and restarted providers. Other providers must still throw `SandboxGoneError`.
  
  The E2B harness alone supplies `e2b: { assertPaused, reportResidual }` in place of
  `metadataTarget`. Its `assertPaused(handle)` independently checks that cancellation leaves
  the VM paused. Live kills remain owed until resume, when they must settle before work.
  The suite reports the named residual through `reportResidual(name)` in a separate hook.
  The collector lists it in `residuals`. It counts toward neither passes nor skips.
  
  E2B metadata service reachable, returns 401 without a token; full isolation not claimed
  ([plugins#521](https://github.com/capybara-hq/plugins/issues/521)). Only that status with
  an empty body is accepted. Docker and local devices must keep metadata closed.
  
  `runDeviceServiceConformance` now sends the fixture's optional `rules` to every service ensure.

### Patch Changes

- ffabc22: Archive the serving lane classes observed per plugin when isolation-load uses automatic lane selection.
- e0f3a33: Add a coordinated scale profile for the isolation-load harness with shared disposable services,
  per-replica measurements and a two-agent loopback self-test.
- eb508bb: Require protocol 9 machines to settle outstanding work before reconnecting. Fence device
  requests and streams to the expected connection and bound deadline delivery with a socket ping.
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
- Updated dependencies [eb508bb]
- Updated dependencies [fe9b436]
- Updated dependencies [c347cc0]
- Updated dependencies [eb508bb]
- Updated dependencies [a2371af]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [eb508bb]
- Updated dependencies [6b63091]
- Updated dependencies [6b63091]
  - @capybara-hq/plugin-sdk@0.1.0-rc.130
  - @capybara-hq/kernel@0.1.0-rc.185
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.90

### Patch Changes

- 249523b: Limit isolation comparisons to seven model streams per replica and invalidate both model
  measurements when the control first delta exceeds four pacing intervals, even under heavy load.
- 23dbf2e: Keep available measurements in incomplete isolation-load Markdown reports and show the failure
  reason once, including when the profile offers no model streams.
- e4908df: Judge isolation-load model budgets on complete pre-heavy streams, require 1,000 samples per arm
  and report heavy-phase model measurements separately from the comparison.
- Updated dependencies [a1622e5]
- Updated dependencies [1b41bde]
  - @capybara-hq/kernel@0.1.0-rc.184
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.89

### Patch Changes

- Updated dependencies [a2c8c04]
- Updated dependencies [8a05a07]
- Updated dependencies [a2c8c04]
- Updated dependencies [5faede8]
- Updated dependencies [9a844e4]
- Updated dependencies [fbed984]
  - @capybara-hq/kernel@0.1.0-rc.183
  - @capybara-hq/plugin-sdk@0.1.0-rc.129
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.88

### Patch Changes

- d8f4b5a: Exercise the brokered object storage archive and local readiness on isolated replicas.
- Updated dependencies [ccd35e9]
- Updated dependencies [59b9303]
- Updated dependencies [05db08b]
- Updated dependencies [0addf6a]
- Updated dependencies [87860ee]
- Updated dependencies [3fd8a21]
- Updated dependencies [60a93c7]
- Updated dependencies [1df62f8]
- Updated dependencies [a8addf0]
- Updated dependencies [1aec90c]
- Updated dependencies [16ed45b]
  - @capybara-hq/kernel@0.1.0-rc.182
  - @capybara-hq/plugin-sdk@0.1.0-rc.128
  - @capybara-hq/plugin-tools@0.1.0-rc.47

## 0.1.0-rc.87

### Minor Changes

- 4fc39b0: Exercise the isolated `conversation-target@1` adapter with the test-only
  `conversationTargetFixture` admission. Production catalog placement is unchanged.

### Patch Changes

- Updated dependencies [4fc39b0]
- Updated dependencies [cb8b5e5]
- Updated dependencies [4fc39b0]
- Updated dependencies [b823a45]
- Updated dependencies [811bc4b]
- Updated dependencies [34f0baa]
  - @capybara-hq/plugin-sdk@0.1.0-rc.127
  - @capybara-hq/kernel@0.1.0-rc.181
  - @capybara-hq/plugin-tools@0.1.0-rc.46

## 0.1.0-rc.86

### Patch Changes

- 4ce58d6: Drain child admission notifications before checking rolling load for missing or duplicate dispatches.
- Updated dependencies [d2a6591]
- Updated dependencies [0e59b4b]
- Updated dependencies [2b60f29]
- Updated dependencies [0e59b4b]
- Updated dependencies [0f6c947]
- Updated dependencies [3208c4b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.126
  - @capybara-hq/kernel@0.1.0-rc.180
  - @capybara-hq/plugin-tools@0.1.0-rc.46

## 0.1.0-rc.85

### Patch Changes

- a177838: Add an open-loop load driver for rolling replicas and staged install publication.
- e331b33: Keep rolling load offers paced after event loop stalls and report the reason for preflight overloads.
- Updated dependencies [5a9b479]
- Updated dependencies [649b4e4]
- Updated dependencies [f055af7]
- Updated dependencies [03c2968]
- Updated dependencies [814dbb0]
- Updated dependencies [a177838]
  - @capybara-hq/plugin-sdk@0.1.0-rc.125
  - @capybara-hq/kernel@0.1.0-rc.179
  - @capybara-hq/plugin-tools@0.1.0-rc.46

## 0.1.0-rc.84

### Patch Changes

- a14b5bb: Reserve the shared port on IPv4 loopback first when fake servers listen on both loopback and a bridge address. This avoids choosing a port already used by a loopback-only server.
- Updated dependencies [0f358b8]
  - @capybara-hq/kernel@0.1.0-rc.178
  - @capybara-hq/plugin-tools@0.1.0-rc.46

## 0.1.0-rc.83

### Minor Changes

- a511bb4: Host services and signatures (device model simplification phase 2, spec §6.10).
  
  - A running host service has signed statements verified by the machine: a `verify` frame on its
    event socket is answered with a `verified` frame. A `host-call` of that service is spent at its
    first verify; a delegation listing the service answers its scope for it; revocations refuse; the
    result echoes the statement digest. At most 20 verifies per second per service (more answer
    `rate_limited`, reported once a second; a connection over the rate five seconds in a row is
    closed); a malformed request is answered `malformed` and the socket stays open. Refusals are
    logged and reported for the kernel's audit.
  - A host service start needs a signature, checked before any consent dialog and spent only when
    the start is admitted: a `host-service` call for exactly this service, files and arguments, the
    machine consent answering exactly this start (applied here; one start each), or a delegation
    listing the service. Without an enrolled key no host service starts. A revival relaunches only
    the last signed start under the same enrollment.
  - `service.ensure` and `service.request` carry `approvals`; a request passes them to the service
    unread in its request envelope.
  - `@capybara-hq/testing`: `fakeHostVerifySocket`, the machine's side of the event socket for plugin
    tests.
- a511bb4: Signed approvals (device model simplification, phase 2), the SDK foundation.
  
  - Signed statements (`SignedStatement`, `ApprovalKind`, `Lifetime`), their canonical form and
    digest (`canonicalStatement`, `statementDigest`, `statementDigestId`), the subjects
    (`outsideSandboxSubject`, `hostCallSubject`, `machineConsentSubject`, `signingKeySubject`,
    `delegationSubject` and their parsers), `scopeIssue`, `keyFingerprint`, delegations
    (`DelegationBody`, `delegationAdmits`) and the lifetimes (`LIFETIME_MS`,
    `RECORDED_DELIVERY_MS`, `DELEGATION_MAX_MS`, `CLOCK_SKEW_MS`).
  - `verifySignedApproval`: a WebCrypto verifier of WebAuthn assertions (ES256, RS256, EdDSA) and
    mobile app key signatures against pinned keys, with injected replay, revocation and enrollment
    checks. Every call names a binding (`VerifyBinding`: `expect`, `service` or `recorded`);
    `verifyWebAuthnAssertion` checks one assertion and `signingKeyIssue` a key to pin.
  - The machine's refusal head: `signedApprovalRefusalMessage` / `signedApprovalRefusalOf`.
  - Device protocol 8 (breaking for machines and providers of protocol 7): the hello carries the
    pinned `keys` and a required `keysRevision`; new `keys` and `signature.refused` events; a new
    `signed` operation (`DeviceSignedOp`, `DeviceSignedResult`); `OperationRules.approvals` (at most
    `OPERATION_RULES_MAX_APPROVALS`, sized by `operationRulesApprovalsFit`).
  - `DeviceProvider.deliverSigned`; `DeviceAccessErrorCode` gains `approval_signature_invalid`,
    `signature_unavailable`, `signature_required` and `approval_denied`;
    `DeviceConsentRefusalDetails.signingRequestId`.
  - `@capybara-hq/testing`: `createFakePasskey` and `createFakeAppKey`, software signing keys for
    tests.

### Patch Changes

- a511bb4: Require successful machine consent application before using it to start a host service.
  Check for a live pinned key before launch and revival. Pause verification replies under
  backpressure and mirror connection closure for sustained overuse in the test socket.
- e38bcbd: Catalog 14 lets isolated revisions register policy hooks and tightens in-process checks too.
  In both modes only a successful `undefined` return allows the action. Return exactly
  `{ deny: string }` to deny with a reason. Verdicts must fit in 16 KiB. Missing, malformed, late or
  revoked decisions deny the action. Existing policy-only server grants move to isolation
  without another approval. The kernel retires those forcing reasons after all live replicas
  upgrade and preserves unrelated server permissions.
- 7807582: Add a same-host comparison of verified stream throughput and first-delta latency to the isolation load harness.
- Updated dependencies [09c333e]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [e38bcbd]
- Updated dependencies [6f8fdf9]
- Updated dependencies [7807582]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
- Updated dependencies [a511bb4]
  - @capybara-hq/kernel@0.1.0-rc.177
  - @capybara-hq/plugin-sdk@0.1.0-rc.124
  - @capybara-hq/plugin-tools@0.1.0-rc.46

## 0.1.0-rc.82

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
- Updated dependencies [81c3457]
- Updated dependencies [48ccbbc]
- Updated dependencies [7387b83]
- Updated dependencies [471b38b]
- Updated dependencies [471b38b]
  - @capybara-hq/plugin-sdk@0.1.0-rc.123
  - @capybara-hq/kernel@0.1.0-rc.176
  - @capybara-hq/plugin-tools@0.1.0-rc.45

## 0.1.0-rc.81

### Patch Changes

- 6552901: `startIsolatedTestKernel` takes a `storage` option: a real object store (the `fake-object-store`
  fixture on SeaweedFS, installed as an approved bootstrap pin) in the kernel process beside the
  isolated plugins, so an isolated test kernel has a file library. `uploadLibraryFile`
  uploads a library file through the kernel's upload routes and returns its `fileId`.
- Updated dependencies [f14e5d4]
  - @capybara-hq/kernel@0.1.0-rc.175
  - @capybara-hq/plugin-sdk@0.1.0-rc.122
  - @capybara-hq/plugin-tools@0.1.0-rc.45

## 0.1.0-rc.80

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

- Updated dependencies [3593035]
- Updated dependencies [3159e9a]
  - @capybara-hq/kernel@0.1.0-rc.174
  - @capybara-hq/plugin-sdk@0.1.0-rc.121
  - @capybara-hq/plugin-tools@0.1.0-rc.45

## 0.1.0-rc.79

### Patch Changes

- Updated dependencies [64f37f9]
- Updated dependencies [7ae3a75]
- Updated dependencies [31cfd9f]
- Updated dependencies [2684d70]
  - @capybara-hq/kernel@0.1.0-rc.173
  - @capybara-hq/plugin-tools@0.1.0-rc.44

## 0.1.0-rc.78

### Minor Changes

- 23e24e9: The isolation test seam's `embedsFixture` (P3.2, prerequisite of 3.3a): a test kernel admits UI
  embeds (`ui` entries of kind `embed`, `ui.embed:*` keys) beside an isolated server, so plugins with
  embeds get isolated evidence before embeds are marked isolatable. Embed routes still need
  `httpRoutesFixture`; the kernel resolves the embed ticket before a route reaches the child.
  Production admission is unchanged: `ui.embed` stays server-only.
  
  - `@capybara-hq/testing`: `startIsolatedTestKernel({ admission: { <plugin>: { embedsFixture: true,
    httpRoutesFixture: true } } })`, and the `isolation-embed` fixture.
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
- Updated dependencies [28c1564]
- Updated dependencies [066eac3]
- Updated dependencies [3d1b1d5]
- Updated dependencies [23e24e9]
- Updated dependencies [a03d862]
  - @capybara-hq/kernel@0.1.0-rc.172
  - @capybara-hq/plugin-sdk@0.1.0-rc.120
  - @capybara-hq/plugin-tools@0.1.0-rc.44

## 0.1.0-rc.77

### Patch Changes

- Updated dependencies [7aee28a]
- Updated dependencies [bdaeae9]
- Updated dependencies [6c3761d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.119
  - @capybara-hq/kernel@0.1.0-rc.171
  - @capybara-hq/plugin-tools@0.1.0-rc.44

## 0.1.0-rc.76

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

- Updated dependencies [fff72ad]
- Updated dependencies [8299b71]
- Updated dependencies [80fe32c]
- Updated dependencies [80fe32c]
- Updated dependencies [b9312bd]
- Updated dependencies [f98ac76]
  - @capybara-hq/plugin-sdk@0.1.0-rc.118
  - @capybara-hq/kernel@0.1.0-rc.170
  - @capybara-hq/plugin-tools@0.1.0-rc.44

## 0.1.0-rc.75

### Patch Changes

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
- 9c922b6: isolation-load capacity report: memory per lane is judged against §4's measured 80 MiB `standard` lane (was the planned 120 MiB).
- Updated dependencies [dabc30e]
- Updated dependencies [55ce04c]
- Updated dependencies [a0de8b0]
- Updated dependencies [18b8959]
- Updated dependencies [9276f57]
- Updated dependencies [86273a3]
- Updated dependencies [fd9029b]
- Updated dependencies [24e0843]
- Updated dependencies [b6800e1]
- Updated dependencies [55ce04c]
- Updated dependencies [3a7f9ae]
- Updated dependencies [bdcd8b2]
- Updated dependencies [c5c4f1f]
- Updated dependencies [22b49cf]
- Updated dependencies [ac91b53]
- Updated dependencies [ac91b53]
- Updated dependencies [5067c11]
  - @capybara-hq/kernel@0.1.0-rc.169
  - @capybara-hq/plugin-sdk@0.1.0-rc.117
  - @capybara-hq/plugin-tools@0.1.0-rc.44

## 0.1.0-rc.74

### Minor Changes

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

### Patch Changes

- ee33362: The permission catalog marks `context@1` isolatable (catalog 10): a context provider runs on the
  isolated tier with no full-access grant. A context provider approved before keeps serving, now
  isolated, and its server full access is retired once every live replica runs catalog 10. The
  testing package adds the `isolation-context` fixture for the isolated plugin harness.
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
- ee33362: Permission catalog 10 marks `push-provider@1` isolatable: a push provider runs on the isolated tier
  with no full-access grant, its sends going through the kernel's push broker. A push provider
  approved before keeps serving, now isolated, and its server full access is retired once every live
  replica runs catalog 10. The bootstrap review hashes are regenerated for catalog 10. The isolated
  test harness no longer needs `pushProviderFixture` (still accepted, it changes nothing).
- ee33362: The permission catalog marks `web-search@1` isolatable (catalog 10): a web search provider runs on
  the isolated tier with no full-access grant, its credentials placed by the kernel's credential
  broker. A search provider approved before keeps serving, now isolated, and the forcing key it alone
  carried is retired once every live replica runs catalog 10. A provider that also offers
  `web-fetch@1` keeps that point's full access. The testing package adds the `isolation-web-search`
  fixture.
- ee132bd: isolation-load gains the `capacity` ramp profile (plan 2.7a) and drops the declared `full` profile; the kernel's preflight diagnostics report the time spent in the grant check.
- dd9e19f: isolation-load `--reference-host`: on Docker before 27, read the dockerd's containerd namespaces from its process (command line and `--config-file`), failing closed; the README's deployment-host procedure adds a temporary harness user, a dedicated remap account, no forwarding and before/after account snapshots.
- 93f9712: isolation-load: HAProxy runs on the host's network on 127.0.0.1 only and reaches the guard on loopback, so no harness traffic crosses a bridge (a Docker host's FORWARD chain with br_netfilter and a DROP policy dropped it). `startEngineProxy` takes `loopbackPort`.
- cbd51d4: isolation-load: a zero arrival rate schedules nothing. A capacity step's burst adds no inbound events, and the infinite gap it handed to a timer fired one every millisecond, flooding the control replica until its calls timed out.
- Updated dependencies [0c381da]
- Updated dependencies [4a43f45]
- Updated dependencies [c45890e]
- Updated dependencies [50e2464]
- Updated dependencies [3d03cc0]
- Updated dependencies [50e2464]
- Updated dependencies [95983e5]
- Updated dependencies [57b1b88]
- Updated dependencies [cc024ad]
- Updated dependencies [e24380c]
- Updated dependencies [ee33362]
- Updated dependencies [0c381da]
- Updated dependencies [0c381da]
- Updated dependencies [ee33362]
- Updated dependencies [ee33362]
- Updated dependencies [0c381da]
- Updated dependencies [ee33362]
- Updated dependencies [ee33362]
- Updated dependencies [91106f4]
- Updated dependencies [ee33362]
- Updated dependencies [ee132bd]
- Updated dependencies [a99eb13]
- Updated dependencies [74bcdf3]
  - @capybara-hq/plugin-sdk@0.1.0-rc.116
  - @capybara-hq/kernel@0.1.0-rc.168
  - @capybara-hq/plugin-tools@0.1.0-rc.43

## 0.1.0-rc.73

### Patch Changes

- Updated dependencies [d54449e]
  - @capybara-hq/kernel@0.1.0-rc.167
  - @capybara-hq/plugin-tools@0.1.0-rc.43

## 0.1.0-rc.72

### Patch Changes

- 0c96950: The fake model, channel and MCP servers take a `host` to listen on (default 127.0.0.1). The
  isolation load harness runs its fakes on the isolation Engine's bridge gateway, since an isolated
  extension never reaches loopback.
- 113c058: `dropHints` on an isolated replica also swallows a sibling's grant revocation hint
  (`fenceRevocation`), so only the grant epoch can make that replica stop serving a revoked revision,
  and records every swallowed hint call (`droppedHints()` on the replica handle).
  `expectStopsServing` takes `since`, a start time such as the moment the revocation request was sent.
- Updated dependencies [a6be841]
- Updated dependencies [fb2fc49]
- Updated dependencies [0c96950]
- Updated dependencies [d91493f]
- Updated dependencies [d91493f]
  - @capybara-hq/kernel@0.1.0-rc.166
  - @capybara-hq/plugin-tools@0.1.0-rc.43

## 0.1.0-rc.71

### Minor Changes

- 1cc7765: New config `http.host` (platform-only, default `0.0.0.0`): the address the kernel's HTTP server listens on; a gateway's default internal address uses it when it names one address. Kernels started by `@capybara-hq/testing` (`startTestKernel` / `testKernelConfig`, the dual-replica and isolation-load replicas) listen on 127.0.0.1 unless a test sets `http.host`.

### Patch Changes

- 1ce0faf: `pidOwningLocalPort` matches the whole connection to the fake platform (local port and the server's port), not the local port number alone: Linux reuses an ephemeral port for connections to different remote endpoints, so another replica's PostgreSQL or Redis socket could be taken for the platform connection.
- 6a12d64: `@capybara-hq/testing/isolation` runs two isolated replicas: `startIsolatedDualReplica` starts two
  kernels in child processes on one database, Redis and isolation stack, with the isolated-only
  grants, no fixture trust or auto-approval, and `expectIsolated` asserted in each child. The
  isolation test seams reach a child as JSON in the replica runner's start IPC message, never through
  config, environment or argv. Each replica handle offers `executionTier`, `expectIsolated`,
  `fenceGrant` (also after `dropHints`), `dropHints` and `revokeGrant` (the admin route, as a super
  admin the harness creates on the first call with a random password it never exposes);
  `expectStopsServing` waits until a replica stops serving a plugin. The `net` seam takes
  `hostname:port` -> `{ address, port }` entries for fakes on random ports. New fixture
  `isolation-push`, a brokered push provider for the admission and net seams (a message containing
  `undeclared` names an origin no endpoint declares); `isolation-trigger-source` gains a UI action
  that posts an inbox item (a public way to make a pushing event). `createLocalAccount` takes an
  optional `password`.
- 1e7e992: Add the `@capybara-hq/testing/isolation` subpath: run packed plugins on the real isolated extension
  tier from published packages only. `startIsolationStack` starts the Engine guard from the release's
  runtime image (`ISOLATION_RUNTIME_IMAGE`, synced at release), HAProxy with a shipped copy of the
  Engine API policy and a PostgreSQL with a host socket, the guard on an internal network only and
  HAProxy published on 127.0.0.1 only, both hardened as in compose; `startIsolatedTestKernel` starts
  a kernel without fixture trust or auto-approval on a split-role, RLS-enforced database with the
  isolation test seams (`admission`, `net`), grants only isolated placement and fails unless every
  archive runs isolated; `expectIsolated` / `executionTierOf` read where a plugin really runs;
  `packPluginArchive` packs a plugin directory. The host setup (a dedicated user-namespaced dockerd)
  is in `isolation/README.md`. `@capybara-hq/testing` now depends on `@capybara-hq/kernel` at the
  exact version of its release.
- Updated dependencies [a851596]
- Updated dependencies [1cc7765]
- Updated dependencies [73ec04a]
- Updated dependencies [6a12d64]
- Updated dependencies [cd67264]
- Updated dependencies [3891f61]
  - @capybara-hq/kernel@0.1.0-rc.165
  - @capybara-hq/plugin-tools@0.1.0-rc.43

## 0.1.0-rc.70

### Patch Changes

- f7fdbaa: The test PostgreSQL and Valkey containers run the same pinned images as the compose files
  (`pgvector/pgvector:1.0.0-pg17` and `valkey/valkey:8.1.13`, each by digest) instead of the floating
  `pg17` and `8` tags. `TEST_VALKEY_IMAGE` is exported beside `TEST_PG_IMAGE`.
- Updated dependencies [2996a5c]
- Updated dependencies [08b960d]
- Updated dependencies [3803ea3]
- Updated dependencies [2075648]
- Updated dependencies [89ab23d]
- Updated dependencies [b823e05]
- Updated dependencies [26ffdc0]
- Updated dependencies [fcc2d55]
  - @capybara-hq/kernel@0.1.0-rc.164
  - @capybara-hq/plugin-sdk@0.1.0-rc.115
  - @capybara-hq/plugin-tools@0.1.0-rc.43

## 0.1.0-rc.69

### Patch Changes

- 882f768: Add the `stoppedCrons` test seam to the dual-replica harness: each replica stops the named cron jobs after it starts (through the kernel's `stopCronJobs`) and lists them on its handle, for tests that run those jobs themselves.
- ecbbf06: The fake channel server's `delayNext` takes `beforeRecord` to delay a request before it is
  recorded (it reaches the platform late).
- Updated dependencies [ecbbf06]
- Updated dependencies [882f768]
- Updated dependencies [2af6166]
- Updated dependencies [c7d4d13]
- Updated dependencies [fc338f1]
- Updated dependencies [9dcdf1f]
  - @capybara-hq/kernel@0.1.0-rc.163
  - @capybara-hq/plugin-sdk@0.1.0-rc.114
  - @capybara-hq/plugin-tools@0.1.0-rc.43

## 0.1.0-rc.68

### Patch Changes

- 2fc094d: The fake npm registry, marketplace and git servers count the TCP connections they accepted
  (`sockets`).
- 4521fbc: Add a fixed-rate heavy stream and a stall recorder with gap attribution to the isolation load harness.
- Updated dependencies [8356979]
- Updated dependencies [e3ba62c]
- Updated dependencies [6db68f8]
- Updated dependencies [2fc094d]
- Updated dependencies [4521fbc]
- Updated dependencies [90f82aa]
- Updated dependencies [8e1a71c]
- Updated dependencies [5da1262]
  - @capybara-hq/kernel@0.1.0-rc.162
  - @capybara-hq/plugin-sdk@0.1.0-rc.113
  - @capybara-hq/plugin-tools@0.1.0-rc.42

## 0.1.0-rc.67

### Patch Changes

- d8f2200: Prewarm isolated serving lanes from recent demand and stage eligible replacements before local cutover. Exercise warm cutover and revocation during isolated load tests.
- 7a02d13: Add a split MCP upstream experiment and per-call, scheduler, Redis, and PostgreSQL diagnostics to the isolation load harness.
- 6cf3b59: Run each isolation-load kernel replica and the fake upstreams in separate processes. Report phase CPU, event-loop delay and fairness per replica.
- 7bb4bb4: Dual-replica kernels report unscoped org queries to the test file when `CAPYBARA_TEST_UNSCOPED_REPORT_DIR` is set (the repository's test setup sets it), so the unscoped-query guard covers queries made in replica processes.
- Updated dependencies [a3d3271]
- Updated dependencies [b898a59]
- Updated dependencies [1a3a9f9]
- Updated dependencies [237d30a]
- Updated dependencies [d8f2200]
- Updated dependencies [31192e0]
- Updated dependencies [67799a4]
- Updated dependencies [b7dcdce]
  - @capybara-hq/kernel@0.1.0-rc.160
  - @capybara-hq/plugin-sdk@0.1.0-rc.111
  - @capybara-hq/plugin-tools@0.1.0-rc.41

## 0.1.0-rc.66

### Patch Changes

- 9175109: Report the isolated fair queue stage timings, principal cap and control comparison in the isolation load harness.
- 3dc35f0: Add single-response extension codecs and preserve invocation deadlines across isolated lane admission and dispatch. Export the brokered push, trigger visibility, context, and usage counter types, and exercise asynchronous push coverage in conformance tests.
- Updated dependencies [e00581b]
- Updated dependencies [0f826de]
- Updated dependencies [d67284f]
- Updated dependencies [9175109]
- Updated dependencies [78b2c0f]
- Updated dependencies [ecd02de]
- Updated dependencies [a312fd7]
- Updated dependencies [2fd034f]
- Updated dependencies [21574c4]
- Updated dependencies [621b494]
- Updated dependencies [3dc35f0]
  - @capybara-hq/kernel@0.1.0-rc.159
  - @capybara-hq/plugin-sdk@0.1.0-rc.110
  - @capybara-hq/plugin-tools@0.1.0-rc.40

## 0.1.0-rc.65

### Patch Changes

- a5fa5ac: Add the opt-in counter usage reporting contract and an organization-scoped report for super admins. Extension counters are reported separately from platform billing totals.
  
  Add fixtures for counter reporting and trusted placement. Plugin checks now recognize that reporting receives the organization’s effective configuration.
- Updated dependencies [7f8bbed]
- Updated dependencies [df0c3e6]
- Updated dependencies [067c0e1]
- Updated dependencies [aee736c]
- Updated dependencies [7fa911a]
- Updated dependencies [c3eb2bb]
- Updated dependencies [c9b9cc6]
- Updated dependencies [a0a0f91]
- Updated dependencies [92c2cb0]
- Updated dependencies [a5fa5ac]
- Updated dependencies [92c2cb0]
  - @capybara-hq/kernel@0.1.0-rc.158
  - @capybara-hq/plugin-sdk@0.1.0-rc.109
  - @capybara-hq/plugin-tools@0.1.0-rc.39

## 0.1.0-rc.64

### Patch Changes

- a2143a1: Let tests pause the fake OAuth server before processing a refresh grant to coordinate concurrent calls.
- 94b12c3: Report undeclared use of extension key-value storage, locks, pub/sub, queues, and the outbox during
  plugin checks. Declare the capabilities used by the scripted model and shared test fixtures.
- 9ef99b2: `truncateTables` keeps the revision grants (and so the extension installs) when the truncation
  reaches `accounts`, directly or through the cascade: their approver is nulled as a DELETE would.
  `withFixturePurposes` reaches fields behind `.prefault()` and keeps a config object's metadata.
- 9ade029: `withFixturePurposes` and `FIXTURE_PURPOSES_SOURCE` are also exported from
  `@capybara-hq/testing/fixture-purposes`, a subpath without imports, so a plugin package builder
  can use them without loading the kernel through the package index.
- Updated dependencies [e1db28e]
- Updated dependencies [9ade029]
- Updated dependencies [644f9ce]
- Updated dependencies [0dc0391]
- Updated dependencies [5b291ed]
- Updated dependencies [a2e558c]
- Updated dependencies [9645d32]
- Updated dependencies [de0b410]
- Updated dependencies [9ef99b2]
- Updated dependencies [f88be7d]
- Updated dependencies [07dbc11]
- Updated dependencies [15fff5c]
- Updated dependencies [de5c36c]
- Updated dependencies [c1ae450]
- Updated dependencies [85af07b]
- Updated dependencies [93f0e45]
- Updated dependencies [10d5989]
- Updated dependencies [9ade029]
- Updated dependencies [94b12c3]
- Updated dependencies [9645d32]
- Updated dependencies [c2b89ae]
- Updated dependencies [ba78f0b]
- Updated dependencies [06a3507]
- Updated dependencies [34a2385]
- Updated dependencies [f88be7d]
  - @capybara-hq/kernel@0.1.0-rc.153
  - @capybara-hq/plugin-tools@0.1.0-rc.37
  - @capybara-hq/plugin-sdk@0.1.0-rc.107

## 0.1.0-rc.63

### Patch Changes

- cf260ab: Docker Compose runs split database roles with row level security enforced by default
  (`CAPYBARA_DB__MODE=split`, `CAPYBARA_DB__RLS=enforce`; closes #1175). The quickstart's `.env`
  gains three generated passwords (`CAPYBARA_DB_OWNER_PASSWORD`, `CAPYBARA_DB_RUNTIME_PASSWORD`,
  `CAPYBARA_DB_PROVISIONER_PASSWORD`) and needs no other step. The `db-roles` service is no longer a
  profile: it runs `db-roles.sql` on every `up`, before `init`, and closes the bundled cluster's
  `postgres` database to PUBLIC. The kernel roles serve as `capybara_runtime`; `init` migrates as
  `capybara_owner` and gets the provisioner URL and the bundled superuser for the conversion, the
  worker gets the provisioner URL, `api` and `gateway` neither. An existing single-login Compose
  volume converts on its next `up` once the three passwords are in `.env`. `db-roles.sql` reruns
  keep the effect relay's grants on handoff tables the provisioner owns (and on their schemas), for
  disabled extensions too, and reach the PostgreSQL version check on PostgreSQL 14.
  `@capybara-hq/testing` ships that `db-roles.sql`.
- Updated dependencies [2517f96]
- Updated dependencies [8b436c3]
- Updated dependencies [31fc65b]
- Updated dependencies [9be6b61]
- Updated dependencies [cd5154d]
- Updated dependencies [b885a3a]
  - @capybara-hq/kernel@0.1.0-rc.152
  - @capybara-hq/plugin-sdk@0.1.0-rc.106
  - @capybara-hq/plugin-tools@0.1.0-rc.36

## 0.1.0-rc.62

### Minor Changes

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

### Patch Changes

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
- 794c5fb: `prepareRlsTestDb` provisions each registered extension's login through the worker's reconcile
  path (`ExtensionDbLoginReconciler`, as init's pass runs it) with the test database's own
  non-superuser provisioner, so the enforce suites and the plugins' two-org enforce tests run on
  logins made exactly as in production: the reconcile seals the first password, provisions the
  login, its schema and the provisioner-owned handoff table, records them and audits the login. The
  reconciles take their lock in database 0 of the run's shared Valkey (one container per worker
  process when sharing is off), never in a test kernel's Redis.
- Updated dependencies [36e7bb4]
- Updated dependencies [58b6c8f]
- Updated dependencies [86da5a5]
- Updated dependencies [b4539d0]
- Updated dependencies [f1aa334]
- Updated dependencies [04c2143]
- Updated dependencies [5eff441]
  - @capybara-hq/kernel@0.1.0-rc.151
  - @capybara-hq/plugin-tools@0.1.0-rc.36

## 0.1.0-rc.61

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

### Patch Changes

- 97c0c0b: Bootstrap review and approval (extension permission model, shadow mode). `capybara bootstrap review [--print-review]` shows the permission review of every bootstrap pin and config-declared extension with its batch hash, and `capybara bootstrap approve --review-hash <hash>` exchanges the hash for the revision grants in one transaction, refusing a stale hash. A matching `bootstrap.approvedReviews` preseed (the hash binds each revision's previous approval on this deployment, so a published hash matches fresh installs; others recompute it) is applied by `bootstrap approve` and at start, audited as operator (config). The start logs a missing required approval with the hash and the command, without refusing. An extra-manifest npm pin, such as Google sign-in, runs in process under an explicit server full-access grant of its exact revision (#1371). `extensionPermissions.autoApprove` now grants with source `auto` and a startup banner. **Breaking for misconfigured deployments:** the setting is refused in the official images and with `NODE_ENV=production`, so such a deployment with `autoApprove: true` no longer starts (its configuration does not load). Fix: remove `extensionPermissions.autoApprove` (or `CAPYBARA_EXTENSION_PERMISSIONS__AUTO_APPROVE`) and approve the bootstrap batch with `capybara bootstrap approve --review-hash <hash>` from `capybara bootstrap review`. The testing package adds `grantPackageRevision` and `approveBootstrapReview`.
- Updated dependencies [97c0c0b]
- Updated dependencies [eb0be64]
- Updated dependencies [b8ff1ca]
- Updated dependencies [6ac99b7]
- Updated dependencies [df905ac]
- Updated dependencies [c42dfe2]
- Updated dependencies [8512d2c]
- Updated dependencies [e20fb64]
- Updated dependencies [ef971e9]
- Updated dependencies [c598596]
- Updated dependencies [96f5648]
- Updated dependencies [21edf63]
- Updated dependencies [7fc41c1]
- Updated dependencies [1c11032]
  - @capybara-hq/kernel@0.1.0-rc.147
  - @capybara-hq/plugin-sdk@0.1.0-rc.104
  - @capybara-hq/plugin-tools@0.1.0-rc.34

## 0.1.0-rc.60

### Patch Changes

- 8729ba1: Remove the unused configuration and secret-store extension points and direct provider lookup from the extension context. The kernel consumes extension points through its service APIs. Manifest dependencies control lifecycle ordering.
- c0d0711: The isolation-load harness runs its sibling-replica revocation check on the grant epoch: it drops
  the sibling's hints and periodic revalidation, checks that the org switch-off advanced the epoch,
  waits for a `refused` call and reports the epoch. Its Engine guard process gets the repository
  tsconfig (it failed to start without it), and `CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1` makes its
  self-test fail instead of skipping without the isolation profile.
- 099cbcb: `startFakeModelServer` SSE responses take `intervalMs` to write one event per interval (a token
  rate). `startPostgresContainer` takes `socketDir` to bind the server's Unix socket directory to the
  host. Three fake extensions, `isolation-load-model`, `isolation-load-channel` and
  `isolation-load-connector`, carry the workloads of the isolation-load harness
  (`src/isolation-load`, run from a core checkout with `pnpm --filter @capybara-hq/testing
  isolation-load`).
- Updated dependencies [8729ba1]
- Updated dependencies [7a2ee68]
- Updated dependencies [be0cffe]
- Updated dependencies [4fc9a2f]
- Updated dependencies [96215d3]
- Updated dependencies [6b86813]
- Updated dependencies [7df9ba8]
- Updated dependencies [5277601]
- Updated dependencies [79e815a]
- Updated dependencies [02187bb]
  - @capybara-hq/plugin-sdk@0.1.0-rc.102
  - @capybara-hq/kernel@0.1.0-rc.144
  - @capybara-hq/plugin-tools@0.1.0-rc.32

## 0.1.0-rc.59

### Patch Changes

- b006b70: Add `enableOrgExtension(req, orgId, name)` for enabling a loaded extension in a test org through the normal org admin switch.
- Updated dependencies [ccc541e]
- Updated dependencies [a76c916]
- Updated dependencies [d725c0c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.101
  - @capybara-hq/kernel@0.1.0-rc.140
  - @capybara-hq/plugin-tools@0.1.0-rc.30

## 0.1.0-rc.58

### Patch Changes

- f02131b: Provision the kernel's durable handoff table and grants for registered extensions in disposable RLS test databases.
- b17fcaa: Run third-party extensions through a supervised Linux host with dedicated PostgreSQL sessions and bounded private RPC. Trusted bootstrap and verified official marketplace extensions continue to run in the kernel process.
- Updated dependencies [9d4532c]
- Updated dependencies [73a342b]
- Updated dependencies [d74f31e]
- Updated dependencies [f02131b]
- Updated dependencies [41149bb]
- Updated dependencies [b17fcaa]
  - @capybara-hq/kernel@0.1.0-rc.138
  - @capybara-hq/plugin-tools@0.1.0-rc.30

## 0.1.0-rc.57

### Patch Changes

- 1566239: Seed connector fixture enablement using organization component switches.
- Updated dependencies [8d7a4ae]
- Updated dependencies [c859550]
- Updated dependencies [a82166d]
  - @capybara-hq/kernel@0.1.0-rc.137
  - @capybara-hq/plugin-tools@0.1.0-rc.30

## 0.1.0-rc.56

### Minor Changes

- 27fcc44: Add the `fake-conversation-target` fixture extension (in `FAKE_EXTENSIONS`): an echo
  `conversation-target@1` provider with its probe (`fakeTargetCalls`, `setFakeTargetDevices`,
  `setFakeTargetFail`, `setFakeTargetOnCall`, `fakeTargetConversations`).

### Patch Changes

- Updated dependencies [5a1a152]
- Updated dependencies [32508f2]
- Updated dependencies [27fcc44]
- Updated dependencies [27fcc44]
  - @capybara-hq/plugin-sdk@0.1.0-rc.100
  - @capybara-hq/plugin-tools@0.1.0-rc.30
  - @capybara-hq/kernel@0.1.0-rc.136

## 0.1.0-rc.55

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
- Updated dependencies [2b7245e]
- Updated dependencies [838306d]
- Updated dependencies [de8ff1c]
  - @capybara-hq/kernel@0.1.0-rc.135
  - @capybara-hq/plugin-tools@0.1.0-rc.29

## 0.1.0-rc.54

### Minor Changes

- 31980aa: Add the host device service fakes for kernel and plugin tests: `fakeHostServiceHandler` (a
  `FakeDialInMachine` request handler that answers the service ops like `capybara-device`, host
  services included), `setFakeHostConsent` (the machine owner's consent, bound to a files digest)
  and `fakeHostServiceRunning`.

### Patch Changes

- 5bb1128: Exercise kernel row-level security in disposable integration databases through the split database
  identities and bind org scope at the application entry points covered by the enforced tests.
  
  Determine split-role migration ownership from the kernel schema in the current database. Before
  the schema exists, the migration preflight admits a login with database-level `CREATE`, even if
  another database on the cluster already uses `capybara_owner`. Once a split-role schema exists,
  the migration login must own it.
- Updated dependencies [5b81d4c]
- Updated dependencies [354c5f2]
- Updated dependencies [31980aa]
- Updated dependencies [f89ed4f]
- Updated dependencies [84ae525]
- Updated dependencies [5bb1128]
- Updated dependencies [dbfb9a7]
- Updated dependencies [81644ba]
- Updated dependencies [b57c7dd]
  - @capybara-hq/kernel@0.1.0-rc.133
  - @capybara-hq/plugin-sdk@0.1.0-rc.98
  - @capybara-hq/plugin-tools@0.1.0-rc.29

## 0.1.0-rc.53

### Patch Changes

- 279c500: Scope identity and catalog queries at verified tenant boundaries and explicitly mark
  deployment-wide operations. Remove the integration scope exceptions covered by the fixes and
  make direct configuration test calls use their expected tenant or platform scope.
- f03ceab: Scope automation, directory, channel and device work to its owning organization. Warn when an
  old maintenance job has no remaining owner, and remove the verified integration scope exceptions.
- 0768c21: Use verified organization scopes for public shares, OAuth callbacks, extension routes and push
  fanout. Read deployment health in platform scope and tighten the integration scope ratchet.
- 3179f31: Resolve the org for queued usage and maintenance work from persisted records. Scope orphan repair
  and direct runtime test fixtures to their verified orgs, and remove the integration scope
  exceptions covered by these changes.
- Updated dependencies [5770323]
- Updated dependencies [5770323]
- Updated dependencies [d9d7935]
- Updated dependencies [cacb766]
- Updated dependencies [88a420d]
- Updated dependencies [816eb71]
- Updated dependencies [279c500]
- Updated dependencies [a486928]
- Updated dependencies [f03ceab]
- Updated dependencies [0768c21]
- Updated dependencies [3179f31]
- Updated dependencies [e01f219]
  - @capybara-hq/kernel@0.1.0-rc.124
  - @capybara-hq/plugin-sdk@0.1.0-rc.97
  - @capybara-hq/plugin-tools@0.1.0-rc.28

## 0.1.0-rc.52

### Patch Changes

- 6e3f0ce: Check scope on org-owned queries in kernel integration tests. Scope session membership reads, personal tokens, org creation and selection, invitation acceptance and deployment config loading explicitly.
  
  Limit deferred queries to their observed test files, prevent additions to the temporary baseline, and report unused entries after the full main run.
  
  Carry the org scope through run, title, prompt suggestion and channel delivery jobs, background wake events, and catalog scope sync.
- d4253c8: Sweep eligible file blobs without a backfill marker, keep current share references fenced, and
  remove pre-release file, share, attachment, and org extension config compatibility.
  
  Remove the integration scope exception for the retired share cleanup handler.
- Updated dependencies [84628a3]
- Updated dependencies [1d72888]
- Updated dependencies [6e3f0ce]
- Updated dependencies [b2abd56]
- Updated dependencies [d4253c8]
- Updated dependencies [daad799]
- Updated dependencies [be24e4e]
  - @capybara-hq/kernel@0.1.0-rc.122
  - @capybara-hq/plugin-sdk@0.1.0-rc.96
  - @capybara-hq/plugin-tools@0.1.0-rc.28

## 0.1.0-rc.51

### Patch Changes

- a8604f0: Support `ctx.ui.query` for `platform.page` contributions (`POST /api/v1/admin/ui/query/:plugin/:id`) with `UiPlatformQueryArgs`.
- Updated dependencies [a32cd64]
- Updated dependencies [8f54d57]
- Updated dependencies [67a4c60]
- Updated dependencies [216d868]
- Updated dependencies [9480909]
- Updated dependencies [a8604f0]
  - @capybara-hq/kernel@0.1.0-rc.117
  - @capybara-hq/plugin-sdk@0.1.0-rc.92
  - @capybara-hq/plugin-tools@0.1.0-rc.28

## 0.1.0-rc.50

### Patch Changes

- acfb3c5: Raise the dual-replica harness PostgreSQL connect timeout to 30 s so replicas do not fail to start on loaded CI runners.
- Updated dependencies [b41536f]
- Updated dependencies [7651f27]
- Updated dependencies [3b6a67c]
- Updated dependencies [c94a643]
- Updated dependencies [87a51b6]
- Updated dependencies [40cf427]
- Updated dependencies [4ee14be]
- Updated dependencies [ecfef5f]
- Updated dependencies [9ed473c]
- Updated dependencies [3702282]
- Updated dependencies [901b2ed]
- Updated dependencies [588cfd2]
  - @capybara-hq/kernel@0.1.0-rc.116
  - @capybara-hq/plugin-sdk@0.1.0-rc.91
  - @capybara-hq/plugin-tools@0.1.0-rc.28

## 0.1.0-rc.49

### Patch Changes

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
- Updated dependencies [14e987a]
- Updated dependencies [0a86a3c]
- Updated dependencies [f1a8d71]
  - @capybara-hq/kernel@0.1.0-rc.109
  - @capybara-hq/plugin-sdk@0.1.0-rc.87
  - @capybara-hq/plugin-tools@0.1.0-rc.28

## 0.1.0-rc.48

### Patch Changes

- ca30a43: Component queries for plugin pages: `POST /api/v1/orgs/:orgId/ui/query/:plugin/:id` runs a
  component's `ctx.ui.query` handler (params ≤ 16 KB, result ≤ 1 MB, 10 s timeout); component
  actions take payloads up to 64 KB and may name queries to refetch; `ctx.ui.invalidate` carries
  `queries: true`. The `fake-client-page` test fixture; `perm-ui` checks `ctx.ui.query` ids.
  
  Plugin pages in the primary navigation: the org setting `navigation.pluginPages` (per contribution
  key the section `primary` or `more`; at most 3 primary, else 400 `org_settings.nav_primary_limit`)
  through `PATCH /orgs/:orgId/settings` and the Platform operation `org-settings.update`; the
  contributions list names an `org.page` component's `nav` suggestion.
- Updated dependencies [d3e9ad6]
- Updated dependencies [5aaf693]
- Updated dependencies [efaf3e7]
- Updated dependencies [ca30a43]
- Updated dependencies [6332845]
- Updated dependencies [48e8860]
- Updated dependencies [a5b4a02]
  - @capybara-hq/kernel@0.1.0-rc.107
  - @capybara-hq/plugin-sdk@0.1.0-rc.86
  - @capybara-hq/plugin-tools@0.1.0-rc.27

## 0.1.0-rc.47

### Patch Changes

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
- Updated dependencies [5937a95]
- Updated dependencies [92469e2]
- Updated dependencies [995fd1d]
- Updated dependencies [72d4c06]
- Updated dependencies [5e7c6bb]
  - @capybara-hq/kernel@0.1.0-rc.106
  - @capybara-hq/plugin-tools@0.1.0-rc.26
  - @capybara-hq/plugin-sdk@0.1.0-rc.85

## 0.1.0-rc.46

### Patch Changes

- 0948b05: The model conformance suite checks the cache contract (#974): a `declares a valid cache` case
  (`validateModelCache`, exported as `checkCacheDeclaration`; it also fails when `expect.caching` is
  true but the model declares no cache or `mechanism: "none"`), a `cache ttl options` case that sends
  a caching request with its own prefix once per declared `ttlOptions` entry with `cacheTtl` set, so
  each writes, and checks that reported `cacheWriteByTtl` holds only that ttl (exported as
  `checkCacheWriteTiers`), and the `usage` case checks `cacheWriteByTtl` with
  `validateCacheWriteByTtl`.
- e11129c: Declare prompt caches per model (#974). `ModelInfo.cache` (`ModelCacheInfo`: `mechanism` explicit /
  implicit / none, `ttlOptions` in seconds, `defaultTtl` (required when `ttlOptions` is non-empty),
  `ttlIsMinimum`, `refreshOnHit`, `ttlClock`,
  `minTokens`, `guaranteed`; absent = none; checked by `validateModelCache`) replaces
  `capabilities.caching`, which is removed. `ModelRequest.cacheTtl` asks for one of the model's
  `ttlOptions`; `ModelUsage.cacheWriteByTtl` (`CacheWriteByTtl[]`, summing to `cacheWriteTokens`;
  `validateCacheWriteByTtl`) reports cache writes per lifetime tier. model-fake and the test fixtures
  no longer declare `capabilities.caching`.
- Updated dependencies [d05a120]
- Updated dependencies [b363b71]
- Updated dependencies [252bdfa]
- Updated dependencies [e11129c]
- Updated dependencies [6bab73b]
- Updated dependencies [f2e3e9b]
- Updated dependencies [6c9f1d6]
- Updated dependencies [2fbe6d2]
  - @capybara-hq/kernel@0.1.0-rc.105
  - @capybara-hq/plugin-sdk@0.1.0-rc.84
  - @capybara-hq/plugin-tools@0.1.0-rc.25

## 0.1.0-rc.45

### Patch Changes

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
- Updated dependencies [7238964]
- Updated dependencies [18cce4b]
- Updated dependencies [4ccde8f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.83
  - @capybara-hq/kernel@0.1.0-rc.100
  - @capybara-hq/plugin-tools@0.1.0-rc.25

## 0.1.0-rc.44

### Patch Changes

- ba80ae7: Conversation process blocks, kernel side: `ToolInfo` gains `icon` (the step kind the web draws
  on the process rail); a tool result's card records its `placement` and Markdown `text`; channel
  connections gain `process_display` (`detailed`, `brief`, `off`; migration 0185), and a run shows
  in IM as one progress card edited in place (narration on its status line, the answer and blocking
  cards as new messages, handoffs merged after the answer), or as text edited in place on a channel
  that does not declare `features.progress`; a channel without edits gets a start message and
  throttled milestones (none in `brief`). A run that finishes with no answer after its last
  narration sends that narration as its answer. The fake-im fixture declares `features.progress`.
- ace1b2b: Streaming tool input (spec 2026-11-26): the kernel forwards a provider's `tool_call_start` /
  `tool_call_delta` as display-only `tool_start` / `tool_input` stream deltas and keeps them in the live
  draft (`tools`, capped at 512 KiB per step); every stream event re-arms the idle watchdog, so a long
  tool call no longer times out. For a builtin `Write` over a file the conversation already read
  unchanged, the kernel reads a display-only base (`tool_base`) through a new `write_base` kernel read
  that never wakes a device. Tool info returns each tool's `inputView`. `@capybara-hq/testing` gains
  `checkToolStream` in the model conformance suite; model-fake streams every tool call's input and adds
  the `streamtool:<ms>:<name>:<json>` directive.
- Updated dependencies [fbb7a13]
- Updated dependencies [ba80ae7]
- Updated dependencies [ace1b2b]
- Updated dependencies [9105e1e]
  - @capybara-hq/plugin-sdk@0.1.0-rc.81
  - @capybara-hq/kernel@0.1.0-rc.98
  - @capybara-hq/plugin-tools@0.1.0-rc.25

## 0.1.0-rc.43

### Patch Changes

- 086129e: Login sources (which `identity-source@1` extensions the login page offers, in which order, and
  their trusted tenants) are a deployment setting read from PG (`LoginSourcesService`), no longer
  the startup keys `auth.loginSources` / `auth.trustedIdentitySources`, which are removed. The
  testing package adds `seedLoginSources(db, entries)`.
- Updated dependencies [7c691af]
- Updated dependencies [f10820e]
- Updated dependencies [70d42b5]
- Updated dependencies [086129e]
- Updated dependencies [6984d37]
- Updated dependencies [7d032f0]
- Updated dependencies [e0a320f]
  - @capybara-hq/kernel@0.1.0-rc.94
  - @capybara-hq/plugin-sdk@0.1.0-rc.77
  - @capybara-hq/plugin-tools@0.1.0-rc.25

## 0.1.0-rc.42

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
- Updated dependencies [de210cf]
- Updated dependencies [016a74a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.75
  - @capybara-hq/kernel@0.1.0-rc.92
  - @capybara-hq/plugin-tools@0.1.0-rc.25

## 0.1.0-rc.41

### Patch Changes

- c9a563b: Device services are namespaced per extension (core#817): a device provider now receives every service
  by its id `<extension>.<name>` (`DEVICE_SERVICE_ID_RE`, `deviceServiceId`) in `ensureService`,
  `stopService`, `serviceStatus`, `serviceRequest` and `openStream`, never by the extension's bare name,
  so two extensions declaring the same service name never start, stop or reach each other's process.
  `ctx.deviceAccess` keeps the extension's own names and maps statuses back. `capybara-device` accepts
  service ids only (a machine on an older version refuses them: update it with the deployment), and the
  device service conformance starts `conformance.echo`.
- 5a8031d: Dial-in stream data can travel as binary WebSocket messages. A machine's hello offers `transport.binaryStreamData` and the kernel's `ready` agrees; from then on both sides send `stream-data` as one binary message (`encodeDialInStreamData`: tag, stream id, the raw bytes) instead of base64 inside JSON, which cuts a quarter of the bytes of every device stream (the browser live view). `capybara-device` offers it; a machine that does not offer it stays on JSON, and a `capybara-device` whose offer an older kernel refuses (4400 before `ready`) reconnects without it, so the device and the deployment can be upgraded in either order. `FakeDialInMachine` takes `binaryStreamData` to test both.
- Updated dependencies [c245a0d]
- Updated dependencies [dd481a3]
- Updated dependencies [e2ca2ff]
- Updated dependencies [c9a563b]
- Updated dependencies [c9a563b]
- Updated dependencies [5a8031d]
- Updated dependencies [cde43c3]
- Updated dependencies [7a178bf]
  - @capybara-hq/kernel@0.1.0-rc.90
  - @capybara-hq/plugin-sdk@0.1.0-rc.72
  - @capybara-hq/plugin-tools@0.1.0-rc.25

## 0.1.0-rc.40

### Patch Changes

- fc95455: `runDeviceServiceConformance(fixture)` checks a device provider's services against one running
  instance, with every `ifRunning` ensure sending the name-only spec the kernel sends
  (`{ name, runtime: "node", entry: "", args: [], files: {} }`): an `ifRunning` ensure of a stopped
  service starts nothing and answers `stopped` with an absolute, stable `stateDir` (and `codeDir`
  when reported); a normal ensure starts once; an `ifRunning` ensure keeps a running one running;
  the service runs `<codeDir ?? stateDir>/<entry>` (its echo service, `DEVICE_SERVICE_ECHO_SCRIPT`,
  answers `DEVICE_SERVICE_ARGV_PROBE` with its `process.argv[1]`); requests round-trip; `stopService`
  stops it. Every provider with services must pass it.
- 6ab55eb: Dial-in device streams: `ctx.dialIn.openStream` opens a credit-controlled byte stream to a machine
  straight over its socket on the gateway replica holding it (`stream-open` / `stream-data` /
  `stream-credit` / `stream-close`, never through Redis or PG); another replica throws
  `DialInStreamElsewhereError`. The holder records its internal address under
  `capk:device-holder-addr:<deviceId>` next to its lease (new config `gateway.internalUrl`, default
  `http://<hostname>:<http.port>`). `FakeDialInMachine.onStream` serves streams in tests.
- Updated dependencies [bace32a]
- Updated dependencies [1969e4a]
- Updated dependencies [612b262]
- Updated dependencies [a66a83a]
- Updated dependencies [bac42c3]
- Updated dependencies [2a552bc]
- Updated dependencies [cee3e9a]
- Updated dependencies [b6acad0]
- Updated dependencies [2fa4887]
- Updated dependencies [6ab55eb]
- Updated dependencies [6034178]
- Updated dependencies [9e2dd23]
  - @capybara-hq/kernel@0.1.0-rc.86
  - @capybara-hq/plugin-tools@0.1.0-rc.24
  - @capybara-hq/plugin-sdk@0.1.0-rc.70

## 0.1.0-rc.39

### Patch Changes

- d5aa819: Editing a template connector's endpoint now treats a change to any editable field but `headers` as
  a new destination (not only `url`): OAuth tokens and members' own credentials are cleared, and so is
  an OAuth client registered there (`dcr`) or whose endpoints MCP discovery found at the old url (the
  connector turns `needs_config` until an org admin saves the client again). A manual client with
  fixed endpoints and the org's static credential stay. The `connector.updated` audit names what was
  cleared (`credentialsCleared`). Connecting a connector without its OAuth client now says that an
  organization admin must configure it. The fake connector fixture's endpoint takes an optional
  `apiUrl`.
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
- Updated dependencies [d5aa819]
- Updated dependencies [caf9873]
- Updated dependencies [aa5b99c]
- Updated dependencies [02f1b38]
- Updated dependencies [cd792a5]
- Updated dependencies [ff6aeb8]
- Updated dependencies [33d0490]
  - @capybara-hq/kernel@0.1.0-rc.85
  - @capybara-hq/plugin-tools@0.1.0-rc.23

## 0.1.0-rc.38

### Patch Changes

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
- Updated dependencies [ff74e46]
- Updated dependencies [c0dc748]
- Updated dependencies [8bdbb9b]
- Updated dependencies [c55f359]
- Updated dependencies [1ae08aa]
- Updated dependencies [59d3bda]
- Updated dependencies [5d3e31b]
- Updated dependencies [03fa6f6]
- Updated dependencies [94ed9ef]
- Updated dependencies [2c45b54]
  - @capybara-hq/kernel@0.1.0-rc.78
  - @capybara-hq/plugin-sdk@0.1.0-rc.64
  - @capybara-hq/plugin-tools@0.1.0-rc.23

## 0.1.0-rc.37

### Patch Changes

- 48a5633: The sandbox permission conformance harness waits for killed processes to end after a cancel or a
  timeout (polling `inspect.alive`, failing with the survivors after 10 s) instead of checking once
  right after the operation returned: a kill is asynchronous, and a killed descendant may still be
  delivered its signal or wait for its reaper.
- Updated dependencies [a448d91]
- Updated dependencies [a284fac]
- Updated dependencies [d837927]
- Updated dependencies [6aa42a6]
- Updated dependencies [f99d11c]
  - @capybara-hq/kernel@0.1.0-rc.74
  - @capybara-hq/plugin-sdk@0.1.0-rc.59
  - @capybara-hq/plugin-tools@0.1.0-rc.21

## 0.1.0-rc.36

### Patch Changes

- 6ce2186: Linux conformance sibling outside the workspace reach
- Updated dependencies [5d2b9f3]
- Updated dependencies [87ddef5]
- Updated dependencies [271d6d9]
  - @capybara-hq/plugin-sdk@0.1.0-rc.57
  - @capybara-hq/kernel@0.1.0-rc.73
  - @capybara-hq/plugin-tools@0.1.0-rc.20

## 0.1.0-rc.35

### Minor Changes

- 12b1abf: A fake dial-in machine for kernel tests: `FakeDialInMachine` (with `FakeDialInMachineOptions`),
  `signInFakeMachine` and `FAKE_DIAL_IN_PROTOCOL`.

### Patch Changes

- c69c0f0: The device protocol frames (`parseDeviceFrame`, `DeviceFrame`, `DeviceHello`, ...) move from the
  package root to the subpath `@capybara-hq/plugin-sdk/device-protocol`. The `list` / `scan` bounds
  of the `device-provider@1` contract stay at the root: `MAX_DEVICE_LIST_ENTRIES` now lives with the
  scan bounds in the device-provider module (one definition, which the protocol subpath imports), so
  providers built against the previous SDK still load.
- Updated dependencies [f761d8f]
- Updated dependencies [d1d0861]
- Updated dependencies [c69c0f0]
- Updated dependencies [6265634]
- Updated dependencies [76b2320]
- Updated dependencies [b449aa8]
- Updated dependencies [5bef1fd]
- Updated dependencies [b8588c5]
- Updated dependencies [ee9ae2a]
  - @capybara-hq/plugin-sdk@0.1.0-rc.54
  - @capybara-hq/kernel@0.1.0-rc.69
  - @capybara-hq/plugin-tools@0.1.0-rc.20

## 0.1.0-rc.34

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
  - @capybara-hq/kernel@0.1.0-rc.68
  - @capybara-hq/plugin-sdk@0.1.0-rc.52
  - @capybara-hq/plugin-tools@0.1.0-rc.20

## 0.1.0-rc.33

### Minor Changes

- f4c2ae8: Rename the `sandbox@2` extension point to `device-provider@1`, a multi-provider point: several
  device providers can be loaded side by side. `SANDBOX_EXTENSION_POINT` becomes
  `DEVICE_PROVIDER_EXTENSION_POINT` and `SandboxProvider` becomes `DeviceProvider`. The
  `sandbox-docker` bootstrap pin is removed.
- 78fe943: An operation scope's filesystem is now `{ kind: "scoped", projectRoot, writeRoots }`: the scope
  names the project root (null in free mode) and the roots the operation may write, and no longer
  carries read roots; what a sandboxed operation may read is the device provider's rule. The scope
  parser refuses a `readRoots` key. Device protocol goes to 5 (`DEVICE_PROTOCOL_VERSION`), and a
  protocol 4 program is refused with 426 ("Update capybara-device"). `capybara-device` derives its
  read roots from the write roots, the project root (the workspace in free mode) and its skills root;
  an approved read outside the project is not conveyed to a local device for now. The permission
  conformance suite sends the fixture root as the project root.

### Patch Changes

- Updated dependencies [718eb52]
- Updated dependencies [c49d70e]
- Updated dependencies [f4c2ae8]
- Updated dependencies [42e4ae0]
- Updated dependencies [78fe943]
- Updated dependencies [2c28141]
  - @capybara-hq/plugin-sdk@0.1.0-rc.51
  - @capybara-hq/kernel@0.1.0-rc.67
  - @capybara-hq/plugin-tools@0.1.0-rc.20

## 0.1.0-rc.32

### Patch Changes

- e612c53: startFakeOAuthServer: OIDC mode (ID tokens, JWKS, queued claims, tampering) and refreshTokenOnlyWith.
- 52d631e: The fake-theme fixture gains a brand-complete theme (brand-kit): illustration, app icons, avatars.
- Updated dependencies [9c46c28]
- Updated dependencies [8ef62d6]
- Updated dependencies [19d5e1a]
- Updated dependencies [4f3c400]
- Updated dependencies [bfb0fc0]
- Updated dependencies [f32b8a2]
- Updated dependencies [151ad3d]
- Updated dependencies [ada3723]
  - @capybara-hq/kernel@0.1.0-rc.66
  - @capybara-hq/plugin-sdk@0.1.0-rc.50
  - @capybara-hq/plugin-tools@0.1.0-rc.19

## 0.1.0-rc.31

### Minor Changes

- 8416855: Apply the extra bootstrap manifest's `defaultTheme` as the platform default theme at every start while the `uiTheme` setting is still the seed (a super admin's choice is never reset); the dual-replica harness takes `bootstrap.extraManifest`.

### Patch Changes

- Updated dependencies [56af2e0]
- Updated dependencies [09a0bc5]
- Updated dependencies [b491e2a]
- Updated dependencies [24fa482]
- Updated dependencies [59e2551]
- Updated dependencies [8416855]
- Updated dependencies [13369a0]
  - @capybara-hq/kernel@0.1.0-rc.63
  - @capybara-hq/plugin-sdk@0.1.0-rc.48
  - @capybara-hq/plugin-tools@0.1.0-rc.18

## 0.1.0-rc.30

### Minor Changes

- 12a6582: Add the setup guide place `extension-deployment`: a plugin's guide on the super admin's extension
  page whose checks get the extension's platform deployment config (`SetupCheckTarget` kind
  `extension-deployment`; `SetupCheckArgs.orgId` is now `string | null`, null for this place). The
  `fake-push` fixture ships such a guide with the check `fake-push-key`. The kernel serves these guides
  and runs their checks on super admin routes (`/api/v1/admin/extensions/:name/guides…`) and the
  `extensions.platform-guides`, `extensions.platform-check-status` and `extensions.platform-check`
  Platform operations; the web shows them with live check rows on the extension's config tab.
- c2cf4bb: Add the `fake-push` fixture extension (`push-provider@1`, scripted by the token prefix) and `describePushProviderConformance`, the conformance suite for push providers.

### Patch Changes

- Updated dependencies [a007fee]
- Updated dependencies [33074e1]
- Updated dependencies [12a6582]
  - @capybara-hq/plugin-sdk@0.1.0-rc.46
  - @capybara-hq/kernel@0.1.0-rc.61
  - @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.29

### Patch Changes

- ebeedd7: The permission conformance returns a report of what it could not prove (with the fixture's
  reasons), takes `checks` for focused runs, refuses empty `parts` or `checks`, and requires the
  approval-only inputs of a provider with restricted support (`deviceEnvironment` with an
  innocent-looking planted name, `closedGranted`, `home`, and `withoutOutsideSandbox` with outside
  support). A sandboxed command's environment must hold only the minimal names, an open network needs
  a reachable public target unless `allowNoPositive` is set, its closed targets must cover every closed
  address class, and an instance boundary needs a metadata name behind its allowlist and refuses an
  ungranted name a scope asks for. The kernel answers a device's scope validation refusal with a fixed
  tool error and logs it as a kernel invariant break.
- 3c15735: The sandbox permission conformance follows approval-only profiles: every profile is sandboxed
  (Full access included), the environment network comes only with the device filesystem (the
  escalated pair, refused as invalid otherwise) and runs only with outside-sandbox support while the
  owner allows it, and new fixture inputs prove the open network (closed classes refused by resolved
  address, rebinding and fake-IP names included), closed classes behind allowlisted names, the
  minimal environment (`deviceEnvironment`), the reserved staging prefix, protected link chains
  (`home`), own-loopback connects and `SO_REUSEPORT` refused where listening is allowed, and an
  instance-boundary profile for cloud providers (`instanceNetwork`). The fixture field
  `restrictedEnvironment` is gone; `runSandboxPermissionConformance` takes `parts` to split a run.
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
- 7f7db5f: A sandboxed command no longer reaches another process's UNIX socket inside its write roots. The
  Linux broker connects a pathname UNIX socket only when the operation bound it itself (its dev and
  inode recorded at the brokered bind), so a user D-Bus, a rootless `docker.sock`, ssh-agent or tmux
  in a granted directory, or `~/.docker/run/docker.sock` under a project bound at the home, stays
  unreachable. As defence in depth the kernel's candidate builder and admission and the device's root
  check refuse a write root that is a system runtime or socket directory (`/run`, `/var/run`,
  `/private/var/run`, `/dev`, `/proc`, `/sys`, `/tmp` and `/private/tmp` themselves, known socket
  directories such as `/tmp/tmux-<uid>`): new SDK `sandboxRuntimeDirectoryOf` and
  `SANDBOX_RUNTIME_DIRECTORIES`. The permission conformance gains the `foreign-unix` check.
- Updated dependencies [bf8c74b]
- Updated dependencies [e31f31b]
- Updated dependencies [ebeedd7]
- Updated dependencies [47e2558]
- Updated dependencies [23bee16]
- Updated dependencies [9429b63]
- Updated dependencies [75d8984]
- Updated dependencies [5567108]
- Updated dependencies [0c0f51f]
- Updated dependencies [d6be3f7]
- Updated dependencies [c3752c0]
- Updated dependencies [89ae9e7]
- Updated dependencies [1efb3e1]
- Updated dependencies [da0323f]
- Updated dependencies [3e02f3d]
- Updated dependencies [3ec77c8]
- Updated dependencies [1878227]
- Updated dependencies [859d6fc]
- Updated dependencies [d855f2f]
- Updated dependencies [f5b114c]
- Updated dependencies [b9ab9eb]
- Updated dependencies [ca6929a]
- Updated dependencies [4253de0]
- Updated dependencies [df0b43c]
- Updated dependencies [89ef174]
- Updated dependencies [00742c4]
- Updated dependencies [7f7db5f]
- Updated dependencies [7f7db5f]
- Updated dependencies [1eceaf8]
- Updated dependencies [42f9a12]
  - @capybara-hq/kernel@0.1.0-rc.55
  - @capybara-hq/plugin-sdk@0.1.0-rc.39
  - @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.28

### Patch Changes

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
- 9ccd32b: The sandbox permission conformance runs on macOS as well as Linux: its shell, socket and rename
  probes use forms both systems accept (`touch -t`, the BSD `sockaddr_in` layout, `renamex_np`),
  UNIX socket types the OS lacks are reported as unsupported instead of failing, and a live
  operation whose root is swapped may refuse the moved path as well as keep writing in place. Four
  optional fixture fields state a runtime's documented differences instead of skipping checks:
  `foldedNames` (mandatory denies matched as the filesystem resolves names),
  `restrictedLoopbackListen` (no restricted listener at all), `regroupedDescendants` (a descendant
  that leaves the process group is outside the cancellation contract) and
  `endpoints.namedReach` (no hermetic way to lead the allowlisted name to the endpoint).
- Updated dependencies [1c6ca44]
- Updated dependencies [dcfc62e]
- Updated dependencies [c30ec7c]
- Updated dependencies [cbf2c8f]
- Updated dependencies [2fcd0c0]
- Updated dependencies [3cb0cf5]
- Updated dependencies [7f86c80]
- Updated dependencies [32851e9]
- Updated dependencies [a45db84]
- Updated dependencies [1d3eb12]
- Updated dependencies [3cb0cf5]
  - @capybara-hq/plugin-sdk@0.1.0-rc.36
  - @capybara-hq/kernel@0.1.0-rc.50
  - @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.27

### Minor Changes

- 057c5aa: The fake channel server records file uploads (`POST /send-file`: `sentFiles`, `duplicateFiles`, `failNext` / `delayNext` accept the path) and `fake-im` implements `sendFile` with `features.files`. The dual-replica harness stops one replica gracefully with `stopReplica(index)`.
- 708dc7c: The fake Slack, Lark and Telegram servers accept file uploads (`files` / `uploads` records, multipart `sendPhoto` / `sendDocument`, Lark `im/v1/images` and `im/v1/files`).
  
  `startFakeSlack`'s `failNext("upload", …)` and `delay("upload", …)` also reach the `POST /upload/<id>` step of the external upload flow.

### Patch Changes

- Updated dependencies [bc6def9]
- Updated dependencies [40d039f]
- Updated dependencies [45ff51f]
  - @capybara-hq/kernel@0.1.0-rc.48
  - @capybara-hq/plugin-sdk@0.1.0-rc.34
  - @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.26

### Patch Changes

- 37f0166: The model-provider conformance suite skips its two-image case for an image model that declares `maxImages` below 2.
- @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.25

### Patch Changes

- e21fe10: `model-fake` lists and answers scripted image generation models (`kind: "image_generation"`), and the model-provider conformance suite runs image cases (`expect.imageGeneration`); `@capybara-hq/testing` exports `FAKE_PNG_BASE64`.
- Updated dependencies [ee9a4b5]
- Updated dependencies [ade6e20]
- Updated dependencies [089ee76]
- Updated dependencies [2c333b9]
  - @capybara-hq/kernel@0.1.0-rc.43
  - @capybara-hq/plugin-sdk@0.1.0-rc.32
  - @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.24

### Patch Changes

- 54efba6: The restricted Linux launcher (`linux-sandbox.py` in `SANDBOX_RUNTIME_SOURCE`) makes itself
  non-dumpable (`PR_SET_DUMPABLE 0`) as its first statement, so a same-uid process outside the
  operation (another session's Full-access work, with no Yama) can no longer ptrace the launcher,
  supervisor or broker, nor read its `/proc/<pid>/mem`, `environ` or `fd`. A launcher already traced
  at that point reports restricted unavailable. The restricted command stays dumpable after its own
  execve (the broker reads its memory). The launcher digest changes, so consumers restage it.
  
  The permission conformance gains an optional fixture hook, `inspect.outside(program, args)`, that
  runs a program as the device user outside every operation; when present, the harness proves that
  the parent of a restricted command refuses `PTRACE_ATTACH`, `mem` and `environ` to it.
- 427f193: `SandboxPermissionFixture.restrictedEnvironment: "refused"` lets a provider whose policy refuses a
  restricted filesystem with the environment network (a local device ties that network to Full
  access) prove the refusal, a scope denial with nothing run, instead of the environment-network
  UNIX probe. The permission conformance also proves the mandatory write denies: a restricted
  command cannot write or create `.git/config` or git hooks (directly, by rename, hard or symbolic
  link, or in a repository it creates), a `.git` pointer file, shell startup files or editor and
  agent configuration, `.envrc` or `.npmrc` (also in case-folded and compatibility forms), the
  configuration, hooks or pointers of submodule and worktree gitdirs, a bare-repository `HEAD`, or
  move `.git` away, forge a repository inside git's subtrees, or write hook-manager files, while ordinary git work in a restricted repository keeps working; native writes
  of those paths are scope denials.
- Updated dependencies [8a84219]
- Updated dependencies [c5d2996]
- Updated dependencies [ce94b4d]
- Updated dependencies [ab911e3]
- Updated dependencies [dbac47e]
- Updated dependencies [47926ef]
- Updated dependencies [2ea4298]
- Updated dependencies [2256b24]
- Updated dependencies [124eb1f]
- Updated dependencies [a4974d5]
- Updated dependencies [09de26a]
- Updated dependencies [6429c80]
- Updated dependencies [3069b5d]
- Updated dependencies [c9fde6f]
- Updated dependencies [429e837]
- Updated dependencies [2655a98]
- Updated dependencies [cdf5abd]
- Updated dependencies [e366658]
- Updated dependencies [c94c7c4]
- Updated dependencies [22617f8]
- Updated dependencies [87886a2]
- Updated dependencies [243109f]
- Updated dependencies [587dbd0]
- Updated dependencies
- Updated dependencies [54efba6]
- Updated dependencies [9777d14]
- Updated dependencies [28ff1e5]
- Updated dependencies [b3b3173]
- Updated dependencies [8f5af77]
- Updated dependencies [37da07e]
- Updated dependencies [46c6a52]
- Updated dependencies [6454e51]
- Updated dependencies [e826cf6]
- Updated dependencies [012f74e]
- Updated dependencies [af94040]
- Updated dependencies [dd6d426]
- Updated dependencies [0f34c66]
- Updated dependencies [0cdecf3]
- Updated dependencies [a9626ee]
- Updated dependencies [d41a57f]
- Updated dependencies [fe24223]
- Updated dependencies [61ca73e]
- Updated dependencies [bcb5d96]
  - @capybara-hq/kernel@0.1.0-rc.42
  - @capybara-hq/plugin-sdk@0.1.0-rc.31
  - @capybara-hq/plugin-tools@0.1.0-rc.17

## 0.1.0-rc.23

### Patch Changes

- c7534e0: The core connector fixtures (`fake-connector`, `fake-openapi`) request through `ctx.net.fetch`
  with the call's `orgId` and no longer take an `allowInsecureLoopback` deployment config: test
  kernels set the kernel's `net.allowInsecureLoopback` instead (`testKernelConfig` and the replica
  runner do). The `net.*` config descriptions state that the switch lifts every loopback refusal and
  that an org's allowed internal https hosts must be listed in `net.noProxy` when `net.httpsProxy` is
  set.
  Their endpoint schemas accept http and https; `ctx.net` decides reachability at request time.
- Updated dependencies [c7534e0]
- Updated dependencies [23f7d29]
- Updated dependencies [b55e386]
- Updated dependencies [ac345b2]
- Updated dependencies [9d7f620]
- Updated dependencies [9c0d52e]
  - @capybara-hq/kernel@0.1.0-rc.38
  - @capybara-hq/plugin-sdk@0.1.0-rc.29
  - @capybara-hq/plugin-tools@0.1.0-rc.16

## 0.1.0-rc.22

### Patch Changes

- 38dba68: Permission conformance: `SandboxPermissionEndpoint` splits `host` into `name` (the host a scope
  allowlists, validated with `validateAllowHost`) and `address` (the numeric address raw clients and
  the pointer race connect to), and `endpoints.access` declares whether allowlisted traffic goes
  `direct` or through the operation's HTTP `proxy` (positives then use curl and Python through
  `http_proxy`, ungranted names must be refused by the proxy, and the race targets the proxy).
  Readiness waits now race the operation that should create the file, so a refused or early-ending
  operation fails at once with its error. The suite documents that other processes' `/proc/<pid>`
  cmdline is not covered (a known launcher limitation).
- Updated dependencies [7c91383]
  - @capybara-hq/plugin-sdk@0.1.0-rc.28
  - @capybara-hq/plugin-tools@0.1.0-rc.16

## 0.1.0-rc.21

### Minor Changes

- c122975: `model-provider@1` is removed before 0.1.0 (no plugin provides it): the SDK drops
  `ModelProviderV1`, `ModelInfoV1`, `ModelRequestV1`, the `@1` constant
  `MODEL_PROVIDER_EXTENSION_POINT`, the deprecated `ModelInfo.capabilities.effort` and
  `ModelRequest.effort`; `EXTENSION_POINTS["model-provider"].majors` is `[2]`, so the kernel refuses
  to load a plugin providing `@1`, and its `@1` adapter is gone. `MODEL_PROVIDER_EXTENSION_POINT_V2`
  stays the constant to provide. The conformance suite in `@capybara-hq/testing` runs only `@2`
  targets: `ConformanceTarget` no longer has `contract` (drop `contract: 2`; `plugin` is required).
  The kernel's model list cache keys no longer carry the contract major.
- 303e6fb: Add the restricted Linux launcher and syscall broker (`linux-sandbox.py`, Landlock plus a seccomp
  notification broker) to `SANDBOX_RUNTIME_SOURCE` (version 2). Landlock rules, broker checks and the
  native helper share the consumer's pinned root descriptors; roots are never reopened by pathname.
  Its probe reports restricted unavailable on unvalidated architectures (only aarch64 is validated;
  x86_64 has a reviewed table awaiting real-kernel evidence), Landlock ABI below 6 or a missing seccomp
  listener. Restricted none/allowlist listens on loopback only; UNIX sockets are stream/seqpacket
  with pathname connect/bind confined to the write roots in every network kind; a lost supervisor's
  closed session is ended by the consumer's `reap`. Metadata reads outside the roots stay visible.
  Shipping the bytes is not a provider claim.
  
  Add `runSandboxPermissionConformance` to `@capybara-hq/testing`: an actual-provider permission
  suite (positive controls, sibling/symlink/protected-path and network denials, Full controls, both
  overlap orders, component/root swaps, mutable syscall pointers, loopback-only binds, UNIX sockets
  outside the roots under every network kind, cancellation and narrowed scopes).

### Patch Changes

- d3d179b: Add `enableModelProviders(req, orgId, only?)`: switches the loaded model providers on in an org
  through its extension switch. A model provider is now on only in the orgs that enabled it, so a
  plugin's kernel test calls it before saving or running an agent in a new org.
- Updated dependencies [d522c01]
- Updated dependencies [c0a1184]
- Updated dependencies [8f1950d]
- Updated dependencies [4e871ad]
- Updated dependencies [e30fef0]
- Updated dependencies [c122975]
- Updated dependencies [dbfed21]
- Updated dependencies [303e6fb]
- Updated dependencies [874b346]
- Updated dependencies [4992759]
- Updated dependencies [9077604]
- Updated dependencies [3ee2265]
- Updated dependencies [0543a28]
- Updated dependencies [09965db]
- Updated dependencies [a7ce103]
- Updated dependencies [001648a]
- Updated dependencies [2882379]
- Updated dependencies [4c9cc0c]
- Updated dependencies [8f02aba]
- Updated dependencies [e6ac5dc]
- Updated dependencies [5f9a8a8]
- Updated dependencies [794a77c]
- Updated dependencies [0a76603]
- Updated dependencies [3324504]
- Updated dependencies [154bfef]
- Updated dependencies [243734a]
- Updated dependencies [c452bfe]
  - @capybara-hq/plugin-sdk@0.1.0-rc.27
  - @capybara-hq/kernel@0.1.0-rc.37
  - @capybara-hq/plugin-tools@0.1.0-rc.16

## 0.1.0-rc.20

### Minor Changes

- 5408b24: Export an immutable, hashed Python 3 native-file helper source bundle and a fixture-owned ordinary
  native API conformance harness. The helper preserves read/write/stat/list/scan semantics using
  supplied pinned root descriptors. Each conformance invocation receives a fresh operation.
  
  These exports establish portable native API compatibility only. They do not declare restricted
  runtime support or provide a Linux launcher, network broker, or full permission conformance suite.

### Patch Changes

- Updated dependencies [c412cf3]
- Updated dependencies [5408b24]
- Updated dependencies [fb9afe0]
- Updated dependencies [5408b24]
- Updated dependencies [5408b24]
  - @capybara-hq/kernel@0.1.0-rc.35
  - @capybara-hq/plugin-sdk@0.1.0-rc.25
  - @capybara-hq/plugin-tools@0.1.0-rc.15

## 0.1.0-rc.19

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
  - @capybara-hq/plugin-tools@0.1.0-rc.15
  - @capybara-hq/kernel@0.1.0-rc.32

## 0.1.0-rc.18

### Patch Changes

- 8049c66: The fake git server takes pushes, checks Basic auth, can fail or redirect a request once, records
  request header names, and exports `FakeGitServerOptions`.
- Updated dependencies [87f0426]
- Updated dependencies [3414c94]
- Updated dependencies [59f82a3]
- Updated dependencies [233af93]
- Updated dependencies [907f908]
- Updated dependencies [f453e56]
- Updated dependencies [f78281b]
  - @capybara-hq/kernel@0.1.0-rc.28
  - @capybara-hq/plugin-sdk@0.1.0-rc.21
  - @capybara-hq/plugin-tools@0.1.0-rc.13

## 0.1.0-rc.17

### Patch Changes

- fc46148: Call `context@1` providers at a chat run's start: every provider enabled in the org with a valid
  config is asked in parallel (2 s each, outside any transaction), and a `plugin_context` event is
  appended when its text changed; a throw, a timeout or text over 32 KB is skipped and logged, and a
  provider switched off in the org gets an empty event. The import review shows `provides
  context@1` as adding text to the model's context. Tool step contexts now always carry the source,
  the owner and the role. `@capybara-hq/testing` gains the `fake-context` fixture.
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
- Updated dependencies [fc46148]
- Updated dependencies [23c16d8]
- Updated dependencies [b7e70f7]
- Updated dependencies [da677b6]
- Updated dependencies [b177905]
- Updated dependencies [fcfabb4]
- Updated dependencies [b4d2b44]
- Updated dependencies [240801c]
  - @capybara-hq/kernel@0.1.0-rc.25
  - @capybara-hq/plugin-sdk@0.1.0-rc.19
  - @capybara-hq/plugin-tools@0.1.0-rc.13

## 0.1.0-rc.16

### Minor Changes

- b8a3c5b: Runs follow the transactional outbox: a run's job, its ensure-run backstop, resumes, wait timeouts,
  sub-agent dispatches, deliveries and tree stops are owed in the transactions that cause them. A run
  nobody runs any more is repaired by one `run-orphan-check` (worker role, every minute): a running
  run whose replica died is failed `run.orphaned` and reported to its parent; a queued run whose job
  the queue lost is queued again and shown in the admin overview (队列丢失了后台任务). Reading a
  conversation (events, SSE) no longer changes run state, the wait sweep is gone, and a finished run
  cancels its pending approvals and questions in its terminal transaction. The dual-replica harness
  fails `stop()` when the replicas left a queued run without its job.

### Patch Changes

- Updated dependencies [ba36733]
- Updated dependencies [67e6ad5]
- Updated dependencies [9370947]
- Updated dependencies [e76028b]
- Updated dependencies [e2731bd]
- Updated dependencies [c619811]
- Updated dependencies [b8a3c5b]
- Updated dependencies [36d904d]
- Updated dependencies [86c258c]
  - @capybara-hq/kernel@0.1.0-rc.24
  - @capybara-hq/plugin-sdk@0.1.0-rc.18
  - @capybara-hq/plugin-tools@0.1.0-rc.13

## 0.1.0-rc.15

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
- ece8188: The `fake-theme` fixture's dark theme is `neon-grid` ("Neon Grid", wordmark `NEON GRID`), renamed
  from a place name of a game.
- Updated dependencies [bae65fe]
- Updated dependencies [0be1551]
- Updated dependencies [a98bf9d]
  - @capybara-hq/plugin-sdk@0.1.0-rc.12
  - @capybara-hq/kernel@0.1.0-rc.16
  - @capybara-hq/plugin-tools@0.1.0-rc.13

## 0.1.0-rc.14

### Patch Changes

- ac81136: Add the client extension fixtures `fake-client` and `fake-client-broken`.
- 353bb95: The fake-client fixture tests check every client integrity value against the sha384 of the packed
  file's bytes.
- c5e26cd: The `fake-client` fixture's `hud` reads its server view's data from `useView().view` (it read the
  view state itself and always showed `hud -`), and `fake.css` also decorates the composer's buttons
  (`[data-cap-part~="composer"] [data-cap-part~="button"]`).
- Updated dependencies [c4b4f6f]
- Updated dependencies [571318f]
- Updated dependencies [f172ba6]
- Updated dependencies [f2786a6]
- Updated dependencies [b03397f]
- Updated dependencies [56fc173]
- Updated dependencies [ad030b1]
- Updated dependencies [232191e]
- Updated dependencies [bb622c4]
- Updated dependencies [38e9f9b]
- Updated dependencies [44fe453]
- Updated dependencies [8a3472b]
- Updated dependencies [afeb135]
- Updated dependencies [363a2d3]
- Updated dependencies [914e022]
- Updated dependencies [89278e7]
- Updated dependencies [ef60eb4]
- Updated dependencies [460567f]
- Updated dependencies [ec5f411]
- Updated dependencies [107a004]
- Updated dependencies [25e6ef3]
- Updated dependencies [e531e6d]
- Updated dependencies [810e10a]
- Updated dependencies [eaa7768]
- Updated dependencies [5d464ce]
- Updated dependencies [8c49d09]
  - @capybara-hq/kernel@0.1.0-rc.15
  - @capybara-hq/plugin-sdk@0.1.0-rc.11
  - @capybara-hq/plugin-tools@0.1.0-rc.12

## 0.1.0-rc.13

### Patch Changes

- ba8ebaf: The fake-im fixture's setup guide is a v2 Markdown document (`guides/fake-im-app.md` and its zh
  translation) instead of the v1 steps and template files.
- 2f01b01: `fake-im` registers setup checks for the kernel's check runner tests (`pass`, `fail`, `proxy`,
  `throw`, `hang`, `ignore-signal`, `long`, `echo-secret`, `pad-to-limit`), and
  `startFakeChannelServer` records the `proxy` check's `POST /checks` calls (`checks`) and can hold
  their answers (`holdChecks`).
- Updated dependencies [848fb39]
- Updated dependencies [2f01b01]
- Updated dependencies [155c1cf]
- Updated dependencies [70a50f5]
- Updated dependencies [6622107]
- Updated dependencies [ba8ebaf]
- Updated dependencies [70a50f5]
- Updated dependencies [aa81e5a]
- Updated dependencies [2219734]
  - @capybara-hq/kernel@0.1.0-rc.14
  - @capybara-hq/plugin-tools@0.1.0-rc.11
  - @capybara-hq/plugin-sdk@0.1.0-rc.10

## 0.1.0-rc.12

### Patch Changes

- 8b10c58: The fake extensions declare UI slots; `fake-tools-ui` adds views for `agent.detail.section`, `org.settings.section` and `platform.page`.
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
- Updated dependencies [ec79610]
- Updated dependencies [0a5b15d]
- Updated dependencies [c12e7a7]
- Updated dependencies [17fdfb1]
- Updated dependencies [0e765e2]
- Updated dependencies [adfc0af]
- Updated dependencies [d495d7d]
- Updated dependencies [18defa0]
- Updated dependencies [0a35407]
- Updated dependencies [cf93278]
- Updated dependencies [199f895]
  - @capybara-hq/plugin-sdk@0.1.0-rc.9
  - @capybara-hq/kernel@0.1.0-rc.13
  - @capybara-hq/plugin-tools@0.1.0-rc.10

## 0.1.0-rc.11

### Minor Changes

- e1f6143: Add the `fake-theme` fixture plugin (two themes, a font and a logo, no extension): `FAKE_PLUGINS`,
  `FakePluginName`, and `packFixture` / `fakeExtensionDir` accept it.

### Patch Changes

- Updated dependencies [bbd508e]
- Updated dependencies [00e742e]
- Updated dependencies [b2b3faa]
- Updated dependencies [f120273]
- Updated dependencies [2191e44]
- Updated dependencies [c489ee6]
- Updated dependencies [c1c7b0f]
- Updated dependencies [6d9a256]
- Updated dependencies [ff5e3bf]
- Updated dependencies [00e742e]
- Updated dependencies [0158d0c]
  - @capybara-hq/kernel@0.1.0-rc.11
  - @capybara-hq/plugin-sdk@0.1.0-rc.8
  - @capybara-hq/plugin-tools@0.1.0-rc.9

## 0.1.0-rc.10

### Patch Changes

- 7784331: `startFakeOAuthServer` takes `dialect: "slack"` (answers like Slack's `oauth.v2.user.access`:
  `ok: true`, `token_type: "user"`, every error as HTTP 200 `{ ok: false, error }` with
  `invalid_code` / `invalid_refresh_token` / `invalid_client_id`) and `tokenType`; each
  `tokenRequests` entry records the `error` it answered.
- 3cbf6e8: Kernel-generated IM text speaks the person's language, not the org's: `/new`, `/env`, bind prompts
  and card-click replies use the sender's platform language, else the bound person's latest web
  message language, else the org's; delivered cards and notices use the language recorded on the
  conversation's latest user message (in a group thread, the person who triggered the run).
  `ChannelSendArgs.locale` carries that language to the extension.
- 5ec789c: IM time zone and language per person: channel@1 `InboundSender` gains optional `timeZone` (IANA)
  and `locale` (`zh` / `en` or a BCP 47 tag). The kernel records on an IM `user_message` the
  platform's zone (when valid), else the account setting, else the org default, and the platform's
  language (`zh` / `zh-*` Chinese, any other tag English), else the UI language of the person's most
  recent web message in the org, else the org's `locale`. Any message without a language uses the
  latest web language the same way, and run start falls back to the author's settings for a message
  from an older log. The fake channel's sender profile takes `timeZone` and `locale`.
- d38fcfd: `capybara-plugin pack` (and so `capybara-plugin check`) ships a plugin's setup guide template
  files and refuses a missing, oversized or binary one, a placeholder the guide's place does not
  define (in a file or a step), and a `channel-connection` guide without an extension. The `fake-im`
  test plugin carries a channel setup guide with a file per inbound mode.
- Updated dependencies [6599de8]
- Updated dependencies [2de4f26]
- Updated dependencies [dbea14d]
- Updated dependencies [fa23383]
- Updated dependencies [eb83fb5]
- Updated dependencies [09dea3e]
- Updated dependencies [c85f0b6]
- Updated dependencies [cafa6e4]
- Updated dependencies [c3e12b3]
- Updated dependencies [60ce217]
- Updated dependencies [3cbf6e8]
- Updated dependencies [5ec789c]
- Updated dependencies [ff9cd78]
- Updated dependencies [2435645]
- Updated dependencies [2435645]
- Updated dependencies [2435645]
- Updated dependencies [ebe127f]
- Updated dependencies [48b244e]
- Updated dependencies [f74afee]
- Updated dependencies [d6fd4a9]
- Updated dependencies [d38fcfd]
- Updated dependencies [733a954]
- Updated dependencies [a4ab6e3]
- Updated dependencies [f035baa]
- Updated dependencies [0e8592b]
- Updated dependencies [cb6f42d]
  - @capybara-hq/kernel@0.1.0-rc.10
  - @capybara-hq/plugin-sdk@0.1.0-rc.7
  - @capybara-hq/plugin-tools@0.1.0-rc.8

## 0.1.0-rc.9

### Minor Changes

- e2ac9cc: Add `startFakeTelegram`, a fake Telegram Bot API (long polling, messages, callbacks) with update builders.

### Patch Changes

- Updated dependencies [b98e6d1]
  - @capybara-hq/kernel@0.1.0-rc.8
  - @capybara-hq/plugin-tools@0.1.0-rc.6

## 0.1.0-rc.8

### Minor Changes

- 40c8ee0: Tools are on by default: an agent has every builtin, every tool of the extensions enabled in the
  org and every tool of the org's connectors, and its definition stores only what it turns off
  (`disabledTools`, replacing the enabled `tools` list; migration 0092 rewrites stored agents and
  org-made templates to "nothing turned off"). A newly added builtin reaches existing agents; a
  connector the org sets up is on for every agent; tools that cannot run now are left out quietly.
  The Platform tool's agent operations and `platform.me` use the new shape. `createAgent` in
  `@capybara-hq/testing` takes `disabledTools`; model-fake calls a tool on its own only when a
  request offers exactly one.

### Patch Changes

- Updated dependencies [f31ec88]
- Updated dependencies [fac6134]
- Updated dependencies [58dc1ae]
- Updated dependencies [e0f22ae]
- Updated dependencies [489ef01]
- Updated dependencies [8a016b4]
- Updated dependencies [89b1439]
- Updated dependencies [71858cf]
- Updated dependencies [ca3c570]
- Updated dependencies [40c8ee0]
  - @capybara-hq/plugin-sdk@0.1.0-rc.5
  - @capybara-hq/kernel@0.1.0-rc.7
  - @capybara-hq/plugin-tools@0.1.0-rc.6

## 0.1.0-rc.7

### Minor Changes

- 4a92acb: The model-provider conformance suite runs embedding cases when the target sets `expect.embedding`.

### Patch Changes

- Updated dependencies [4a92acb]
  - @capybara-hq/plugin-sdk@0.1.0-rc.4
  - @capybara-hq/plugin-tools@0.1.0-rc.6
  - @capybara-hq/kernel@0.1.0-rc.6

## 0.1.0-rc.6

### Minor Changes

- 789068d: The fake E2B server builds templates from an image and pauses sandboxes without memory, for the
  `sandbox@2` E2B provider of environments.

### Patch Changes

- Updated dependencies [49ae0b5]
- Updated dependencies [f222ff8]
- Updated dependencies [d423777]
- Updated dependencies [3a4b54b]
- Updated dependencies [0f383d7]
- Updated dependencies [8f7a0a5]
- Updated dependencies [da49ebd]
- Updated dependencies [90c6125]
- Updated dependencies [16225b1]
- Updated dependencies [3c0ad62]
- Updated dependencies [789068d]
- Updated dependencies [7c8d05e]
- Updated dependencies [abc772e]
- Updated dependencies [8ee4c6c]
- Updated dependencies [2a12327]
- Updated dependencies [12fd552]
- Updated dependencies [3adad42]
- Updated dependencies [9f554a3]
- Updated dependencies [8fd18a1]
- Updated dependencies [9e90494]
- Updated dependencies [fddab56]
- Updated dependencies [e40774d]
- Updated dependencies [99a00cd]
- Updated dependencies [e0a0d60]
- Updated dependencies [fddab56]
- Updated dependencies [ffc33a2]
- Updated dependencies [45d7275]
- Updated dependencies [5ac4bba]
- Updated dependencies [2fb7d41]
- Updated dependencies [2321382]
- Updated dependencies [3c45446]
- Updated dependencies [cc21d5c]
- Updated dependencies [a965a1a]
- Updated dependencies [7278dec]
- Updated dependencies [bdf5eba]
- Updated dependencies [6b4da7f]
- Updated dependencies [703c779]
- Updated dependencies [77de995]
- Updated dependencies [11f56fa]
- Updated dependencies [927fad3]
- Updated dependencies [7a1e1ae]
- Updated dependencies [0e38b13]
- Updated dependencies [cfee6f0]
- Updated dependencies [26e8757]
  - @capybara-hq/kernel@0.1.0-rc.5
  - @capybara-hq/plugin-sdk@0.1.0-rc.3
  - @capybara-hq/plugin-tools@0.1.0-rc.5

## 0.1.0-rc.5

### Patch Changes

- 7138d68: The fake git server no longer throws `ERR_HTTP_HEADERS_SENT` (an uncaught exception) when `git http-backend` cannot be spawned: the child's `error` and `close` events no longer both write the 502 head.
- @capybara-hq/plugin-tools@0.1.0-rc.4

## 0.1.0-rc.4

### Minor Changes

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

- 00f36e5: `FakeChannelServer.failNext` takes an optional `chatId`: only requests to that chat count and
  fail, so a late delivery to another chat cannot take a failure meant for the request under test.
- 0ccc26e: `FakeChannelServer.failNext` takes a match object as its last argument: `{ chatId, textIncludes }`
  fails only requests to that chat whose message text contains the string. A string still means a
  chat id.
- b3312ae: Add the fake extension `fake-config-form` (display name 表单样例 / Form sample): an
  openai-compatible-shaped deployment config carrying config form hints, for config form tests.
- Updated dependencies [ce0e90c]
- Updated dependencies [9d134ee]
- Updated dependencies [0344386]
- Updated dependencies [1e092a6]
- Updated dependencies [9e9ce5b]
- Updated dependencies [0ec51d1]
- Updated dependencies [8e43ed7]
- Updated dependencies [9b89920]
- Updated dependencies [258d286]
- Updated dependencies [69b3bbe]
- Updated dependencies [489d640]
- Updated dependencies [58d08b1]
- Updated dependencies [70688ca]
- Updated dependencies [49fa38b]
- Updated dependencies [0f1507e]
- Updated dependencies [80f4844]
- Updated dependencies [76da814]
- Updated dependencies [8e928cb]
- Updated dependencies [f015dff]
- Updated dependencies [3455513]
- Updated dependencies [81adaff]
- Updated dependencies [517ca1e]
- Updated dependencies [4ef89b8]
- Updated dependencies [c01c117]
- Updated dependencies [f28ed05]
- Updated dependencies [2bd8351]
- Updated dependencies [c9c8625]
- Updated dependencies [8f7ba64]
- Updated dependencies [8892d50]
  - @capybara-hq/kernel@0.1.0-rc.4
  - @capybara-hq/plugin-tools@0.1.0-rc.4
  - @capybara-hq/plugin-sdk@0.1.0-rc.2

## 0.1.0-rc.3

### Patch Changes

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
- Updated dependencies [e23c2b6]
- Updated dependencies [a0bc577]
- Updated dependencies [de0d460]
  - @capybara-hq/kernel@0.1.0-rc.2
  - @capybara-hq/plugin-tools@0.1.0-rc.2

## 0.1.0-rc.2

### Patch Changes

- e69c9d6: The bootstrap step obtains its packages itself: once it is not done for the manifest, under the
  advisory lock and before writing anything, each pinned plugin comes from a `*.tgz` of the offline
  directory whose sha512 matches (any file name), else from `packages.npmRegistry`, verified against
  the pin (new error `bootstrap.download_failed`, 502). A done run reads no directory and no network.
  New config key `bootstrap.dir` (`CAPYBARA_BOOTSTRAP__DIR`, default `bootstrap`). `createKernel`
  takes `bootstrap: { dir? }` instead of `bootstrapDir`, and the dual-replica harness's
  `bootstrap.dir` is optional.
- Updated dependencies [75d7a0c]
- Updated dependencies [e69c9d6]
- Updated dependencies [6ad094b]
  - @capybara-hq/kernel@0.1.0-rc.1
  - @capybara-hq/plugin-tools@0.1.0-rc.2

## 0.1.0-rc.1

### Patch Changes

- 1a22b92: `createDualReplicaHarness` works when `@capybara-hq/testing` is installed from npm: when an
  extension entry is a TypeScript file (the plugin under test by path, `fakeExtensionEntry(...)`),
  each replica runs under tsx, now a dependency of this package and resolved from it, so the
  plugin's `./x.js` imports map to `.ts` and the fake extensions under `node_modules` load. A plugin
  repository no longer needs `NODE_OPTIONS: "--import tsx"`; the plugin-tools README says so.
- Updated dependencies [1a22b92]
  - @capybara-hq/plugin-tools@0.1.0-rc.1
