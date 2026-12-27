# writing-web-ui: Pages and the Query Cache

Part of [SKILL.md](../SKILL.md).

## Pages and the query cache (spec `docs/superpowers/specs/2026-11-03-web-query-cache-design.md`)

Every network read of the web app goes through TanStack Query (`@tanstack/react-query`). A first
load (a document request: opening a URL, a reload) is rendered on the server with its data and
paints complete; later navigations inside the app are client-side and read from the query cache.
A client navigation never runs the layout: a fresh entry makes no request, a stale one paints and
refreshes in the background, an uncached one shows the template's `loading` state.
The web-SSR spec (`2026-11-01-web-ssr-design.md`) still holds for the frame, the gates and session
changes; this spec replaces its "server page reads, view gets `initial`" model.

Every route is two files:

```
app/(app)/agents/page.tsx      server, thin: reads nothing, passes the route params to the view
app/(app)/agents/view.tsx      "use client": the gate, the reads (useQuery), the template
```

```tsx
// page.tsx (no "use client"; no kernel read: web-query-page-read)
export default async function AgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AgentView id={id} />;
}

// view.tsx
"use client";
export default function AgentsView() {
  const ws = useWorkspace();                  // admin pages: useAdmin()
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Agents orgId={ws.orgId} />;
}

function Agents({ orgId }: { orgId: string }) {
  const list = usePageQuery(agentsQuery(orgId));
  if (list.kind === "notFound") return <NotFound />;           // the segment's not-found.tsx
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  if (list.kind === "loading") return <ListPage header={header} variant="objects" loading />;
  return <ListPage header={header} variant="objects">{/* rows of list.data */}</ListPage>;
}
```

**The query layer** (`apps/web/src/lib/query/`):

- `client.ts`: one `QueryClient` per browser tab, one per server request (`lib/server/query.ts`,
  React `cache()`). No retry for a 4xx `ApiClientError`, at most one for `network`,
  `upstream_unavailable` and 5xx; `refetchOnWindowFocus: false`, `refetchOnMount` and
  `refetchOnReconnect` on; `gcTime` is TanStack's default. A signed-out 401 `auth.*` (after the
  refresh retry) clears the cache and goes to `/login?returnTo=<path>`.
- `keys.ts`: the only place keys are built (`web-query-keys`). Every key starts with its scope:
  `["org", orgId, …]`, `["account", accountId, …]` (`keys.account("self")` only for `me` /
  `maybeMe`), `["deployment", …]`. Add a builder next to its area's others; a key holds everything
  the answer depends on (route params, search params, the UI locale), so each filter set is its
  own entry.
- `freshness.ts`: each read names a class, never a number (`web-query-freshness`): `mine`
  (`Infinity`: `/me`, my tokens, identities), `orgConfig` (30 s: agents, models, connectors,
  skills, members, settings), `live` (30 s: inbox, conversation groups, queue, files, sandbox),
  `events` (`Infinity`: a conversation's log, which the stream appends to), `deployment` (30 s:
  the admin console), `unclassified` (0, the default nobody should keep).
- **The account invalidation stream** (spec `2026-12-04-account-invalidation-stream-design.md`
  §6): `useInvalidationStream(orgId)` (`components/shell/use-invalidation-stream.ts`), mounted
  once in `AppFrame`'s org frame, follows `GET /api/v1/orgs/:orgId/me/stream` through
  `lib/me-stream.ts`. One stream per browser per org: the tab holding the Web Locks lock
  `cap-me-stream-<orgId>` opens the `EventSource` and relays hints and its open state over a
  `BroadcastChannel` of the same name (another tab takes over when it goes away; without either
  API each tab opens its own). A hint is kind only (`inbox`, `requests`, `capabilities`,
  `platform-inbox`); a frame with any other field is dropped. Each kind invalidates its key set
  (`hintKeys`: the inbox keys, `enableAskKeys` plus `agentTemplates`, the pickers' reads plus
  `orgExtensions`, the admin inbox and deployment-stage requests), coalesced in 250 ms. A reopen
  after a drop invalidates every live key once (the first open refetches only stale ones, so a
  reload still reads nothing); any `event: error` frame is terminal whatever its code, and
  `event: closed` (superseded) stays down until the next foreground. While `connected`, the 30 s
  inbox polls (the nav's count, the admin count, the desktop shell's inbox) pause and resume on
  a drop; the queries keep their `live` class as the fallback. A new read whose data a hint kind
  covers joins `hintKeys`, never a poll of its own.
- `define.ts`: hook-free, because server layouts import it (`next build` rejects a server
  component that reaches a client hook; vitest and tsc do not). `defineQuery({ key, fn, freshness })` is the one way to declare a read, in
  `lib/query/<area>.ts`, wrapping the existing `lib/<area>.ts` loader (`fn` gets `{ signal }`).
  The same options object serves the server prefetch and the client hook; `useQuery({ ...q,
  enabled })` / `select` are fine. Views and components never call a kernel loader outside a
  `defineQuery` / `useAppMutation` `fn` (`web-query-no-direct-read`); pure helpers and the SSE
  opener are allowed.
- `routes.ts`: the route table, one entry per `page.tsx` under `(app)` / `(auth)`
  (`web-query-route-table`; patterns are string literals): `queries(ctx)` returns what the first
  paint needs from `ctx` (`params`, `search`, `me`, `orgId`, `locale`), gated like the view (a
  page a guest may not open reads nothing for a guest); `then(ctx, qc)` prefetches reads that need
  the first wave's answers (what the loaded agent's connectors name); `none: "<reason>"` for a page
  that reads nothing. `(app)/layout.tsx` and the `(auth)` layout run `prefetchRoute` for
  `currentPath()` beside the shell reads and dehydrate the cache (failed reads too, with their
  kernel code, so the view draws the error or not-found state on the first paint and does not read
  it again on mount). A client navigation never runs the layout.
- `page-query.ts`: `usePageQuery(q)` turns a page's main read into `loading` / `ready` (with
  `refreshing`) / `notFound` (a 404 wins even over cached data: an object deleted elsewhere is
  not shown) / `error` (`code`, `retry`; a failed background refetch keeps the cached data).
  Secondary sections are their own `useQuery` with their own section state (`retryOnMountOf`
  keeps a hydrated error from being read again on mount).
- `workspace.ts`: `useWorkspace({ min?, setup? })` / `useAdmin()` are the client gates, decided
  from the cached `/me` and readiness (`pending` until they answer; a route without `setup` goes home,
  `/`, while the org is not ready). `resetSession(qc, then)` cancels every read in flight, clears
  the cache and navigates in the same task: an org switch, create or leave and a sign-out go
  through it, then a full navigation (ruling R4), so nothing of the old org or account paints.
- **Mutations** are `useAppMutation({ fn, invalidates: (v, r) => [keys…], forgetsOnLeave?, onSuccess? })`
  from `lib/query/mutation.ts` (a `"use client"` hook module; any `lib/**` module importing a
  `use*` hook starts with `"use client"`, `web-lib-client-hook`): the
  listed keys are invalidated (awaited) before `onSuccess`; use `qc.setQueryData` where the answer
  is the new object. A delete that leaves its detail page lists the detail's keys in
  `forgetsOnLeave`: they are removed when the page unmounts (removing them earlier would read them
  again and flash not-found before the navigation), so Back never paints the deleted object. No
  `router.refresh()` after a mutation, except one that changes what the layout decided (org,
  readiness, sign-in), which goes through `resetSession`.
- **Polling** is `refetchInterval` on the query, never a hand-written timer. **Persistent
  components** (the sidebar's groups, the inbox count) stay mounted, so they refetch their stale
  queries on each path change themselves. The conversation's SSE stream appends to the cached
  events (`appendEvents`, unique and ordered by `seq`) and its `changed` frames invalidate the
  matching keys; on return it reopens from the cached last seq.
- **Live drafts and the composer** (run input spec 2026-11-07). Sending while a run is active is an
  interjection (`POST …/messages`, ↵ or ⌘↵); there is no queue UI, the bubble is placed where the run
  absorbed it (`待处理` until then) and only paused leftovers from before keep 继续发送. A streaming
  reply is a draft: after a reload or a conversation switch the page shows the current draft from the
  stream's `event: draft` frame (sent after the catch-up) and resumes from it; `GET …/runs/:runId/draft`
  only fills a gap the deltas reveal (`lib/stream.ts`, `lib/live-drafts.ts`); never the draft and its
  final message both.

**Status codes.** A missing object (a 404 read) is the page's not-found state inside the shell
with HTTP 200; an unknown route keeps `notFound()` and its 404 (`(app)/[...rest]/page.tsx`); the
kernel unavailable on a first load is the `KernelStarting` frame.

**Recipe for a page** (what every page of the migration did):

1. One `defineQuery` per kernel read in `lib/query/<area>.ts`, keys in `keys.ts`, the class from
   the table above.
2. The route entry: `queries(ctx)` with the first-paint reads, `then` for the dependent ones (or a
   dependent `useQuery` with `enabled` in the view when the first paint does not need it).
3. `page.tsx` reads nothing and passes the params; `view.tsx` gates with `useWorkspace` /
   `useAdmin`, reads with `usePageQuery`, passes the template's `loading` shape while it is
   `loading`, renders the segment's not-found component for `notFound` and the existing error
   state with `retry` for `error`.
4. Mutations through `useAppMutation` with their `invalidates`; polls as `refetchInterval`.
5. Tests (below), then `pnpm check:web-ui` and `pnpm exec vitest run apps/web/test/<file>`.

**Template loading states** (spec §7.1, `docs/design/spec.md` §5): a navigation to a page with
nothing cached draws the page's frame with skeletons in the loaded page's own boxes, so nothing
moves when the data lands. Pass the shape the page knows statically; a template guesses nothing:

- `ListPage loading`: `true`, or `{ rows?, stats?, table?: { label, columns, rowHeight?, framed? },
  keep? }` (`keep`: the children are the page's own sections, each loading for itself).
- `FormPage loading` (boolean) with `FormSection loading={{ fields: n | FieldShape[] }}` or
  `{{ items: ItemShape[] }}` (item rows in a flush card); `LoadingFormSection` when the section's
  title is not known either.
- `SettingsPage loading={{ sections?: [{ fields?, items?, title?, description? }], cards? }}`
  (`cards`: a stack of titled cards on the page ground, no section).
- `DetailPage loading={{ inspector?: true | { rows?, keyWidth? }, blocks?, content?: BlockShape[] }}`
  and `WizardPage loading={{ fields }} | {{ content: BlockShape[] }}`.
- `OverviewPage loading={{ stats?, sections?, keep? }}` (`keep`: the children don't depend on the
  data).
- `InboxPage loading`, `TracePage loading={{ spans?, stats? }}`, `AuthPage loading={{ fields }}`,
  `ConversationPage loading={{ thread?, title?, rightArea? }}`, `PageHeader loading`.
- Shapes (`templates/frame.tsx`): `FieldShape` (`control`: `input` / `textarea` / `select` /
  `segmented` / `radio-cards` / `radios` / `key-value` / `switch` / `text` / `item-group` /
  `list-editor`, plus `help`, `rows`, `pair`, `options`, `keyWidth`), `ItemShape` (`lines`,
  `lineSize`, `field`, `buttons`, `actions`, `list`), `BlockShape` (`lines` / `list` / `key-value` / `buttons` / `table` /
  `card`). Parts already cached render for real; only the missing parts are skeletons. One busy
  region per page (`aria-busy`); reduced motion draws static bars. `PendingState` stays for
  in-place loading after a person's action, never for navigation.

**Rules kept from web-SSR**: no `loading.tsx` (`web-ssr-loading-file`), no `"use client"` page
(`web-ssr-client-page`), params and query from the server props (`params`, `searchParams`, passed to the view), never
`window.location` during render (`web-ssr-location`; `// ssr-exempt: <reason>` covers a false
positive), a server page imports only the default export and types from `./view`
(`web-ssr-view-value-import`). Next's `staleTimes` is not configured, and Next's internal request
headers (`RSC`, `Next-Router-State-Tree`) are never read. `QUERY_PENDING` and `SSR_PENDING`
(`tools/checks/src/web-ui.ts`) are empty ratchets; new pages are never added to them.

**Tests** (`apps/web/test/support/query.tsx`):

- `renderRouteWithCache(path, routes, opts)`: a document load: the layout's prefetch (`/me`,
  readiness, the route's entry) runs against stubbed kernel routes on the server, the cache is
  dehydrated through JSON and the page renders inside the hydration boundary; `navigate(to)` is a
  client navigation under the same layout. Pair it with `expectNoFirstPaintFetch()` to assert the
  first render makes no browser read. `renderAuthRouteWithCache` is the same for `(auth)` pages.
- `renderRouteEmptyCache(path, routes, opts)`: a client navigation with nothing cached (or a
  seeded `opts.client`): the views read through `stubApi`; hold a route to assert the template's
  `aria-busy` loading state, then the data.
- Every page has the cases "a first render from the hydrated cache makes no browser read" and
  "an empty cache shows the template's loading state, then the data", and each mutation one
  "<mutation> invalidates <keys>" asserting the refetch.
- `apps/web/e2e/query-cache.spec.ts` counts the browser's `/api` GETs: back to a conversation
  within 30 s reads only its stream, after 30 s it paints at once and refreshes in the background,
  a rename updates the sidebar with one groups read, an org switch never shows the old org, a
  reload paints with no skeleton and no browser read, a navigation to an uncached page shows the
  template's loading state.
