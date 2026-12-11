# 3.2a Declared HTTP routes: table and auth — implementation note

Approved 2026-12-12 with corrections (marked "Correction" below); this was the approval draft for task 3.2a of [Wave 3.2](2026-12-04-extension-permission-model.md). Implementation
starts after maintainer approval. Basis: the [permission model spec](../specs/2026-12-04-extension-permission-model-design.md),
"Kernel-owned resources and declared HTTP", and the existing route contract,
[writing-extensions](../../../.agents/skills/writing-extensions/SKILL.md#extension-route-matching-semantics-ctxhttproute)
(spec `2026-11-15-extension-route-auth-design.md`). Refs #1519.

Shared files per the plan:
- 3.2a owns the test lists and the SDK API report.
- The SDK report is one stacked PR with the SDK changes of 3.2c and 3.2e.
- `docs/deploy/**` belongs to 3.2f.

## 1. Today

**Registration.** `ctx.http.route(method, path, handler(req: Request, caller: RouteCaller))`.
Each route must be listed in `permissions.http` as `{ method, path, access, purpose }`. Its
approval key is `permissions.http.<access>:<METHOD> <path>`.

**Kernel side.**
- `http/plugin-dispatch.ts` builds a find-my-way table from the registrations, in an encapsulated
  Fastify scope under `/plugins/<name>/…`.
- `http/plugin-route-access.ts` resolves the access in `onRequest`, before the body is read:

  | `access` | Who | Mounted at |
  | --- | --- | --- |
  | `public` | anyone; POST, PUT and DELETE throttled at 300/min per IP per extension | `/plugins/<name><path>` |
  | `embed` | an embed token of the extension; path under `/ui/` | `/plugins/<name><path>` |
  | `member`, `admin` | a personal access token (no cookies, no service tokens) and the org role; the extension enabled in the org | `/plugins/<name>/orgs/:orgId<path>` |

- The handler gets the raw body (1 MiB limit), no parsed params, and the request headers with
  kernel cookies (`cap_at`, `cap_rt`) and kernel tokens removed.
- The **response passes through unchanged**: every header, any `Set-Cookie`, and streaming.

**Isolation.** `permissions.http` is a `server`-realm key. A revision with routes therefore
runs in-process with full access: HTTP is **not isolatable today**.

**Use in official plugins** (plugins repo, current checkout): four plugins, 31 routes. Only
`public` and `embed` are used; `member` and `admin` appear only in core fixtures.

| Plugin | Routes |
| --- | --- |
| example-counter | `public`: `GET /count`, `POST /inc`, `POST /inc-later` (demo; JSON) |
| example-board | `public` embed shells and JS under `/ui/`; `embed` JSON APIs `/ui/cards`, `/ui/cards/:id`; `embed` SSE `/ui/events` |
| browser | `public` shell and JS; eight `embed` JSON APIs under `/ui/` (stream ticket, network hosts, handoff, loopback ports, site grants) |
| file-preview | `public` previewer shells `/ui/{code,zip,sheet,docx,pdf,svg}` and `/ui/assets/:file` |

- No official route is an OAuth callback or a webhook. Channel webhooks
  (`channels/webhook.controller.ts`) and OAuth callbacks are kernel routes.
- Parameters use only `:name`, with no wildcards. Two plugins parse params by hand from
  `req.url`.
- Only example-board streams, over SSE. Nothing upgrades to WebSocket.
- No plugin reads `cookie` or `authorization`, or sets `Set-Cookie` or `X-Frame-Options`.
  browser and file-preview set their own CSP (`sandbox …; frame-ancestors 'self'`).

## 2. Declaration format (SDK, permission catalog)

`permissions.http` entries gain fields. The approval key stays
`permissions.http.<access>:<METHOD> <path>`. `schema`, `body`, `headers`, `limits` and `response`
are bound to the revision (the package's sha256), enforced by the kernel and shown in the review
beside the route, but they do not require an approval of their own: they are not part of the
permission key or the review hash. Only a route's method, path and access are, so changing its
access is a new key that needs review. (Corrected in 3.2c, coordinator decision B, 2026-12-12; an
earlier version of this note said these fields were in the review hash, which the implementation
never did.)

```ts
interface HttpPermission {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;                      // §4 pattern rules
  access: "public" | "embed" | "member" | "admin";
  purpose: { zh: string; en: string };
  /** Validated by the kernel before the handler (§6). */
  schema?: { params?: JsonSchema; query?: JsonSchema; body?: JsonSchema };
  /** `json` (default for a body with `schema.body`), `raw` (exact bytes, e.g. a webhook signature). */
  body?: "json" | "raw";
  /** Request headers forwarded beyond the default set; never a privileged one (§5). */
  headers?: string[];
  /** Lower only: refused above the kernel default at review and admission. */
  limits?: { requestBytes?: number; responseBytes?: number };
  /** `unary` (default). `stream` (SSE, chunked) is served in-process now; isolated with 3.2b. */
  response?: "unary" | "stream";
}
```

**SDK binding: `registerRouter`.** It replaces `ctx.http.route`. Before 0.1.0 there is no
compatibility layer; the plugin train migrates.

```ts
ctx.http.registerRouter({
  "GET /count": async (req, caller, { params, query }) => Response.json(...),
  "POST /cards/:id": async (req, caller, { params, body }) => ...,
});
```

- Each key is a handler ID, exactly `METHOD path` as declared.
- It may be called more than once during `setup` (a plugin can bind routes from several
  modules); an undeclared key is an `ExtensionPermissionError` and a repeated key throws.
- A declared route with no handler answers 501 `extension.route_unbound`, and the review flags it.
- The handler keeps the Web `Request` and the verified `caller`. A third argument carries what
  the kernel already validated: `params`, `query`, and `body` (parsed JSON, or bytes for `raw`).
  Handlers stop parsing `req.url`.
- `check:extension-permissions` reads the router's keys in place of `route(...)` literals.

## 3. Kernel route table: `extensions/routes/table.ts`

- **Built from declarations.** The table comes from the **reviewed manifest declarations** of the
  serving revision, not from runtime registrations. A registration only binds a handler to an
  existing row.
- **Matcher unchanged.** Matching stays find-my-way with today's semantics: paths only, static
  before param, HEAD served by GET, trailing slash significant, the `/orgs/` and `/ui/` rules, the
  503 gate, and withdrawal by registration key. `plugin-dispatch.ts` keeps the Fastify scope and
  the response writing, and asks the table for the row.
- **Row contents.** The plugin, the declaration (access, schema, body mode, allowed headers,
  limits, response mode), the registration key, and the binding: an in-process handler or an
  isolated route callback (§7).
- **Rebuilds.** The table is rebuilt on the existing registry change events (`instance`,
  `registrations`).

## 4. Patterns and paths, refused at review and admission

The SDK validator, `capybara-plugin check` and kernel admission share one checker. It refuses:

- **Ambiguous patterns:** two declarations with the same method whose patterns are equal once
  param names are normalized (`/a/:x` and `/a/:y`). It also refuses a param mixed with static text
  in one segment (`/x-:id`), more than one wildcard, a wildcard that is not the last segment, and
  a param and a wildcard at the same position.
- **Path escapes:** `.` or `..` segments, `//`, `\`, `%` (no encoded characters in a pattern),
  control characters, non-ASCII, and more than 256 bytes.
- **Reserved prefixes:** the existing `/orgs/` and `:orgId` rules, and `embed` paths under
  `/ui/`.
- **Upgrades:** any declaration of an upgrade or WebSocket. Unsupported until 3.2b.

At request time the dispatcher refuses, with 400 `validation_failed` and before matching:
- a raw path with an encoded `/`, `\` or `.` segment (`%2f`, `%5c`, `%2e`);
- a decoded `..` segment.

## 5. Auth and the verified context: `extensions/routes/auth.ts`

`plugin-route-access.ts` moves here unchanged in behaviour. Default deny:
- A request reaches a handler only through a declared row whose access resolved.
- Unknown access is refused at review.
- The order stays: gate, match, authentication, authorization, throttle.

**Access levels.** These four stay. The kernel enforces each before the body is read.

| Level | Kernel check | Verified context (`caller`) |
| --- | --- | --- |
| `public` | none; unsafe methods throttled per IP (3.2b moves this to declared limits) | `{ access: "public" }`, explicitly unauthenticated |
| `embed` | an embed token of this extension (3.2c makes it a surface ticket) | org, account, role, contribution, conversation, expiry, effective config |
| `member` | personal access token; org role ≥ member; the extension enabled in the org | org, account, role, effective config |
| `admin` | as `member`, with role ≥ org admin | the same |

- **Super admin.** No new level. Platform pages use `embed` with scope `platform` (super admin
  only), as today. A route-level `superAdmin` waits for a real use.
- **Webhooks.** A `public` route with `body: "raw"` and its signature headers in `headers`. The
  handler verifies the signature with its own secret (`ctx.secrets`). The kernel guarantees the
  exact bytes, but a body claim never carries kernel authority. Kernel-verified signatures by a
  scheme and a secret reference are a later option, not 3.2a.
- **Org scope.** `caller` is the only authority. An org in the path, query or body selects
  nothing, and the org scope and lane come from `caller.orgId`, as today.

**Headers in** (spec: "privileged headers rejected").
- The default forwarded set is `accept`, `accept-language`, `content-type`, `content-length`,
  `user-agent`, `if-none-match` and `if-modified-since`, plus the declared `headers`.
- A declaration naming a privileged header is refused at review:
  - `cookie`, `host` and `authorization`;
  - `forwarded`, `x-forwarded-*`, `x-real-ip`, `proxy-*` and `x-capybara-*`;
  - hop-by-hop headers.
- The kernel never forwards undeclared headers, so `cookie` and `authorization` no longer reach
  handlers at all. Today kernel cookies and tokens are stripped and the rest passes.
- An embed token reaches the handler only as the verified `caller`.

**Headers out (Correction: an allowlist, not only a cookie strip).** The kernel post-processes
every response in both tiers. Only these response headers pass:
- `content-type`, `content-length`, `content-encoding`, `content-language`, `content-disposition`;
- `cache-control`, `etag`, `last-modified`, `expires`, `vary`;
- `content-security-policy` (the handler's own, kept next to the kernel's);
- `location`, only when relative or under the plugin's own `/plugins/<name>/` prefix. Any other
  location is dropped and the response becomes a 502.

Everything else is removed. That includes:
- `set-cookie`;
- every `access-control-*` header: no CORS, so another origin cannot read a `member` or `admin`
  response with credentials;
- hop-by-hop headers;
- origin-wide headers: `strict-transport-security`, `clear-site-data`, `permissions-policy`,
  `cross-origin-*`, `referrer-policy`, `public-key-pins`;
- `x-frame-options`, which the kernel then sets itself.

Kernel-added headers:

| Routes | Headers |
| --- | --- |
| non-`/ui/` routes | `content-security-policy: frame-ancestors 'none'`, `x-frame-options: DENY` |
| `/ui/` routes | `content-security-policy: frame-ancestors 'self'` (the `/plugin-ui` proxy frames them) |
| all routes | `x-content-type-options: nosniff` |

A handler's own CSP stays. Browsers enforce every CSP header, so a handler can only tighten the
policy.

**CSRF (Correction: stated).** No extension route accepts the web session cookie.
- `member` and `admin` take only `Authorization: Bearer cap_pat_…`. The kernel strips the `cap_at`
  and `cap_rt` cookies, and session cookies never authenticate a route, as today.
- A cross-site form or `fetch` cannot attach that header without a CORS preflight. The kernel
  answers no preflight, since `access-control-*` is stripped and OPTIONS is not routable.
- So a cross-site request cannot act as a member. `embed` tokens are bearer values from the
  bridge, not cookies, so the same holds.
- A future change that lets a route accept the session cookie must add a CSRF token check on
  unsafe methods. Until then the dispatcher refuses any route resolution that relies on a cookie.

## 6. Schema validation in the kernel

- **Order.** After auth and before the handler. The body is read up to the row's `requestBytes`;
  beyond that the kernel answers 413 before the handler runs.
- **What is checked.** `params`, `query` and `json` bodies are validated against their schemas.
  Failures are 400 `validation_failed`, with paths and no values.
- **Schema subset.** The isolated tool-input subset (`isolated/admission.ts`). `pattern` and
  `format` are hints the handler enforces; the kernel never compiles them, the same rule as
  isolated tools. A route schema outside the subset refuses the extension's load (the subset
  checker is kernel code, so the SDK and `capybara-plugin check` check only the schema's shape).
- **Missing schemas.** Without `schema.params` each param is a string of at most 256 bytes.
  Without `schema.query` the query passes unvalidated, as today. A body without `schema.body`
  is `raw`.
- **Responses.** Checked for size only (`responseBytes`, unary): an oversized handler response is
  a 502. Response schemas are not validated.

## 7. One declaration, two tiers

The table, patterns, auth, headers, schema and response policy (§3–§6) are the same code for
both tiers. Only the final call differs.

**In-process:** the kernel calls the bound handler directly with `(Request, caller, validated)`.
`response: "stream"` keeps streaming, as today.

**Isolated (Correction: the path, not the realm).** 3.2a implements and tests the isolated
path, but `permissions.http` **stays in the `server` realm** and the catalog version is
unchanged. Marking HTTP isolatable is 3.3a: it waits for the P3.2 plugin evidence and 3.2b's
declared rate limits, since isolated `public` routes put unauthenticated traffic on the
deployment lane. In 3.2a the isolated path is reached only through the `testIsolatedPoints`
style test seam.

- The kernel sends one `http.handle` invocation over the lane's RPC:

  | Field | Contents |
  | --- | --- |
  | `route` | handler ID |
  | `method`, path, `params`, `query` | already validated |
  | `headers` | forwarded set only |
  | `body` | bytes ≤ `requestBytes`, or the parsed JSON |
  | `caller` | the verified caller |

- It runs on the org lane of `caller.orgId`, or the deployment lane for `public`. Effective config
  is per call, and the deadline is at most the 60 s unary ceiling.
- The child rebuilds a Web `Request` (canonical origin, no host), calls the same registered
  handler, and returns `{ status, headers, body ≤ responseBytes }`. The kernel applies §5's
  response policy.
- A child-supplied org or token has no effect.
- `response: "stream"` routes are not served on the isolated path until 3.2b.
- Bodies travel base64 inside one RPC frame (256 KiB), so an isolated route's request and
  response bodies are at most 128 KiB each until 3.2b's credit-framed bodies; over it the kernel
  answers 413 or 502.
- The seam is the admission flag `httpRoutesFixture` (`IsolationTestAdmission`): the execution
  decision treats that plugin's `permissions.http` keys as fitting isolation and
  `assertIsolatedSection` admits its routes. Nothing in production sets it.
- Withdrawal and revocation are unchanged.

## 8. Boundary with 3.2b, 3.2c and 3.1c

| Task | Owns | 3.2a leaves |
| --- | --- | --- |
| 3.2b | Streaming and WebSocket upgrades for isolated routes (credit, cancellation, deadlines); declared rate limits keyed by plugin, canonical route and verified account or client IP, with manifest ceilings lower only | Today's public write throttle, as is; `response: "stream"` in-process only; upgrades refused at review |
| 3.2c | Embed tokens becoming surface tickets with no `/api` authority | `embed` access resolution, as is |
| 3.1c | Brokered egress | Nothing shared |

## 9. Migration and train

- **Plugins PRs:** I open them as part of this line (Correction).
- **Train:** SDK rc (types, `registerRouter`, validator, catalog version) → plugins (example-counter,
  example-board, browser, file-preview: router keys, purposes kept, `schema` and `body`
  where they take input) → core (table, auth, response policy, isolated `http.handle`).
- **Re-approval.** The new fields and catalog version change the review hash, so the four plugins
  and bootstrap pins need re-approval. Their keys are unchanged.
- **Behaviour changes callers can see** (each in the changeset, per the approval):
  - response headers reduced to the allowlist: no `Set-Cookie`, CORS or origin-wide headers, and
    `Location` within the plugin only;
  - no undeclared request headers (no official plugin reads any);
  - kernel CSP and framing headers added;
  - encoded path escapes refused;
  - a declared but unbound route answers 501.
- **Fixtures.** Core fixtures move to `registerRouter`. `route-access`, which echoes `cookie` and
  `authorization`, becomes the test that they no longer arrive.
- **AGENTS.md** keeps its line count. The writing-extensions route section is rewritten.

## 10. Tests

- **Unit** (new, joined to the unit list):
  - pattern checker: ambiguous, escape and reserved cases, with `plugin-tools check` sharing it;
  - table: matching preserved — every case of today's matching tests run against the new table
    (static before param, HEAD, trailing slash, `/orgs/` refusal);
  - header filters both ways;
  - response policy: allowlist, `set-cookie`, `access-control-*`, HSTS, `clear-site-data` and
    hop-by-hop headers stripped, `location` relative or in-plugin only, CSP, framing, nosniff;
  - schema validation and limits.
- **Integration:** the four access levels end to end, unchanged answers:
  - 401, 403, 404 `org.not_found`, 409 `needs_config`, 503 `unavailable`;
  - validation 400 and 413 before the handler;
  - an unbound route 501;
  - an encoded escape 400.
- **Isolated:** a fixture with unary routes on the isolated tier. Checks:
  - same responses as in-process for the same fixture;
  - the caller is verified;
  - a child-supplied org is ignored;
  - limits are enforced by the kernel;
  - revocation answers 503;
  - a `stream` route is refused isolated admission.
- **Dual-replica:** withdrawal of one route on both replicas, using the existing revocation
  helpers.

## 11. Files

- **New:** `extensions/routes/table.ts`, `routes/auth.ts` (from `http/plugin-route-access.ts`),
  `routes/patterns.ts` (shared checker), `routes/response-policy.ts`, `isolated/codecs/http.ts`.
- **Changed:**
  - `http/plugin-dispatch.ts`;
  - `extensions/host.ts` (mount);
  - `isolated/child.ts` (`http.handle`);
  - SDK `http-access.ts`, `ctx.ts`, the permission catalog;
  - `plugin-tools` check;
  - the SDK API report;
  - test lists;
  - writing-extensions.
- **Risk:** high, a trust boundary, so the PR is reviewed alone.

## Decisions to approve

1. `registerRouter` replaces `ctx.http.route`, with no alias before 0.1.0. Handlers get validated
   `params`, `query` and `body` as a third argument.
2. The access levels stay `public`, `embed`, `member` and `admin`. There is no `superAdmin` route
   level, and webhooks are `public` with `body: "raw"` and declared signature headers.
3. Request headers are an allowlist plus declared names; privileged ones are refused. Response
   `Set-Cookie` is removed, and the kernel adds CSP, framing and nosniff.
4. `schema` is optional. When present the kernel validates it with the isolated tool subset; a
   body without a schema is `raw`.
5. 3.2a builds and tests the isolated path for unary routes behind a test seam (Correction). The
   realm and the catalog version are unchanged; marking HTTP isolatable is 3.3a, after the
   P3.2 plugin evidence and 3.2b's rate limits.
