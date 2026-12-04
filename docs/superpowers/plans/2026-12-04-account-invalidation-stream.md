# Account invalidation stream implementation plan

This plan implements the [account invalidation stream design](../specs/2026-12-04-account-invalidation-stream-design.md)
for [#1336](https://github.com/capybara-hq/core/issues/1336). Follow-up: [#1362](https://github.com/capybara-hq/core/issues/1362)
(the same per-account cap on the existing streams), right after this lands.

## Sequence and common gates

Three PRs, each on a fresh worktree via `pnpm wt:new <branch> --from origin/main`. K1 lands first. K2
and W1 start once K1's hint and route shapes are on main; they touch disjoint files and run in
parallel. Each PR:

- opens as a draft and goes ready when `pnpm verify --fast` and the touched tests pass;
- uses Conventional Commits and a changeset for every affected published package (the kernel image
  is `@capybara-hq/capybara`, the web is `@capybara-hq/web`);
- adds new unit or container tests to their checked-in lists in the same change;
- runs `pnpm check:platform-ops` and the platform parity test whenever a route changes.

K1 and K2 are trust-boundary work (stream authorization, cross-org isolation, multi-replica
delivery). Each gets an independent review on the most capable model before it goes to the
maintainer.

## K1. Kernel: hints, the stream and the cap

Branch `feat/1336-me-stream`.

- [ ] `packages/kernel/src/invalidation/hints.ts`:
  - the strict zod `Hint` schema (`kind` only; extra fields rejected);
  - topic builders `acctTopic`, `orgRoleTopic`, `orgCapsTopic` and `PLATFORM_ADMINS_TOPIC`. They take
    typed server-side values only (account id, org id, role enum); none takes a request object.
- [ ] `InvalidationHints` (`@Injectable`, explicit `@Inject`):
  - `publish(topics, hint)`: validates the hint, publishes on `KERNEL_BUS`, logs and swallows failures;
  - `publishAfterCommit(topics, hint)`: wraps `afterCommit`.
- [ ] Two modules, so writers on every role can publish while only the api role streams:
  - `InvalidationHintsModule` (`invalidation/invalidation-hints.module.ts`) provides only
    `InvalidationHints`. `KernelModule` imports it on every role (api, worker, gateway), and K2's
    writer modules import it themselves.
  - `MeStreamModule` (`MeStreams` and its access read) is imported only by `ApiModule`, so a
    worker-only or gateway-only process holds no stream machinery. The controller is listed in
    `ApiModule`'s controllers.
- [ ] `MeStreams`, modelled on `ui/ui-stream.ts`:
  - per-connection subscriptions and timers;
  - the heartbeat (`runtime.sseHeartbeatMs`);
  - the recheck (`runtime.sseRecheckMs`): first `credentialCheck`, then membership, role, account
    status and the super admin flag in one query;
  - topic recompute on recheck: unsubscribe dropped topics, subscribe new ones, and send the
    `capabilities` and `inbox` refetch hints on an upgrade (`platform-inbox` on gaining super
    admin);
  - `event: error` and close on a lost membership, a disabled account or a revoked credential;
  - a 64 KiB backlog cap, plus `closeAll` on shutdown.
- [ ] The per-account cap: a replica-local map from account to that account's connections ordered
  by open time. On open over `runtime.meStreamMaxPerAccount`, send `event: closed {"reason":"superseded"}`
  to the oldest and close it.
- [ ] Config `runtime.meStreamMaxPerAccount` (positive integer, default 8, hot). Follow the
  adding-config skill and regenerate `docs/config.md`.
- [ ] Route `GET /api/v1/orgs/:orgId/me/stream` in a `MeStreamController` under `ApiModule`. It is
  open to any org member (guests included); the org guard sets the org scope. Add the
  `platform/exclusions.ts` entry: "Server-sent event stream of inbox and request invalidations".
- [ ] Tests:
  - unit, `invalidation/hints.unit.test.ts`: the schema rejects extra fields, the topic builders,
    and the role-topic sets per role (guest → none, member → member, admin → member and admin,
    owner → all three). Add it to the unit list.
  - integration, `test/invalidation/me-stream.test.ts`, one app:
    - delivery per topic family;
    - cross-org isolation;
    - forged query, headers and `Last-Event-ID` never reach the admin topic;
    - a guest gets only its account topic;
    - within one recheck interval, with a short `sseRecheckMs` in the test config:
      - membership removal closes the stream;
      - account disable closes it;
      - session revocation closes it, and so does token revocation;
      - an admin → member downgrade drops the admin topic;
      - a guest → member upgrade adds the member and caps topics and sends the refetch hints;
    - the cap supersedes the oldest stream;
    - a rolled-back transaction publishes nothing.
  - dual-replica, `test/invalidation/me-stream.dual.test.ts`, in the container project and its list:
    a publish on replica A reaches a stream on replica B.

## K2. Kernel: publishers

Branch `feat/1336-hint-publishers`, after K1.

- [ ] Catalog requests: publish after commit from
  - the inserts in `requests.service.ts` (`writeItemRequest`, `writeNetworkRequest`,
    `writeEnableRequest`, `writeImportRequest`) and `agents/pending-connector-requests.ts`;
  - `writeDecision` and dismiss;
  - `settleRequestRows` and `cancelEnableWhere` in `enable-requests.ts`.

  Topics: the requester and followers from the rows, plus `org-role.<org>.admin`. Deployment-stage
  rows also get `platform-admins`. One publish per affected org and topic set; rows are batched.
- [ ] Tool approvals (`tools/approvals.service.ts`), on insert and decision: `requested_for`, or the
  `approver_role` topic.
- [ ] Personal inbox items (`inbox/inbox-items.service.ts`), on post, resolve, close and dismiss:
  the item's account.
- [ ] Org notices (`inbox/org-notices.ts` `addOrgNotice`) and the skill change writers: the admin
  role topic. Automation offers (`automations/events/acceptance.ts`): the person.
- [ ] Capabilities: bridge the existing `catalog.org-intent-changed` emit, and the extension
  (`extensions/org-config.ts`), model (`models/enablement.ts`) and connector
  (`tools/connectors.service.ts`) switch writers, to `org-caps.<org>`. A deployment-wide change
  publishes per affected org, from the org set the writer already computed.
- [ ] Platform notices (`inbox/platform-notices.ts`): `platform-admins`.
- [ ] Tests. Integration, `test/invalidation/publishers.test.ts`, one test per family through a real
  write and an open stream, asserting the exact hint kind and the absence of hints on other topics.
  Extend `enable-requests-rls.test.ts` with one enforce-mode publish (decide → requester stream).

## W1. Web: the shared stream and invalidation

Branch `feat/1336-web-invalidation`. It can start after K1, in parallel with K2.

- [ ] `apps/web/src/lib/me-stream.ts`:
  - Web Locks holder election (`cap-me-stream-<orgId>`), with the `EventSource` on
    `/api/v1/orgs/<orgId>/me/stream` through the existing proxy;
  - a `BroadcastChannel` relay to the other tabs, with a per-tab fallback when either API is missing;
  - strict parsing of the kind-only hint, dropping anything else;
  - `onReconnect` and foreground handling (as in `lib/stream.ts` `onForeground`);
  - no reconnect after `superseded` until the next foreground;
  - a terminal close on `event: error`.
- [ ] `useInvalidationStream()` in the app shell (`AppFrame`): it maps kinds to the key sets of
  spec §3, reusing `enableAskKeys` and `inboxChangeKeys`, coalesces in a 250 ms window, and calls
  `invalidateQueries`. It exposes a `connected` state.
- [ ] Polling: the nav's inbox-count interval (`components/shell/nav.tsx`) and the desktop shell's
  inbox poll (`lib/use-shell-notifications.ts`) pause while `connected` and resume on disconnect.
  The `live` freshness class stays.
- [ ] Tests, in `apps/web/test/me-stream.test.tsx`:
  - the key sets per kind and burst coalescing;
  - polling pauses and resumes;
  - refetch on reconnect;
  - `superseded` behaviour;
  - holder election and relay with faked Web Locks and BroadcastChannel, plus the fallback;
  - an extra hint field is dropped.

  e2e: extend `apps/web/e2e/ask-to-turn-on.spec.ts` so the member's open picker shows the model as
  selectable after the admin approves in the other context, without reopening or reloading.
- [ ] AGENTS.md **Web UI**: add the sentence from the spec's rules section. Update the
  writing-web-ui skill (freshness and the invalidation stream) and the writing-kernel-api skill
  (`InvalidationHints` next to `afterCommit`).

## Acceptance

- Kind-only hints; topics built only from server identity; no cross-org delivery.
- Revocation within one recheck interval for every case in spec §5.
- The cap behaves as specified.
- Multi-replica delivery is proven by the dual-replica test, and a rollback publishes nothing.
- The web keeps one stream per browser per org and pauses polling while connected. The e2e test
  shows a picker updating live after an approval.
- `pnpm verify --fast`, CI green, an independent review for K1 and K2, then #1362 starts.
