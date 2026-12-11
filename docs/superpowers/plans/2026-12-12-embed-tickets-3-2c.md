# 3.2c: surface-scoped embed tickets with no `/api` authority

Implementation note for plan task 3.2c of
[the extension permission model plan](2026-12-04-extension-permission-model.md), from
[the design](../specs/2026-12-04-extension-permission-model-design.md) ("UI, themes and embeds":
embed tickets are scoped to their surface and carry no kernel API authority). Refs #1519.
It builds on 3.2a (#1846: declared routes and `embed` access) and 3.2b (#1852).

## 1. Where we are

- **One token, one extension.**
  - The kernel signs embed tokens statelessly (`ui/embed-token.ts`, HMAC under the keyring-derived key `capybara-embed/1`, 300 s).
  - Three issuers:
    - org: `POST /api/v1/orgs/:orgId/ui/embeds/:plugin/:id/token`;
    - platform: `admin-ui.controller.ts`;
    - share: `share-previews.controller.ts`.
  - The claims name the `contribution` the token was minted for.
  - `verifyEmbed` re-checks the present on every request: the extension is on, the person is still a member, the current role meets the slot's `minRole`, the share is still live.
- **Not bound to a surface.** Any `embed` route of the extension accepts any valid token of that extension. The writing-extensions skill says so and asks handlers to check `caller.contribution` themselves.
  - Example: a token minted for a guest's `conversation.panel` embed works on the routes the same extension wrote for its `org.page` embed. The guest's role is checked against the panel's slot, not against what those routes serve.
  - A share token is limited to `file.preview` contributions, but within the extension it is not limited to the previewer's own routes.
- **No `/api` authority, but only by accident of shape.**
  - The `AuthGuard` looks a Bearer value up as an API token, and an embed token is not one, so it gets 401.
  - The `/plugin-ui` proxy forwards a Bearer only when it "looks like" an embed token.
  - Nothing names the ticket as a type the kernel refuses on purpose, and no test pins it (the plan's acceptance test, "a ticket is refused on `/api`", does not exist yet).

## 2. What 3.2c changes

### 2.1 Surface-scoped tickets

- **The route says which surfaces may call it.** An `access: "embed"` route in `permissions.http` must declare `surfaces`: the ids of the manifest's `kind: "embed"` contributions whose pages call it, at most 16.
  - It is required on `embed` routes and refused on every other access level.
  - Each id must be an embed contribution of the same manifest.
  - Like a route's other facts, it is bound to the revision, enforced by the kernel and shown in
    the review beside the route, but it is not part of the permission key or the review hash: it
    requires no approval of its own (coordinator decision B, below).
  - Checks run in `httpRouteProblems` (SDK) and in kernel admission; the cross-check against `ui` runs in `validateNormalizedPermissions`, which sees both.
- **The kernel enforces it.** `embed` access resolution (`routes/auth.ts`) accepts a ticket only when `claims.contribution` is in the route's `surfaces`, after `verifyEmbed`'s live checks.
  - Otherwise the answer is 401 `auth.required`, the same as for an invalid ticket, so the route does not reveal which surfaces exist.
  - A share ticket also needs its contribution to be a `file.preview` (unchanged), so its reach is that previewer's routes only.
- **Handlers no longer need to check `caller.contribution` for scope.** It is still passed, for an extension that serves several surfaces from one route.
- **`ctx.ui.verifyEmbedToken(token, opts?)`** gains an optional `{ surfaces: string[] }` that applies the same check, for an extension that verifies a ticket itself on a `public` route, as preview-fake does in tests.
  - Without it, the behaviour is today's. The skill recommends declaring an `embed` route instead.

### 2.2 No `/api` authority, by construction

- **A typed ticket.**
  - Format: `cap_emb_<base64url claims>.<base64url MAC>`.
  - Signed under a new key derivation, `capybara-embed-ticket/1`, so no pre-3.2c token verifies after the deploy. They live 300 s, and the web bridge re-mints on its next renewal.
  - The claims gain a `v: 1` field. Unknown fields are refused, as today.
- **`AuthGuard` refuses tickets explicitly.**
  - A `Bearer cap_emb_…` on any `/api` route answers 401 with a new code, `auth.embed_ticket`: "An embed ticket is only valid on the extension's own routes."
  - The guard checks this before any token lookup, so a ticket never costs a database read on `/api` and never reaches the API token path.
  - The other raw routes that take a Bearer (the git gateway, the device routes) refuse the prefix the same way.
- **The `/plugin-ui` proxy** forwards an `Authorization` header only when it is a `Bearer cap_emb_…`, an exact prefix check instead of today's shape heuristic. The dispatch's `stripKernelAuthorization` still keeps `cap_pat_` and `cap_svc_` from handlers, and since 3.2a no `authorization` header reaches a handler at all.

### 2.3 Names and files

- **Kernel**: `ui/embed-token.ts` becomes `ui/embed-tickets.ts` (`EmbedTickets`, `EMBED_TICKET_TTL_SECONDS`), as the plan names it. The issuers and `verifyEmbed` follow.
- **SDK**: proposal, keep `EmbedClaims`, `VerifiedEmbedClaims` and `ctx.ui.verifyEmbedToken` as they are. Renaming them to "ticket" changes every embed plugin and its tests for a word, and the docs can say "embed ticket (`verifyEmbedToken`)". Decision 3 below.
- **No change to the isolated path**: `embed` routes are verified on the kernel side (`route.verifyEmbed`), and `verifyEmbedToken` stays unsupported inside an isolated child.

## 3. Interactions

- **3.2b stream deadlines** keep using the ticket's `exp`.
- **The web bridge** (`embed-bridge.ts`) only passes the ticket along and needs no change. The web host's embed mint call is unchanged.
- **Plugins** (a PR on the plugins repo after the SDK rc):
  - example-board: its 6 `embed` routes declare `surfaces: ["board", "board-conv"]`;
  - browser: its 8 routes declare `["browser"]`;
  - file-preview: no `embed` routes, so nothing changes.
  - Core fixtures that change: `fake-embed`, `preview-fake`, `route-access`, `ui-slots`.

## 4. Multi-replica and AGENTS.md rules touched

- Still stateless, and the key is the same derivation on every replica. No new state, timers or tables.
- **AGENTS.md "Extension UI"** ("embed tokens never valid for `/api`") keeps its meaning; the line changes to "embed tickets (`cap_emb_`) are surface-scoped and refused on `/api`" without growing the file.

## 5. Tests

- **Unit:**
  - the ticket codec: prefix, `v`, the old format refused, the key separation from `capybara-embed/1`;
  - the `surfaces` validation (missing on `embed`, present on another access level, unknown id, not an embed contribution, over 16).
- **Integration:**
  - **A ticket is refused on `/api`** with `auth.embed_ticket`, on a member route, an org admin route, a super admin route and `GET /api/v1/me`, with no API token lookup made (spied);
  - the git gateway refuses a ticket;
  - a ticket minted for surface A is refused (401) on a route that declares only B, and accepted on a route that declares both;
  - a share ticket works on its previewer's routes only;
  - `verifyEmbedToken` with `surfaces`.
- **Web:** the `/plugin-ui` proxy forwards only `Bearer cap_emb_…`. The e2e `embed-panel.spec.ts` still passes on the new format.

## 6. Delivery

One core PR, reviewed alone (trust boundary, high risk):

- SDK (`http-access.ts`, `permissions.ts`, `ctx.ts`) and the API report;
- kernel (`ui/embed-tickets.ts`, the three issuers, `routes/auth.ts`, `identity/auth.guard.ts`, the git gateway, `errors.ts`);
- web (`plugin-ui-proxy.ts`, en and zh copy for `auth.embed_ticket`);
- skills (writing-extension-ui, writing-extensions), the AGENTS.md line, and changesets (SDK, kernel, images).

The plugins PR follows the SDK rc. Until it lands, an official embed plugin would fail admission against a kernel with 3.2c ("`embed` route without `surfaces`"), so the release train is SDK rc, then plugins, then a core release, the same train as 3.2a.

## Decisions to approve

1. Surfaces are declared on the route (`surfaces` on `embed` routes, required) rather than on the
   contribution (`routes` on the embed contribution). The route is what the review shows, and the check happens where
   access is resolved.
2. A typed ticket (`cap_emb_`), a new key derivation (every outstanding pre-3.2c token stops at the
   deploy, at most 300 s of re-minting), and an explicit `AuthGuard` refusal `auth.embed_ticket`.
3. Kernel names become "ticket"; SDK names stay (`verifyEmbedToken`, `EmbedClaims`).
4. `verifyEmbedToken` gains an optional `surfaces` check; no route-less ticket use is forbidden.

## Approval (coordinator, 2026-12-12)

All four decisions approved, with these additions:

1. `surfaces` may name only `kind: "embed"` contributions of the same manifest. Another plugin's
   id, an id that does not exist, or a contribution of another kind is refused at review and at
   load, with tests.
2. Strict ticket parsing: the prefix, base64url and `v: 1` are all checked, and the MAC is compared
   in constant time. A token with the `cap_emb_` prefix and a wrong MAC also gets only
   `auth.embed_ticket` on `/api`, never another auth branch.
3. `surfaces` is required on `access: "embed"` routes: an older plugin without it has its embed
   routes refused on a kernel with 3.2c. The changeset states this breaking change. The train is
   SDK rc → plugins (example-board and browser add `surfaces`, in plugins#500 or a separate PR) →
   core, and the bootstrap and marketplace pins point at versions that declare `surfaces`.
4. One core PR, reviewed alone by 8634d152. It touches `routes/auth.ts` like 3.2b-1 and 3.2b-2, so
   it lands after 3.2b-1; I rebase it.

## Decision B (coordinator, 2026-12-12): what a review binds

Found while implementing: the 3.2a note, the SDK comment and the writing-extensions skill said a
route's `schema`, `body`, `headers`, `limits` and `response` were part of the review hash, but the
permission set kept only method, path and access, so they never were. Decision B:

- A route's permission key, and so approvals and grant continuity, stays method, path and access.
  Changing a route's access is a new key that needs review (tested in
  `route-review-continuity.test.ts`).
- Every other fact (`schema`, `body`, `headers`, `limits`, `response`, `surfaces`) is bound to the
  revision (the package's sha256), enforced by the kernel and shown in the review beside the route
  (access, surfaces, response, headers and limits, zh and en), but requires no approval of its own:
  none of them widens what the extension may do.
- The wrong statements are corrected in the 3.2a note, the SDK comment and the skill in the 3.2c PR.

