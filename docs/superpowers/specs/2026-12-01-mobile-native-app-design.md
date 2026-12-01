# Mobile app: React Native core pages, WebView for the rest

- Date: 2026-12-01, written against `origin/main` at `6869bf16d`.
- Status: approved by the maintainer on 2026-12-01 (issue #1214). Decisions of §2 taken with the maintainer on
  2026-12-01; a builder check ran on the draft and its findings are folded in (§5 one store and one
  refresher, §7 the shared timeline builder and `actions` fields, §8.1 the org, §8.4 agents and
  the inbox, §9.1 capabilities per mode).
- Supersedes: the "No React Native (decided)" paragraph of the mobile layout spec
  (`2026-11-19-mobile-layout-design.md` §1), §1–§2 (approach A / C) and §4.1 (Capacitor) of the
  mobile app spec (`2026-11-20-mobile-app-design.md`). Everything else in those specs stands
  unless a section below says otherwise: profiles, browser sign-in, push (§9), self-built apps
  (§10), the iPhone Duo strip (§6.1, interaction model §10), the touch set and the interaction
  model (`2026-11-22-mobile-interaction-model-design.md`).
- Related: the client extensions spec (`2026-11-09-client-extensions-design.md`, layers L0–L3), the
  UI slots spec (`2026-11-08-ui-slots-design.md`, L1), the shell external authorization spec
  (`2026-11-28-shell-external-authorization-design.md`), the `capybara-hq/clients` repository
  (`apps/mobile`, `packages/shell`).
- Markers: **(decided)** is a maintainer decision (dated); **(designer's call)** is decided here
  and open to the review. Unmarked text restates current code or the specs above.

## 1. Why

The Capacitor app (clients `apps/mobile`, released as `0.1.0-rc.0`) loads the deployment's web in
a WebView and polishes it. The maintainer's verdict (2026-12-01): it still does not feel like a
native app, and they want **nearly native** behavior where people spend their time on a phone.
What a WebView cannot close however much the web is polished: the keyboard and composer moving
together, gesture-driven push / pop with edge swipe back, long streaming threads that scroll and
hold memory like a native list, and system text selection and context menus.

React Native was rejected twice (2026-11-19, 2026-11-20) for three reasons: a UI bundled in a
store build skews against self-hosted kernels of other versions, plugin UI exists only as web,
and every page would be written twice. This design keeps those reasons in view and answers each
(§3): the native part is limited to the core pages, version skew has a protocol range with a
fallback to the web, and all plugin UI stays web, opened in a WebView.

## 2. Decisions (maintainer, 2026-12-01)

1. **Hybrid.** Core pages are React Native; everything else is the deployment's responsive web in
   a WebView that shares the sign-in.
2. **Native pages:** new conversation, conversation list, the conversation, agents, inbox, skills,
   connectors, automations, files, devices, channels, plugins, extensions (agents and inbox added
   2026-12-01 after the builder check: the inbox is where pushes land, and the new conversation
   picks an agent).
3. **WebView pages:** organization settings and personal settings, and every plugin page.
4. **Not on mobile:** evals and runs (`/evals`, `/trajectories`), the super admin console
   (`/admin`).
5. **Management pages are view and switch only** (skills, connectors, channels, plugins,
   extensions): the native page lists items with their status and offers the on / off switches.
   Configuration stays on the computer; the agent, which has the person's own permissions, can do
   most management through a conversation, and the path "ask the agent" must work from these
   pages. Older web pages opening in a WebView is accepted.
6. **No plugin UI in native pages: L0, L2 and L3 are not supported on mobile.** L1 contributions
   (`conversation.panel`, `file.preview`, `org.page`, the properties and agent detail sections)
   are reached from a native entry and shown in a WebView. Embeds, the HTML render and file
   previews in a conversation show as native cards and open in a WebView sheet.
7. **No themes in the app.** The app offers light, dark and follow-system itself.
8. **Approach A:** an Expo app (development builds with native modules) replaces the Capacitor
   app in `clients/apps/mobile`. B (bare React Native CLI) and C (React Native inside the
   Capacitor shell) were rejected: B makes upgrades and forks harder, C nests two runtimes and
   fights native navigation.

## 3. Answers to the earlier objections

| Objection | Answer here |
|---|---|
| A store build skews against self-hosted kernels | The kernel publishes an app protocol range in `/api/v1/meta`; an app outside it opens that deployment as the full web in a WebView (§6). Inside a conversation, an event type the app does not know renders as a row that opens the conversation in the web (§8.5) |
| Plugin UI is web-only | Native pages run no plugin UI; every plugin surface is a WebView (§9) |
| Every page written twice | Only the core pages are native; their logic stays in the kernel; the request and response contract is one published package used by both sides (§7) |

## 4. Goals, non-goals, anti-goals

Goals:

1. The core pages of §2.2 are React Native with native navigation (push, pop, edge swipe back,
   Android back), native lists, a native composer that moves with the keyboard, haptics and
   system menus.
2. One sign-in serves native requests and every WebView of the same deployment (§5).
3. A deployment whose kernel is outside the app's protocol range still works, as the web (§6).
4. Every management page offers "ask the agent" (§10.2), and every page the app does not draw
   natively opens in a WebView with the sign-in (§9).
5. Push, profiles, browser sign-in, the iPhone Duo strip and self-built apps keep working as the
   mobile app spec describes, now hosted by the Expo app.

Non-goals:

- Configuration forms in native pages (JSON Schema forms, connector credentials, OAuth client
  setup, channel setup guides, plugin import). They stay web.
- Native rendering of any plugin UI, including L1 schema views (a later, per-panel decision if one
  proves heavily used, e.g. the browser viewer).
- Themes (L0) in the app; client extensions (L2, L3) anywhere in the app.
- Evals, runs, the super admin console.
- Tablets as a designed target (as the mobile app spec): the native pages scale; no tablet chrome.
- Offline use or a local cache of conversations beyond what a session needs on screen.

Anti-goals (failure even if it works):

- A native page that silently drops something the person would see on the web (an unknown event,
  a plugin card): it must show a row that opens the web instead.
- A second sign-in, or a WebView that shows the sign-in page while native requests work.
- Business logic duplicated in the app (filtering, permission decisions, state machines): the app
  shows what the kernel returns and sends what the person did.
- A bridge or capability reachable from a frame or another origin inside a WebView.

## 5. Sign-in and the shared session

Today `POST /api/v1/app-auth/token` returns `{ account }` and sets the `cap_at` / `cap_rt`
cookies (HttpOnly, host-only, SameSite=Lax); the exchange runs inside the profile's WebView so
the cookies land in its store. The guard accepts a session only as the `cap_at` cookie (a Bearer
header takes only `cap_pat_` / `cap_svc_` tokens), and a cookie-authenticated write needs
`X-Capybara-Csrf: 1`.

The refresh token rotates with reuse detection: presenting a rotated `cap_rt` within
`REFRESH_RACE_GRACE_MS` (30 s) answers `auth.refresh_race`, later it revokes the session
(`identity/sessions.ts`). So two cookie stores that each refresh would sign the person out. The
design therefore has **one store and one refresher**.

**The session stays a cookie session (designer's call).** No new token type, no change to the
guard:

- **Exchange.** After the browser sign-in (unchanged: `ASWebAuthenticationSession` / Custom Tabs,
  PKCE, `<scheme>://auth/callback`), the native layer posts the exchange itself with
  `X-Capybara-Csrf: 1`. The cookies land in the native cookie store.
- **Native requests** send the cookies through the platform's HTTP stack and add
  `X-Capybara-Csrf: 1` to every write.
- **The native layer is the only refresher** (designer's call). On `auth.required` with a refresh
  cookie present, the app calls `POST /api/v1/auth/refresh` once (one refresh in flight per
  profile, other requests wait for it) and retries; on `auth.refresh_race` it retries with the
  cookie the winner set. A web page inside the app never refreshes itself: when the Shell
  environment offers `session@1`, the web's refresh path calls `session@1.refresh()` instead of
  `POST /api/v1/auth/refresh`, and the shell answers once its own refresh has finished and the
  new cookies are in the WebView's store (new capability, §12).
- **One store** (designer's call; replaces the per-deployment data stores of the mobile app spec
  §4.3 and §15.1–15.2). Profile WebViews use the default WebView store. Android: React Native's
  networking cookie handler and the default WebView use `android.webkit.CookieManager`, so they
  share once the named WebView profiles (`MULTI_PROFILE`, `DataStores` / `SingleStoreCleaner`)
  are dropped. iOS: the URL session uses `HTTPCookieStorage.shared` and the WebView uses
  `WKWebsiteDataStore.default()`'s `WKHTTPCookieStore`; because only the native layer refreshes,
  the copy runs one way: the profile origin's `cap_*` cookies are written into the WebView store
  before every load and after every native refresh. Cookies are host-only, and web storage is
  per origin, so deployments stay apart without separate stores.
- **Removing a profile or signing out** calls `POST /api/v1/auth/logout` natively, deletes that
  origin's cookies from both stores and its website data (iOS `WKWebsiteDataStore.removeData` for
  records of that host; Android `CookieManager` and `WebStorage.deleteOrigin`), and removes its
  push registration (mobile app spec §9.3).
- **Two accounts on one deployment** are not supported in the app (designer's call): adding a
  second profile on an origin that already has one is refused.
- **Kernel change:** none to the guard or the exchange; only who calls it moves. The phase 0 spike
  proves the one-way copy and a web request racing a native refresh (§13). If it fails, the
  fallback is a kernel change (the access token accepted as `Authorization: Bearer` for an app
  session), brought back to the maintainer as a design amendment.

Nothing native logs or stores a code, verifier, cookie or token outside the platform cookie store.

## 6. Version skew: the app protocol

- `GET /api/v1/meta` gains `protocols.app: { min, max }` (integers), as `protocols.device` does
  today. The kernel's `max` is the app protocol it implements; `min` is the oldest it still
  serves.
- The app is built against one protocol range `[appMin, appMax]`. On discovery and on every
  launch it compares: if the ranges overlap, the profile is **native**; otherwise the profile is
  **web mode**: the whole deployment opens as the responsive web in a full-screen WebView with
  the sign-in (the behavior of today's Capacitor app, minus Capacitor), with a one-line notice
  ("this deployment needs a newer app" or "this deployment is older than the app supports").
- A breaking change to anything in the app contract (§7) bumps the kernel's protocol; additive
  changes do not. Before 0.1.0 the app and the kernel move in lockstep and `min = max` is fine;
  the mechanism exists so that the first store release after 0.1.0 does not break older
  deployments.
- A kernel without `protocols.app` (every kernel before this change) is web mode.

## 7. The contract: `@capybara-hq/app-api`

The clients repository may depend only on published core packages. Today the kernel's request
schemas are spread over controllers (some inline: the conversation create and message bodies, the
approval decision); responses are TypeScript types in the services, except the conversation event
union, a zod schema (`conversations/events.ts`, `ConversationEventSchema`) that imports from
`@capybara-hq/plugin-sdk` and from kernel modules (`AgentDefinitionSchema`, `ORG_ROLES`, the
sandbox modes). The web turns raw events into what a person sees in about 5,000 lines
(`apps/web/src/lib/timeline.ts`, `process.ts`, `live-drafts.ts`, `stream.ts`, `partial-json.ts`).

- **New published core package `@capybara-hq/app-api`** (designer's call): the zod schemas of the
  requests **and responses** of the routes the native pages use (§8, §10), the conversation event
  union the stream sends, the stream frame names, the **timeline builder** (below) and
  `APP_PROTOCOL` (the integer of §6). It depends on `@capybara-hq/plugin-sdk` only (published, for
  `ContentBlock` and the other SDK pieces the event union uses); the kernel-side pieces the union
  needs (`AgentDefinitionSchema`, `ORG_ROLES`, the sandbox modes) move into it, and the kernel
  imports them from there.
- **The timeline builder is shared, not rewritten** (designer's call). The web's pure functions
  that turn events, drafts and deltas into the displayed timeline (process blocks, sub-agents,
  partial tool input) move into `app-api` as pure functions with their tests. The app uses them
  from the package, and so does `apps/web` (decided 2026-12-02: `apps/web` may depend on
  `@capybara-hq/app-api`, the HTTP contract, besides `design`; a generated copy cannot carry the
  event types, which use `plugin-sdk`). The web's hand-written mirror of the event types
  (`apps/web/src/lib/conversations.ts`) is replaced by the package's types, so a kernel change to
  the event format fails the web's typecheck. The timeline builds design view-model types
  (`ToolRowData`, `SubagentRowData`, `DiffData`, …) and calls a few design helpers; the package
  owns its own copies of those types and helpers, and a web type test asserts they stay
  assignable to design's. The native app only renders the timeline items; no event
  interpretation lives in the app.
- **The event log stays the replay source.** Moving the event union's schema into the package
  changes where it is written, not what it is; the zero-drift fixture tests run before and after
  the move (replay-evals skill). Adding an event type is additive for the protocol (the app shows
  it as a web row, §8.5); changing or removing one is breaking.
- **The kernel imports these schemas** for those routes (DTOs via `createZodDto`), so the contract
  has one source. The inline bodies move into the package. A kernel test asserts that the
  responses of those routes parse with the package's response schemas (a contract test per route,
  on the integration app).
- **What the person may do is in the response** (designer's call). Where a list or detail the
  native pages use does not already say whether the person may switch or act on an item, the
  response gains an additive field (for example `actions: { switch: boolean }`), computed by the
  kernel with the same rule its guard applies. The app never derives permissions from the role.
  New fields are allowed; new routes are not needed (§10).
- **Public API report**, as the SDK: `pnpm gen:app-api` writes the report; changing it needs a
  changeset bumping `@capybara-hq/app-api` (`check:api-changeset`). A breaking change also bumps
  `APP_PROTOCOL`; the report check fails when a breaking change (a removed field, a narrowed
  type) lands without it (designer's call: detected from the report diff, as the SDK check does).
- The app pins an exact version, like `plugin-sdk` today.

## 8. Native pages: conversations

### 8.1 Navigation

- Native stack navigation (Expo Router on `react-native-screens`, designer's call). The chat-first
  model of the interaction model spec stays: home is the new conversation; a top-left menu button
  opens a drawer with the conversation list and the sections; no bottom tabs on ordinary phones.
- The iPhone Duo strip (mobile app spec §6.1, interaction model §10) is drawn natively by the app
  itself now (the strip host moves from the Capacitor shell into an Expo module); the sections it
  shows are the native pages'.
- Deep links and push taps (`path`) resolve through one route table in the app: a path a native
  page serves opens it; any other path of the profile's origin opens in a WebView (§9).
- **The org** (designer's call). Every route of §8 and §10 is under `/api/v1/orgs/:orgId`. A
  profile remembers its current org; the first launch takes the org the web would land on (the
  same rule as the web's default org for the person). The account sheet lists the person's orgs
  and switches; switching resets the native stack to the new conversation. A path that names
  another org of the person switches to it first; an org the person is not in shows the
  not-found state. An org that is not ready (the web's setup layout) opens the web's `/` in a
  full-screen WebView until it is ready.

### 8.2 New conversation and the list

- New conversation: agent picker (from the agents list), composer with attachments (the file
  library upload: `POST /files`, presigned PUT, `POST /files/:id/finalize`), model and effort
  where the web offers them. `POST /conversations` with `clientMessageId` (retries are safe).
- A `draft` can be passed in (the "ask the agent" path, §10.2), as the web's `/?draft=`.
- List: `GET /conversations` and `/conversations/groups`, native list with pull to refresh,
  swipe actions where the web has the action.

### 8.3 The conversation

- History `GET /conversations/:id/events`, live `GET /conversations/:id/stream` with
  `Last-Event-ID` (SSE over a streaming `fetch`, designer's call; React Native has no
  `EventSource`). The stream closes when the app goes to the background and resumes from the last
  seq on return. Drafts (`draft`, `delta`) render live.
- Send (`POST …/messages`), queue, abort, approvals (`POST /approvals/:id/decision`, secure input
  as an approval of kind `secure_input` with a native secure field), questions
  (`POST /questions/:id/answer`).
- Rendering: user and assistant messages (Markdown, code blocks), process blocks (tool calls,
  collapsed as on the web), sub-agents, approvals, questions, file cards, image results.
- The composer is native and follows the keyboard (interactive dismiss, attachment sheet).

### 8.4 Agents and the inbox

- **Agents:** the list and an agent's detail (description, skills, connectors, its pending
  entries) from the agents routes; start a conversation with the agent; create an agent from a
  template where the web allows members to. Editing an agent's definition opens the web page in a
  WebView or goes through "ask the agent" (§10.2). The `agent.detail.section` L1 contributions are
  reached as in §8.5.
- **Inbox:** the list (`GET /inbox`), item actions (`POST /inbox/items/:id/actions/:actionId`),
  dismiss, and the approvals and questions waiting for the person, decided natively (the same
  calls as in the conversation). This is where a push lands (mobile app spec §9.5). There is no
  read state in the kernel; the app adds none.

### 8.5 Everything a native page cannot draw

- **Plugin and web-only content in a conversation**: an embed, the HTML render, a file preview, a
  `ToolResult.card` of a kind the app does not draw: a native card (title, icon, kind) that opens a
  WebView sheet on the web page that shows it (§9.2).
- **An event type the app does not know** (a newer kernel inside the protocol range added it): a
  neutral row "在网页中查看" that opens the conversation in a WebView at that event. Never
  dropped silently (§4 anti-goal).
- **L1 conversation panels** (`conversation.panel`, `conversation.properties.section`): one native
  "panels" entry on the conversation page, listing the panels the org has; each opens in a
  WebView sheet.

## 9. WebView pages

### 9.1 The WebView

- **The app's own native WebView view** (designer's call: the Capacitor shell's gated WebView,
  moved into an Expo native view, not `react-native-webview`): it keeps the origin gate of the
  mobile app spec §5.3 / §15.3 (the shell object only in the top frame at the profile's exact
  origin; frames and other origins get nothing) and gives the app control of the cookie copy of
  §5.
- **Presentation.** A sheet for a single item (a preview, a panel, an embed) and a pushed page for
  a whole web page (settings, a plugin page), both with a native close / back.
- **Frameless web.** The web renders a page without its App Shell frame (no drawer, sidebar,
  header nav) when the Shell environment says so: a new field `frame: "none"` in the shell
  envelope (designer's call; layout spec §9). The page keeps its own template and actions.
- **Appearance.** The shell envelope carries the app's light / dark choice; frameless pages in
  the app render with the platform's default tokens and ignore the org theme (decision 7).
- **Shell capabilities per mode** (designer's call):

  | WebView | Capabilities |
  |---|---|
  | A frameless page in a native profile | `session@1`, `openExternal@1`, `share@1`, `haptics@1`, `menu@1`, `chrome@1` (appearance, `ready`) |
  | Web mode (§6) and an org not ready | the full set of the mobile app spec §5.1 (`signIn@1`, `openExternal@1`, `chrome@1`, `haptics@1`, `share@1`, `menu@1`, `nav@1` on the Duo, `profiles@1`, `push@1`) plus `session@1` |

  So the gated WebView module carries every capability the Capacitor shell has today; in a native
  profile most of them are simply not offered, because the native pages own navigation, profiles,
  sign-in and push.
- **Navigation out.** A link inside the WebView to a path a native page serves closes the WebView
  and opens the native page (same route table as §8.1); other origins open in the system browser
  sheet, as today.

### 9.2 Which web pages

| Opened from | Web page |
|---|---|
| Personal settings, organization settings | `/account/*`, `/settings/*` |
| A plugin page, an `org.page` entry | `/p/<plugin>/<id>` |
| "Configure" on a management item (§10) | that item's web page (`/connectors/<id>`, `/channels/<id>`, `/plugins/<itemId>`, `/extensions`) |
| An L1 panel, a file preview, an embed, the HTML render | a new frameless web route that renders exactly that one surface (designer's call: one route group, e.g. `/embedded/conversation/<id>/panel/<contribution>` and `/embedded/files/<id>/preview`; exact paths in the plan) |
| A web-only event row | `/chat/<id>` scrolled to the event |

**The desktop-only gate.** `/settings`, `/plugins`, `/extensions`, `/channels` are desktop-only on
touch today (`DESKTOP_ONLY_PREFIXES`). Inside the app's WebView (frame `none`) they render
(designer's call: the maintainer accepted older pages in a WebView); in a mobile browser the gate
stays. `/evals`, `/trajectories`, `/admin` stay desktop-only everywhere, and the app never opens
them.

## 10. Native pages: management (view and switch)

### 10.1 What each page shows and switches

| Page | List / detail | Switch (route exists today) |
|---|---|---|
| Skills | `GET /skills`, `/skills/:id` | org on / off: `PUT /components/skill/:id/switch` |
| Connectors | `GET /connectors`, `/:id`, with `setup` (`needs_config` shows as 待配置) | `PATCH /connectors/:id` `status`; per tool on / off |
| Automations | `GET /automations`, `/:id`, `/:id/runs` | pause / resume, run now |
| Files | `GET /files`, `/:id`; download `?as=url`; upload as §8.2 | delete where the web offers it |
| Devices | `GET /devices`, `/:id` (online, instance status) | none today (device service start / stop has no kernel route; the plan checks the web's service control and either reuses its route or leaves the device page read-only) |
| Channels | `GET /channels`, `/:id` | `PATCH /channels/:id` `status` |
| Plugins | `GET /catalog`, `/:itemId` | `PUT /catalog/:itemId/switch`, with the preview-then-`confirm` step shown natively |
| Extensions | `GET /extensions` | `PUT /extensions/:extension` (preview then confirm); per tool `PUT /extensions/:ext/tools/:tool` |

- Switches appear only where the person's role allows them (the roles-everywhere rule: no refused
  actions shown). A switch the kernel answers with a confirm preview shows the preview natively
  (what will stop working) before the confirming call.
- No new kernel routes for these pages (designer's call); a missing switch is simply absent.

### 10.2 "Ask the agent" and "Configure"

Every management detail page has two actions where configuration is needed:

- **Ask the agent** opens a native new conversation with a draft naming the item and the page
  ("帮我配置连接器 <name>…"), not sent; the person edits and sends. The agent acts through the
  `Platform` tool with the person's permissions.
- **Configure** opens the item's web page in a WebView (§9.2).

## 11. The app

- **Repository:** `clients/apps/mobile` is replaced by the Expo app (pre-0.1.0: no compatibility
  with the Capacitor app; its native modules move into Expo modules: browser sign-in, push, the
  Duo strip host, the gated WebView, managed configuration, the cookie bridge; the per-deployment
  data stores, `DataStores.swift` and the Android named profiles / `SingleStoreCleaner`, are
  dropped, §5). `packages/shell`
  stays the home of shared pure logic (address normalization, `/api/v1/meta` parsing, PKCE,
  callback checks, the zh / en catalog).
- **Brand and builds:** `brand.ts` stays the only brand file; `app.config.ts` reads it.
  `expo prebuild` generates the native projects in CI; builds run on the existing GitHub Actions +
  fastlane pipeline (designer's call: no Expo cloud account needed, so forks need no extra
  service). The fork guide is updated.
- **UI:** a small React Native component set in the app (lists, rows, switches, sheets, composer,
  message rendering) built on the touch token values of the interaction model spec (type sizes,
  targets ≥ 44, rows 52–56, round floating buttons 48, composer pill ~60, no dividers or card
  borders); system font for UI, mono for code. The values are copied from the design spec with a
  pointer to it (designer's call; the clients repository cannot import `@capybara-hq/design`).
- **Push:** the kernel side is unchanged. In a native profile, registration is the app's own
  native code (the in-context permission ask lives in native pages: the first time the inbox has
  something waiting, or from the notification settings); in web mode the web keeps asking through
  `push@1` as today. Either way the registration is posted to `POST /api/v1/me/push-registrations`
  over the session. Tapping a push opens its `path` through the route table (§8.1).
- **i18n:** zh and en through the shell catalog; the zh copy rules hold (平台 / 智能体, never 企业
  or `agent`).
- **Tests:** the clients repository's rules hold (no real Keychain / OS services, injected fakes);
  the contract package's schemas drive the fakes of kernel responses.

## 12. Core changes

- **New package** `packages/app-api` (`@capybara-hq/app-api`, published): schemas, the event
  union, the timeline builder and `APP_PROTOCOL` (§7), with its API report and changesets.
- **Kernel:** imports the app-api schemas for the routes of §8 and §10 (the inline bodies and the
  event union move there); contract tests; additive `actions` fields where a response does not say
  what the person may do; `protocols.app` in `/api/v1/meta`.
- **Web:** imports the timeline builder and the event types from the package (its own copies
  removed);
  `frame: "none"` rendering; the `/embedded/…` route group (§9.2); the desktop-only gate lifted
  for frameless app WebViews; app appearance in frameless pages; the refresh path calls
  `session@1.refresh()` when the shell offers it.
- **SDK:** the Shell environment envelope gains `frame` and the app appearance field, and a new
  capability `session@1` (`refresh()`: resolves after the shell's own refresh; no credential
  crosses) (designer's call: in `plugin-sdk` beside the existing shell types, `gen:sdk-api` and a
  changeset).
- **Docs:** the superseded paragraphs of the two earlier specs get an amendment note pointing
  here; `docs/architecture.md` and AGENTS.md list the new package and its edges; the clients
  repository's AGENTS.md replaces its Capacitor rules (the bridge rule becomes: no capability
  reaches a frame or another origin in the app's WebView).

## 13. Phases (designer's call)

0. **Spikes** (clients), results recorded here: the one-way iOS cookie copy with a web request
   racing a native refresh (`auth.refresh_race`, `session@1`), and the Android default store shared
   by React Native networking and the WebView; the gated WebView as
   an Expo native view on both platforms, with the frame and other-origin test page; SSE through
   streaming `fetch` with background / foreground resume; the Duo strip host as an Expo module on
   the Device Hub simulator.
1. **Core:** `@capybara-hq/app-api` (schemas, event union, timeline builder moved from the web,
   which then imports it), kernel schemas moved + contract tests + `actions` fields,
   `protocols.app`, frameless web + `/embedded/…` routes + gate change, shell envelope fields and
   `session@1`.
2. **App foundation** (clients): Expo app, profiles, sign-in, cookie bridge, web mode, the WebView
   pages, route table, push migration. The Capacitor app is removed at the end of this phase.
3. **Conversations, agents and the inbox** native (§8).
4. **Management pages** native (§10), "ask the agent".
5. **Duo strip, fork guide and release workflow**, then TestFlight / internal track.

## 14. Left to the builder

- Library choices beyond those named (Markdown renderer, list virtualization, keyboard handling,
  the streaming `fetch` client), chosen in phase 0 by measurement on device.
- The exact `/embedded/…` paths and how the web renders one slot contribution alone.
- The contract test harness shape and how the API report detects a breaking change.
- How the app caches lists between launches (memory only is acceptable).

## AGENTS.md rules touched

- **Dependency direction:** a new package `@capybara-hq/app-api` that depends only on
  `@capybara-hq/plugin-sdk`; new edges `kernel -> app-api` and `apps/web -> app-api`
  (decided 2026-12-02: the web depends on `design` and the HTTP contract package); the
  repository map and `docs/architecture.md` list the package and its edges; `pnpm check:deps`
  gains its import rule.
- **Public API reports:** changing `@capybara-hq/app-api`'s public API means `pnpm gen:app-api` plus
  a changeset bumping it (`check:api-changeset`); a breaking change also bumps `APP_PROTOCOL`.
  The Shell environment fields (`frame`, appearance) are an SDK change: `pnpm gen:sdk-api` and a
  changeset.
- **Kernel:** request bodies now inline in controllers move into the package and stay
  `createZodDto` DTOs; responses of the app routes get contract tests.
- **Runtime and replay:** the conversation event union's schema moves into the package unchanged;
  the zero-drift fixture tests run before and after the move.
- **Sign-in / sessions:** no guard change; inside the app only the native layer refreshes, and the
  web delegates through `session@1`.
- **Web UI / mobile and shells:** a frameless mode read from `window.capybaraShell` (never the
  user agent); `DESKTOP_ONLY_PREFIXES` no longer applies inside a frameless app WebView for
  `/settings`, `/plugins`, `/extensions`, `/channels`; new `/embedded/…` pages follow the page =
  template + design components rule.
- **Extension UI:** plugin UI (L0–L3) does not run in native pages; L1 contributions are reached
  through frameless web pages in the app.
- **Platform tool:** no new kernel routes, so no new operations; `/api/v1/meta` stays excluded as
  today.
- **Before 0.1.0:** the Capacitor app is replaced without a compatibility path; the protocol range
  exists for after 0.1.0.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
