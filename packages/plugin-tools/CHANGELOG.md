# @capybara-hq/plugin-tools

## 0.1.0-rc.50

### Patch Changes

- 8df02e2: Declare named light and dark icons in plugin.json and use them in conversation targets and plugin page avatars. Conversation target providers must replace image URLs and inline data with a declared icon key or omit the icon. Existing conversations without a stored key show a neutral avatar.
- Updated dependencies [90c1056]
- Updated dependencies [8df02e2]
  - @capybara-hq/kernel@0.1.0-rc.214
  - @capybara-hq/plugin-sdk@0.1.0-rc.148

## 0.1.0-rc.49

### Patch Changes

- 5e91f48: Mark the engine and cloud device transports at permission catalog 19. Require verified Docker and E2B brokers for isolated work. Keep third-party cloud providers on reviewed server full access in the kernel and plugin checks. Refresh Compose approvals and remove the device fixture placement override. Pin device-docker rc.46 and the matching sandbox and egress images. Enable the five Docker service methods for the reviewed plugin and agent pair. Use the rc.46 private h1 template when installing device-e2b from the marketplace.
- Updated dependencies [5e91f48]
  - @capybara-hq/plugin-sdk@0.1.0-rc.144
  - @capybara-hq/kernel@0.1.0-rc.210

## 0.1.0-rc.48

### Patch Changes

- 7a1008a: Read an optional exact `capybara.minKernel` version from a plugin's package.json when generating its marketplace entry. Validate new entries and keep the minimum of each published version unchanged.
- Updated dependencies [2c994fd]
- Updated dependencies [d8668eb]
- Updated dependencies [fb55c93]
- Updated dependencies [6dd73c7]
- Updated dependencies [e77ac2e]
  - @capybara-hq/kernel@0.1.0-rc.205
  - @capybara-hq/plugin-sdk@0.1.0-rc.141

## 0.1.0-rc.47

### Patch Changes

- 05db08b: Declare scoped channel credentials, package channel connection schemas and review the
  Lark sign-in application's tenant lookup separately. These contracts reserve request
  budgets and review keys. Channels still require server full access. Isolated Lark
  sign-in stays unavailable until the host can perform both reviewed exchanges.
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

## 0.1.0-rc.46

### Patch Changes

- e38bcbd: Catalog 14 lets isolated revisions register policy hooks and tightens in-process checks too.
  In both modes only a successful `undefined` return allows the action. Return exactly
  `{ deny: string }` to deny with a reason. Verdicts must fit in 16 KiB. Missing, malformed, late or
  revoked decisions deny the action. Existing policy-only server grants move to isolation
  without another approval. The kernel retires those forcing reasons after all live replicas
  upgrade and preserves unrelated server permissions.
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

## 0.1.0-rc.45

### Patch Changes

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
- Updated dependencies [3593035]
- Updated dependencies [3159e9a]
  - @capybara-hq/kernel@0.1.0-rc.174
  - @capybara-hq/plugin-sdk@0.1.0-rc.121

## 0.1.0-rc.44

### Patch Changes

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

## 0.1.0-rc.43

### Patch Changes

- c7d4d13: A browser client entry now requires `client.realm` (`inPage` or `isolated`). `validateClientSection`
  (and so `parsePluginManifest` and the kernel's import) refuses a section with an entry and no realm,
  `capybara-plugin pack` and `check` refuse it as `client-realm` instead of warning, and the kernel no
  longer defaults a missing realm to `inPage`. Every official plugin with a browser client declares
  its realm in the pinned releases. Republish a third-party plugin with a browser client after adding
  `"client": { "realm": "inPage" }` to its source `plugin.json`.
- Updated dependencies [ecbbf06]
- Updated dependencies [882f768]
- Updated dependencies [2af6166]
- Updated dependencies [c7d4d13]
- Updated dependencies [fc338f1]
- Updated dependencies [9dcdf1f]
  - @capybara-hq/kernel@0.1.0-rc.163
  - @capybara-hq/plugin-sdk@0.1.0-rc.114

## 0.1.0-rc.42

### Patch Changes

- 90f82aa: Marketplace manifests accept permission keys whose category has hyphenated segments, such as the
  push delivery keys `permissions.net.apns-provider-token:…` and
  `permissions.net.google-service-account:…`. `capybara-plugin marketplace --write` refused them. A
  category is now dot-separated segments of lowercase letters and hyphens, each starting and ending
  with a letter, at most 63 characters; empty and hyphen-edged segments are refused.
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

## 0.1.0-rc.41

### Patch Changes

- 67799a4: Add reviewed push delivery endpoints, kernel-held device token and credential placement, and
  pinned reusable egress for the isolated push broker. Use the declared operation to identify
  directory and web-search credential exchange permissions.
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

## 0.1.0-rc.40

### Minor Changes

- e00581b: Allow standalone client styles without an extension process. Add browser realm declarations for
  executable client entries, and warn when a declaration is missing during the release train. Organization uploads can decorate a bounded workspace accent.

### Patch Changes

- 21574c4: Add reviewed, invocation-scoped placement of configuration credentials for isolated directory and
  web search providers, including credential exchange. The kernel retains credentials and derived
  tokens and revokes their use through the grant epoch.
- 621b494: Let isolated extensions present an opaque reference for a single Bearer request to a reviewed HTTPS origin. The existing secrets permission grants writes. Reading a named organization secret as plaintext requires a separate reviewed permission.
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

## 0.1.0-rc.39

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

## 0.1.0-rc.38

### Patch Changes

- 2441f27: Show silent tool declarations and grant status in permission reviews. Treat silent invocation grants
  as individually revocable capabilities and check plugin tool defaults against the static manifest.
- Updated dependencies [7881bdf]
- Updated dependencies [7f4b2a5]
- Updated dependencies [d5ec9d5]
- Updated dependencies [78e690f]
- Updated dependencies [b79665a]
- Updated dependencies [7bd5c30]
- Updated dependencies [ae5580a]
- Updated dependencies [a7bec5b]
- Updated dependencies [2441f27]
  - @capybara-hq/kernel@0.1.0-rc.156
  - @capybara-hq/plugin-sdk@0.1.0-rc.108

## 0.1.0-rc.37

### Patch Changes

- a2e558c: The egress lint follows an AWS SDK `requestHandler` built by a function the plugin defines (a
  declaration, a const arrow or an import from the plugin's own modules) when that function returns
  an object literal: the object is judged like an inline handler (it needs a `handle` method the
  plugin defines). object-store-s3's `s3RequestHandler(ctx.net)` is no longer reported as "cannot
  tell"; a factory that returns something else is reported as such.
- 9645d32: Fail plugin checks on undeclared server egress and permission declarations missing bilingual
  purposes. Execution-fit diagnostics remain informational.
- 9ade029: `capybara-plugin check` reports `perm-purpose-fixture` (an error) when a package that is not
  private carries a purpose generated for test fixtures ("Test fixture: …" / "测试夹具：…",
  `@capybara-hq/testing`'s `withFixturePurposes`): that text must never reach a real review.
- 94b12c3: Report undeclared use of extension key-value storage, locks, pub/sub, queues, and the outbox during
  plugin checks. Declare the capabilities used by the scripted model and shared test fixtures.
- Updated dependencies [e1db28e]
- Updated dependencies [9ade029]
- Updated dependencies [644f9ce]
- Updated dependencies [0dc0391]
- Updated dependencies [5b291ed]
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
- Updated dependencies [9645d32]
- Updated dependencies [c2b89ae]
- Updated dependencies [ba78f0b]
- Updated dependencies [06a3507]
- Updated dependencies [34a2385]
- Updated dependencies [f88be7d]
  - @capybara-hq/kernel@0.1.0-rc.153
  - @capybara-hq/plugin-sdk@0.1.0-rc.107

## 0.1.0-rc.36

### Minor Changes

- 03fb824: Add the `capability` config UI hint: a top-level deployment field names the extension point (or
  points) whose capability reads it, so the extension page can draw one section per capability.
  `validateConfigUi` takes `{ provides }` and refuses a point the extension does not provide, and
  `fieldExtensionPoints` maps each top-level field to its points. A `plugin.json` `extension-deployment`
  setup guide may name the `capability` it sets up. `capybara-plugin pack` and `check` refuse a hint
  or guide naming a point the extension does not provide; the kernel drops such hints at load.

### Patch Changes

- Updated dependencies [03fb824]
- Updated dependencies [2d8badf]
- Updated dependencies [409027d]
- Updated dependencies [339fa5c]
  - @capybara-hq/plugin-sdk@0.1.0-rc.105
  - @capybara-hq/kernel@0.1.0-rc.149

## 0.1.0-rc.35

### Patch Changes

- 45bdb51: Accept `permissions.fullAccess.rawEgress` in extension packages and legacy approval. The approved
  snapshot records it with its purpose as one sensitive, blocking key (`raw_egress`, its own
  "fullAccess" review group), `capybara extensions review` / `approve` print it with the purpose, and
  the execution decision forces the server realm into full access with it. `capybara-plugin pack`
  and `check` accept it with a purpose.
- Updated dependencies [45bdb51]
  - @capybara-hq/kernel@0.1.0-rc.148

## 0.1.0-rc.34

### Minor Changes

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

- 6ac99b7: The extension egress check judges the plugin's own server code and its routing instead of
  reporting bundled vendor internals. A vendor SDK with a supported ctx.net route (the `fetch`
  option of openai and Anthropic, an AWS client's `requestHandler`, the MCP HTTP transports' `fetch`,
  lark's `httpInstance`, jose's `createRemoteJWKSet` `[customFetch]`) passes when the plugin constructs it with that option backed by ctx.net,
  following options through subclasses and factories. Clients without a routed transport, other
  dependencies that bundle raw egress (one finding at the import), and raw egress in the plugin's
  own code are still reported. The `permissions.fullAccess.rawEgress` declaration is also read
  through a top-level const exported as default, and an unreadable manifest is reported as such.
  Importing only pure helpers of node's network modules (such as `isIP` from `node:net`) is no
  longer reported.
  The own-code scan also refuses aliases and non-literal members of the global object, eval,
  `Function`, code-loading `process` members and builtins outside a safe list; a route counts only
  when its value is visible (const or inline, ctx.net of the extension context, no later mutation),
  AWS clients need a `handle`-bearing handler and explicit credentials, every configUrlFetch call is
  checked, and SDKs are recognised by their installed package path.
- c598596: Before a package has a stable version, `capybara-plugin release` publishes prereleases under the
  npm dist-tag `latest` (then `next` once a stable exists), so an install without a version gets the
  newest release candidate. The device upgrade hints no longer name `@next`.
- Updated dependencies [97c0c0b]
- Updated dependencies [eb0be64]
- Updated dependencies [b8ff1ca]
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

## 0.1.0-rc.33

### Minor Changes

- d98136d: Execution-realm and provenance primitives for permission review: the permission catalog says
  where each family runs (`PERMISSION_REALM_FIT`) and which extension points run isolated
  (`ISOLATED_EXTENSION_POINTS`); the kernel computes the execution decision (isolated, or full
  access per server, browser and device realm with its forcing keys and `host.no-isolation`),
  normalizes and classifies publisher evidence for any GitHub Actions publisher, and hashes the
  reviewed display. `capybara-plugin check` lints manifests on the shared catalog and prints where a
  plugin would run. The `config-source` and `secret-store` points leave the catalog's custodian list.

### Patch Changes

- 4b600de: Lazy-load `capybara-plugin` command modules so `--help` and light commands do not import the kernel on startup, and avoid extra AST allocations in the shared source scanner. Collapse `Dither` squares into one SVG `<path>` per side and skip building compact `Select` sheet groups while closed.
- Updated dependencies [d98136d]
- Updated dependencies [3cd208f]
  - @capybara-hq/plugin-sdk@0.1.0-rc.103
  - @capybara-hq/kernel@0.1.0-rc.146

## 0.1.0-rc.32

### Patch Changes

- 8729ba1: Remove the unused configuration and secret-store extension points and direct provider lookup from the extension context. The kernel consumes extension points through its service APIs. Manifest dependencies control lifecycle ordering.
- 7df9ba8: Warn in capybara-plugin check about extension server calls that bypass ctx.net, including calls in bundled dependencies.
- Updated dependencies [8729ba1]
- Updated dependencies [7a2ee68]
- Updated dependencies [be0cffe]
- Updated dependencies [4fc9a2f]
- Updated dependencies [96215d3]
- Updated dependencies [6b86813]
- Updated dependencies [5277601]
- Updated dependencies [79e815a]
- Updated dependencies [02187bb]
  - @capybara-hq/plugin-sdk@0.1.0-rc.102
  - @capybara-hq/kernel@0.1.0-rc.144

## 0.1.0-rc.31

### Patch Changes

- 3e448c5: Continue the npm release after an individual publish fails, then report all failed packages together. Explain the manual bootstrap step when a package has no published versions.
- Updated dependencies [64ae8d1]
  - @capybara-hq/kernel@0.1.0-rc.142

## 0.1.0-rc.30

### Patch Changes

- 32508f2: Publish the remaining core packages through npm trusted publishing.
- 27fcc44: `capybara-plugin check` lets a `conversation-target@1` provider use `ctx.conversations` (its
  external-conversation methods) without declaring `permissions.conversations`.
- Updated dependencies [5a1a152]
- Updated dependencies [32508f2]
- Updated dependencies [27fcc44]
  - @capybara-hq/plugin-sdk@0.1.0-rc.100
  - @capybara-hq/kernel@0.1.0-rc.136

## 0.1.0-rc.29

### Patch Changes

- febacdd: Report foreign-schema references in plugin migration SQL as errors in `capybara-plugin check`. Allow unqualified objects, the plugin's own schema and PostgreSQL catalog lookups. Keep pgvector unqualified so it resolves through the migration search path.
- Updated dependencies [a999b74]
- Updated dependencies [0201d75]
  - @capybara-hq/kernel@0.1.0-rc.132

## 0.1.0-rc.28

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

## 0.1.0-rc.27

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

## 0.1.0-rc.26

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
  - @capybara-hq/plugin-sdk@0.1.0-rc.85

## 0.1.0-rc.25

### Patch Changes

- cde43c3: `capybara-plugin marketplace --write` accepts `--base <rev>` and rewrites the entries added since the base whose source differs from the tree's pack, the ones `--check --base` flags as `marketplace-integrity`.
- Updated dependencies [c245a0d]
- Updated dependencies [dd481a3]
- Updated dependencies [e2ca2ff]
- Updated dependencies [c9a563b]
- Updated dependencies [c9a563b]
- Updated dependencies [5a8031d]
- Updated dependencies [7a178bf]
  - @capybara-hq/kernel@0.1.0-rc.90
  - @capybara-hq/plugin-sdk@0.1.0-rc.72

## 0.1.0-rc.24

### Patch Changes

- bace32a: `permissions.deviceAccess` is reviewed: each declared device service is a sensitive, blocking
  permission key (`permissions.deviceaccess:<service>`), so an extension declaring it, or an upgrade
  adding a service, waits for approval; the review lists the services in a "Device services" group.
  `capybara-plugin check` reports `ctx.deviceAccess` used without `permissions.deviceAccess`
  (`perm-device-access`).
- 9e2dd23: `capybara-plugin check` skips the timer and module-state rules for the plugin-root `daemon/`
  directory (device service code), unless the server bundle reaches those files.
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
  - @capybara-hq/kernel@0.1.0-rc.86
  - @capybara-hq/plugin-sdk@0.1.0-rc.70

## 0.1.0-rc.23

### Patch Changes

- 59d3bda: `capybara-plugin check` runs "Config classification": `plugin-config-unbound` (an error, replacing
  the warning `plugin-org-override-unbound`) refuses an overridable deployment field on an extension
  with no org-bound entry (mark it `platformOnly`), and `plugin-org-url-net` requires every
  overridable URL field to reach the network through `configUrlFetch` and refuses URL-named string
  fields not declared `z.url()`. The packer and "Config forms" read only the deployment config schema.
- 5d3e31b: Plugin modules packed before core#720 load again on a kernel from main. `orgAccess(schema, access)`
  and the `OrgAccess` type are back as deprecated no-ops (the schema is returned unchanged, both
  levels are ignored: the field stays overridable unless marked `platformOnly`), and
  `defineExtension` drops a `config.org` key instead of refusing it (the manifest keeps only
  `config.deployment`; other unknown `config` keys still throw). `capybara-plugin pack` and the
  checks that import the module still refuse `config.org`. Temporary: removed in core#720 plan
  Task 17 once the official plugins are republished.
- Updated dependencies [ff74e46]
- Updated dependencies [c0dc748]
- Updated dependencies [8bdbb9b]
- Updated dependencies [c55f359]
- Updated dependencies [1ae08aa]
- Updated dependencies [5d3e31b]
- Updated dependencies [03fa6f6]
- Updated dependencies [94ed9ef]
- Updated dependencies [2c45b54]
  - @capybara-hq/kernel@0.1.0-rc.78
  - @capybara-hq/plugin-sdk@0.1.0-rc.64

## 0.1.0-rc.22

### Patch Changes

- 0eb3412: `SetupGuidePlaceInfo` gains `checks`, whether guides of a place may use `::check` lines. It is
  false for `device-connection` (a device guide has no target to check): `validateSetupGuide`, and so
  `capybara-plugin check` / `pack` and the kernel's import, now refuse a check line there instead of
  the web drawing nothing.
- ef9ac57: Desktop and native shells no longer manage local devices (maintainer decision 2026-11-23): local
  devices are connected only with `capybara-device`. The SDK drops the shell capability `device@2`
  (`SHELL_CAPABILITY_KEYS.device`, `DeviceCapabilityV2`, `ThisMachineConnection`, `DeviceRunningOp`,
  `DeviceCeilingRequest`, `KeepAwakeMode`, `DeviceConnection`) and the setup-guide directive
  `::shell-action` (`SetupGuideShellAction`, `SetupGuideShellActionLine`, the `shell-action` block,
  `SetupGuidePlaceInfo.shellActions`, `SETUP_GUIDE_LIMITS.shellActions`); a leftover
  `::shell-action` line is now plain text. `GET /api/v1/meta` no longer reports
  `features.localDevices` (`protocols.device` stays). The web drops the 本机 block on the device
  page, the 本机 mark in the device list and picker, and the 连接本机 button in 新建设备.
- Updated dependencies [d68c9fc]
- Updated dependencies [21c1852]
- Updated dependencies [0eb3412]
- Updated dependencies [d649c6b]
- Updated dependencies [ef9ac57]
  - @capybara-hq/plugin-sdk@0.1.0-rc.60
  - @capybara-hq/kernel@0.1.0-rc.75

## 0.1.0-rc.21

### Patch Changes

- d837927: `capybara-plugin bootstrap --write` pins git entries whose tree is a Claude Code plugin or a
  skills-only directory: the version is read by the kernel's `readBootstrapGitPlugin` (newly
  exported), the reader the bootstrap import identifies the tree with: `.capybara-plugin/plugin.json`,
  else `.claude-plugin/plugin.json`, else the entry's own version (#535). A tree that is another
  plugin than the entry names is reported as `bootstrap-extra-path`.
- 6aa42a6: Setup guides: a `connector-template` guide names one or more templates (`templates: string[]`,
  replacing `template`; a template still has at most one guide), so one guide can serve several
  templates of a plugin. `{{templateId}}` / `{{templateName}}` render the template the guide is shown
  for: the target connector's, the new `templateId` query parameter of the guide routes, or the
  guide's only template (else unresolved with reason `no_template`). The `extension-deployment`
  place now offers `{{signInCallbackUrl}}` (`<publicUrl>/api/v1/auth/sso/<plugin>/callback`), built
  from the same path constant as the SSO flow's redirect URI. `capybara-plugin pack` / `check` refuse a guide naming
  a scanned template the plugin lacks.
- Updated dependencies [a448d91]
- Updated dependencies [a284fac]
- Updated dependencies [d837927]
- Updated dependencies [6aa42a6]
- Updated dependencies [f99d11c]
  - @capybara-hq/kernel@0.1.0-rc.74
  - @capybara-hq/plugin-sdk@0.1.0-rc.59

## 0.1.0-rc.20

### Minor Changes

- 718eb52: Add the setup guide place `device-connection` (member audience; variables `publicUrl`, `orgId`,
  `orgName`, `pluginName`) and the `::shell-action connect-this-machine <label>` directive, so device
  provider plugins can ship connection guides. Rendered guides carry a `shell-action` block; at most 4
  per document, allowed only in this place. The kernel serves these guides to org members
  (`agents.use`). `capybara-plugin guide` prints shell actions.

### Patch Changes

- Updated dependencies [718eb52]
- Updated dependencies [c49d70e]
- Updated dependencies [f4c2ae8]
- Updated dependencies [42e4ae0]
- Updated dependencies [78fe943]
- Updated dependencies [2c28141]
  - @capybara-hq/plugin-sdk@0.1.0-rc.51
  - @capybara-hq/kernel@0.1.0-rc.67

## 0.1.0-rc.19

### Patch Changes

- 151ad3d: `capybara-plugin check` and `pack` cover a theme's illustration, app icons and avatar files.
- Updated dependencies [9c46c28]
- Updated dependencies [8ef62d6]
- Updated dependencies [19d5e1a]
- Updated dependencies [4f3c400]
- Updated dependencies [bfb0fc0]
- Updated dependencies [f32b8a2]
- Updated dependencies [ada3723]
  - @capybara-hq/kernel@0.1.0-rc.66
  - @capybara-hq/plugin-sdk@0.1.0-rc.50

## 0.1.0-rc.18

### Minor Changes

- 13369a0: Add `capybara-plugin bootstrap --check|--write` to validate and pin a distribution's extra bootstrap
  manifest (git entries are pinned to the kernel's canonical pack; every git entry is read from
  `--root`, and `--marketplace <name>` limits the run to one marketplace's repository), and export
  `packPackageTgz` from the kernel.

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

## 0.1.0-rc.17

### Patch Changes

- e1e93f9: `capybara-plugin check` no longer scans the plugin-root `ui/` and `ui-src/` directories in the
  plugin state check (plugin-timer, plugin-module-state): a prebuilt embed app and its source are
  browser code that runs in one sandboxed iframe document. A deeper `src/ui/` is still server code. A file there that the server bundle reaches is still checked, and the server
  bundle is built only for a plugin that has such a directory.
- Updated dependencies [c14f7ff]
- Updated dependencies [d5d0e76]
  - @capybara-hq/kernel@0.1.0-rc.39
  - @capybara-hq/plugin-sdk@0.1.0-rc.30

## 0.1.0-rc.16

### Patch Changes

- 4c9cc0c: Remove the deprecated UI `place` key, `PLACE_SLOTS`, `UiPlace`, `slotRefOf` and `aliasOf` from the
  plugin SDK: a UI contribution names its `slot`, which is now required. `resolveUiSlots` no longer
  returns `deprecatedPlace`, and `capybara-plugin check` drops the `ui-place-deprecated` rule.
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

## 0.1.0-rc.15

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
  - @capybara-hq/kernel@0.1.0-rc.32

## 0.1.0-rc.14

### Patch Changes

- 18a8d47: The plugin toolchain bundles the released kernel and SDK again: a rebuild against the auto-mode
  contract (`@capybara-hq/kernel` 0.1.0-rc.29, `@capybara-hq/plugin-sdk` 0.1.0-rc.22) so that
  `capybara-plugin check` / `pack` / `release` accept plugins written for `SandboxLimits.mode` and
  `limits.network` instead of the removed sandbox tiers.

## 0.1.0-rc.13

### Patch Changes

- a98bf9d: `capybara-plugin check`: `plugin-test-imports` lets a plugin's tests import
  `@capybara-hq/plugin-client` (and `@capybara-hq/plugin-client/testing`) and judges a `#…` subpath
  import by its targets in the package.json `imports` map (an unmapped one is reported), and
  `plugin-timer` and `plugin-module-state` skip browser-only client modules (the files
  `src/client.ts[x]` reaches through relative or `#…` imports that the packer's esbuild build of
  `src/index.ts` does not bundle); when that build fails, every module is checked.
  `checkPluginState` is now async.
- Updated dependencies [bae65fe]
- Updated dependencies [0be1551]
  - @capybara-hq/plugin-sdk@0.1.0-rc.12
  - @capybara-hq/kernel@0.1.0-rc.16

## 0.1.0-rc.12

### Minor Changes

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
- 810e10a: `capybara-plugin pack` builds a plugin's client code (`src/client.ts[x]`, `client/styles/*.css`,
  `client/assets/**`) into `dist/client/` with a sha384 per file and writes `extension.client`;
  `capybara-plugin check` gains `client-import-forbidden`, `client-css-remote`, `client-size`,
  `client-api-version`, `client-undeclared`, `appearance-invalid` and the warnings
  `client-css-selector` and `ui-part-unknown`.

### Patch Changes

- ef60eb4: `capybara-plugin guide` fills `{{mode}}` with the mode rendered, as the kernel's guide route does,
  so it is no longer reported unresolved; `--var mode=…` is refused in favour of `--mode`.
- e531e6d: The SDK exports `UI_PARTS`, the catalog of built-in elements (`data-cap-part`) plugin CSS may
  select; `capybara-plugin check` reports `ui-part-unknown` against it.
- eaa7768: `client-css-remote` now lets a stylesheet's `url()` name only a file of `client/assets`
  (`../assets/<path>`), a `data:` URL or a `#fragment`; any other relative path is refused too, as
  the kernel refuses it at import. A stylesheet may not contain non-ASCII whitespace, zero-width
  characters or U+FEFF, nor use `image-set()`, `-webkit-image-set()`, `cross-fade()`, `element()`,
  `paint()`, `src()` or `image()` (escapes decoded). Asset paths may use only letters, digits, `.`,
  `_`, `-` and `/`.
- 5d464ce: The client stylesheet rule is one function in the SDK: `clientCssProblem` (with `wrapClientCss`, the
  `@layer extensions` wrap the packer stores). `capybara-plugin pack` runs it on the file as it stores
  it and the kernel's import runs it on the stored bytes, so a plugin that packs cleanly imports
  cleanly: a broken `url(` fragment, a bad url token or a brace that would end the
  `@layer extensions` block early is refused at pack time (`client-css-remote`), not only at import.
  The packer no longer loads the kernel for this.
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
- Updated dependencies [460567f]
- Updated dependencies [ec5f411]
- Updated dependencies [107a004]
- Updated dependencies [25e6ef3]
- Updated dependencies [e531e6d]
- Updated dependencies [5d464ce]
- Updated dependencies [8c49d09]
  - @capybara-hq/kernel@0.1.0-rc.15
  - @capybara-hq/plugin-sdk@0.1.0-rc.11

## 0.1.0-rc.11

### Minor Changes

- ba8ebaf: Setup guides v2: `capybara-plugin pack` / `check` ship and validate the Markdown guide documents
  `guides/<id>.md` and `guides/<id>.zh.md` with the SDK validator (errors fail; warnings such as a
  text variable outside quotes in a yaml block are printed as `plugin-pack-guide` and fail
  nothing; plugin check ids must be in the extension's `permissions.setupChecks`). The new
  `capybara-plugin guide <id>` command prints a guide rendered for a locale, mode, audience and
  variable values. `PackResult` gains `warnings`. The v1 template files are no longer read.
  The permission check gains `perm-setup-check`: every `ctx.setup.check(id, …)` id must be listed in
  `permissions.setupChecks`.

### Patch Changes

- Updated dependencies [848fb39]
- Updated dependencies [2f01b01]
- Updated dependencies [155c1cf]
- Updated dependencies [70a50f5]
- Updated dependencies [6622107]
- Updated dependencies [70a50f5]
- Updated dependencies [aa81e5a]
- Updated dependencies [2219734]
  - @capybara-hq/kernel@0.1.0-rc.14
  - @capybara-hq/plugin-sdk@0.1.0-rc.10

## 0.1.0-rc.10

### Minor Changes

- adfc0af: `capybara-plugin check` reports UI slot problems: a slot this SDK does not know (`ui-slot-unknown`), an `after` that is no anchor of the slot (`ui-slot-anchor`) and a deprecated `place` (`ui-place-deprecated`, a warning).

### Patch Changes

- Updated dependencies [ec79610]
- Updated dependencies [0a5b15d]
- Updated dependencies [c12e7a7]
- Updated dependencies [17fdfb1]
- Updated dependencies [0e765e2]
- Updated dependencies [d495d7d]
- Updated dependencies [18defa0]
- Updated dependencies [0a35407]
- Updated dependencies [cf93278]
- Updated dependencies [199f895]
  - @capybara-hq/plugin-sdk@0.1.0-rc.9
  - @capybara-hq/kernel@0.1.0-rc.13

## 0.1.0-rc.9

### Minor Changes

- 6d9a256: `capybara-plugin pack` ships a plugin's themes (`themes/*.json` or `manifest.themes`) with the fonts
  and logos they reference, and a plugin may hold only themes. `capybara-plugin check` adds the
  "Themes" check: `theme-invalid`, `theme-readability` and `theme-asset` (the 16 MB asset limit is
  summed over the plugin's themes).

### Patch Changes

- Updated dependencies [bbd508e]
- Updated dependencies [00e742e]
- Updated dependencies [b2b3faa]
- Updated dependencies [f120273]
- Updated dependencies [2191e44]
- Updated dependencies [c489ee6]
- Updated dependencies [c1c7b0f]
- Updated dependencies [ff5e3bf]
- Updated dependencies [00e742e]
- Updated dependencies [0158d0c]
  - @capybara-hq/kernel@0.1.0-rc.11
  - @capybara-hq/plugin-sdk@0.1.0-rc.8

## 0.1.0-rc.8

### Minor Changes

- 2435645: `capybara-plugin marketplace --write` fills each entry's `icon` with the repository path of the
  plugin's `plugin.json` `icon` (`./plugins/<dir>/<icon>`) and refreshes it on listed entries like
  `summary` / `displayName` (`marketplace-display-stale` in `--check`).
- d38fcfd: `capybara-plugin pack` (and so `capybara-plugin check`) ships a plugin's setup guide template
  files and refuses a missing, oversized or binary one, a placeholder the guide's place does not
  define (in a file or a step), and a `channel-connection` guide without an extension. The `fake-im`
  test plugin carries a channel setup guide with a file per inbound mode.

### Patch Changes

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
- Updated dependencies [ebe127f]
- Updated dependencies [48b244e]
- Updated dependencies [f74afee]
- Updated dependencies [d6fd4a9]
- Updated dependencies [733a954]
- Updated dependencies [a4ab6e3]
- Updated dependencies [f035baa]
- Updated dependencies [0e8592b]
- Updated dependencies [cb6f42d]
  - @capybara-hq/kernel@0.1.0-rc.10
  - @capybara-hq/plugin-sdk@0.1.0-rc.7

## 0.1.0-rc.7

### Patch Changes

- 812318c: New package `@capybara-hq/device`: the `capybara-device` program with `login`, `logout`, `status`, `start`, `stop`, `drain` and `policy`: the connection to the deployment, operation dispatch, results kept across reconnects, a local command log, and the OS sandbox mode (every command inside `@anthropic-ai/sandbox-runtime`: writes only under the environment directory, secret paths unreadable, network limited to the local policy intersected with the environment's egress). The plugin-tools dependency check can hold a package to the plugin-sdk-only boundary (`deviceDirs`).
- Updated dependencies [fe7c389]
- Updated dependencies [cfc888b]
- Updated dependencies [60fe3b6]
- Updated dependencies [c505b45]
- Updated dependencies [af3c477]
- Updated dependencies [ebbfeb5]
  - @capybara-hq/kernel@0.1.0-rc.9
  - @capybara-hq/plugin-sdk@0.1.0-rc.6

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
  - @capybara-hq/kernel@0.1.0-rc.6

## 0.1.0-rc.5

### Minor Changes

- 12fd552: Marketplaces list one entry per plugin. `plugin.json` `description` accepts `{ en, zh? }` as well as a string (English; read it with the SDK's `pluginDescription`), and marketplace entries accept an optional `displayName: { zh, en }`. `capybara-plugin marketplace --write` keeps one entry per public plugin at its current version, with `summary` from the localized description and `displayName` from `plugin.json`, replacing a plugin's entry when its version moves; `--check --base` replaces `marketplace-append-only` with `marketplace-version-decrease` (an entry's version only increases) and `marketplace-integrity` (a published version keeps its integrity). `capybara-plugin check` warns, without failing, when a public plugin's description has no `zh` (`release-description-zh`; findings may now be warnings). The kernel returns an entry's `displayName` (null without one) and searches it, and a single-plugin git marketplace takes the summary and display name from `plugin.json`; a catalog item keeps the English description. The market lists show the display name, else the name. model-fake gets a Chinese description.
  
  `--write` also refreshes a listed entry's `summary` and `displayName` from `plugin.json` (`marketplace-display-stale` in `--check`), and `marketplace-version-decrease` also fires when a plugin moves back to an older version a base in the older form lists. Catalog item views (admin and org) and the import review carry `descriptionZh` (the latest version's Chinese description, or null), and the plugin pages show the description in the UI language.
  
  Release order: release core and upgrade the deployed kernels before `capybara-hq/plugins` publishes
  plugins whose `description` is an object (older kernels reject it) and before the official
  marketplace drops older versions.
- 99a00cd: Platform and org layering: org admins can switch off `all` plugins and components, deployment config
  fields carry org levels with per-org copies and an effective config delivered to every org-bound
  extension call, and org admins can turn off single extension tools.
- fddab56: `capybara-plugin check` warns (`plugin-org-override-unbound`) when an extension has an org-overridable deployment field but no tool, UI view, action, hook or org-aware extension point to carry the per-call config.

### Patch Changes

- 2a12327: Marketplace entries accept `deprecated: true | { reason? }` (SDK `MarketplaceEntry.deprecated`,
  normalized by `marketplaceEntryDeprecation`; JSON Schema regenerated). A maintainer sets it by hand
  on a published version's entry; `capybara-plugin marketplace --write` keeps it, and the `--base`
  integrity rules ignore it. The kernel returns `deprecated` on marketplace entries, never reports a
  deprecated version as newer or as an item's latest marketplace version, picks the newest stable
  non-deprecated compatible version when an import names none, and refuses importing or requesting a
  deprecated version with 409 `marketplace.entry_deprecated`. The market lists show the newest stable
  version on each row (prereleases fold into 其他版本 unless no stable version can be imported) and
  list deprecated versions under 其他版本 as 已废弃, with the reason, not importable.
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

## 0.1.0-rc.4

### Minor Changes

- 517ca1e: The packer writes an extension's config schemas into `plugin.json` as `extension.configSchemas`
  (`configJsonSchema`, with the `x-ui` hints) and refuses invalid hints, including `options` /
  `presets` on a secret. `capybara-plugin check` gains "Config forms" (`plugin-config-ui`,
  `plugin-config-labels`: a published plugin labels every rendered config field in zh and en) and
  `release-display-name` (a published plugin's `plugin.json` needs `displayName`).
  `importPluginExtension`, `extensionConfigSchemas` and `missingConfigLabels` are exported.
  
  Compatibility (pre-1.0 ruling): a plugin packed by this version that declares config carries
  `extension.configSchemas`, which an older kernel refuses ("unrecognized key" from its strict
  section parser) rather than through the SDK range. Kernel and plugins move together before 1.0,
  so upgrade the kernel before importing plugins packed by this version.

### Patch Changes

- 9e9ce5b: Config forms review fixes. Kernel: a config UI hint conversion that throws (a hand-made package)
  no longer fails the org extension list, the org config refusal or the channel connection schema:
  one never-throwing conversion serves the plain schema (hints stripped), else none, with one
  warning per schema. Plugin-tools: the packer refuses a packed `plugin.json` whose text is over
  `PLUGIN_MANIFEST_LIMITS.manifestChars`. Web: saving a replaced secret resets the deployment config
  form even when the view comes back unchanged; the install wizard and the upgrade dialog title the
  extension config card with its display name.
- f015dff: Two migration numbering rules: `capybara-plugin check` reports two files of one migrations
  directory that share a number (`migration-duplicate-number`), and `--base <ref>` also fails when
  the diff adds a migration numbered at or below the highest number of its directory at `<ref>`
  (`migration-number-behind-base`; `checkMigrationNumbers` / `diffMigrationNumbers`).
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
- Updated dependencies [3455513]
- Updated dependencies [81adaff]
- Updated dependencies [4ef89b8]
- Updated dependencies [c01c117]
- Updated dependencies [f28ed05]
- Updated dependencies [2bd8351]
- Updated dependencies [c9c8625]
- Updated dependencies [8f7ba64]
- Updated dependencies [8892d50]
  - @capybara-hq/kernel@0.1.0-rc.4
  - @capybara-hq/plugin-sdk@0.1.0-rc.2

## 0.1.0-rc.3

### Patch Changes

- f2317ec: `capybara-plugin check` reports `plugin-tool-key-length`: the key `plugin__<extension>__<tool>` of
  every `ctx.tools.register` must fit in 64 characters (a name that is not a literal cannot be
  confirmed, like `perm-tools`).
- 72bada5: The `tool-error-actionable` check accepts `read` as an action verb in a `ToolError` message.
- Updated dependencies [8bf0b04]
- Updated dependencies [e1127f5]
- Updated dependencies [307c611]
- Updated dependencies [1beea7e]
- Updated dependencies [56e83dd]
- Updated dependencies [48d3983]
- Updated dependencies [a1bfe76]
- Updated dependencies [0f4b28a]
- Updated dependencies [8881b9a]
- Updated dependencies [32580d3]
- Updated dependencies [75b1aaf]
  - @capybara-hq/plugin-sdk@0.1.0-rc.1
  - @capybara-hq/kernel@0.1.0-rc.3

## 0.1.0-rc.2

### Patch Changes

- 6ad094b: `capybara-plugin pack --bootstrap` (and its `--root`, `--registry` and `--npm-token` options) and
  `packBootstrap` are removed: a starting kernel downloads the bootstrap plugins itself. The pinned
  npm download `downloadPinnedNpmPackage` stays (`check:bootstrap --network` uses it).
- Updated dependencies [75d7a0c]
- Updated dependencies [e69c9d6]
  - @capybara-hq/kernel@0.1.0-rc.1

## 0.1.0-rc.1

### Patch Changes

- 1a22b92: `createDualReplicaHarness` works when `@capybara-hq/testing` is installed from npm: when an
  extension entry is a TypeScript file (the plugin under test by path, `fakeExtensionEntry(...)`),
  each replica runs under tsx, now a dependency of this package and resolved from it, so the
  plugin's `./x.js` imports map to `.ts` and the fake extensions under `node_modules` load. A plugin
  repository no longer needs `NODE_OPTIONS: "--import tsx"`; the plugin-tools README says so.
