# Browser kill containment: sessions, credentials and eviction after a kill

Status: decided (maintainer, 2026-12-07, issue #1537: "per the evaluation's recommendation").
Follow-up of plan task 1.5b (#1527, #1528); related to #1386. §1–§4 are the evaluation; §5 onward is
the decided design and its implementation.

## 1. Question

The browser kill switch (#1528) stops a revision's client code once its browser full access is
revoked:
- the build is no longer listed or delivered;
- the component bridge is refused within 5 s;
- cooperating pages reload.

Client code with browser full access runs in the page with the person's session. Code that already
ran can, before the `client-kill` frame arrives, replace `EventSource`, `fetch` or
`location.reload`, and call any `/api` route as the person. So "no action within 5 s" holds only for
cooperating code.

Should a kill also:
1. end sessions, and whose;
2. revoke embed tokens and other credentials the page could hold;
3. record which browser surfaces still need eviction?

What does each option cost, and what are the alternatives?

## 2. What compromised client code can and cannot do (facts, main at 2026-12-07)

**It cannot read the session tokens.**
- `cap_at` (access JWT, 15 min by default) and `cap_rt` (refresh token, 30 days by default) are
  HttpOnly cookies (`identity/cookies.ts`).
- Page JavaScript can *use* the session from inside the page (same-origin requests carry the
  cookies), but it cannot take the session elsewhere.
- Once the page is gone (the kill reload, a closed tab), that use ends.

**It can mint credentials that outlive the page.** With only the session:

| Credential | Route | Lifetime | Gate | Audited | Ended by `revokeAllForAccount` |
| --- | --- | --- | --- | --- | --- |
| Personal access token | `POST /api/v1/me/tokens` (`@SessionOnly`); the token is in the response body | until revoked or expiry | session only, no re-authentication | yes since #1632 (`account.token_created`) | no (only a password change revokes PATs, R24) |
| A new app session | `POST /api/v1/app-auth/authorize` returns the code in JSON; the public `POST /api/v1/app-auth/token` exchanges it with the script's own PKCE verifier, from anywhere | refresh 30 days | session only | yes, at the exchange | yes (it is a session) |
| Share links | `POST …/files/:fileId/shares` and conversation file shares | until revoked | `agents.use` | yes (`share.created`) | no |
| Embed tokens | `POST /api/v1/orgs/:orgId/ui/embeds/:plugin/:id/token`, for any plugin's embed | 300 s; stateless HMAC (`ui/embed-token.ts`) | `ui.use` | no | no; each use re-checks membership and role live |
| Anything else the person may do | e.g. invites and settings for an admin, plugin uploads, connector OAuth linking | — | the person's role | per route | — |

**It can send them anywhere.** The document CSP leaves `connect-src` and `img-src` unrestricted
(full trust, ruling D2, `apps/web/src/lib/headers.ts`), so a minted token can leave the origin in
one request.

**Who loaded a build is not recorded.**
- The delivery route (`GET /api/v1/client/:plugin/:build/*`) writes nothing per account.
- Files are `Cache-Control: private, immutable`, so a browser fetches an entry once per build and
  then serves it from cache.
- `sessions` keeps `account_id`, `current_org_id` and `last_used_at` (moved at each refresh, about
  every 15 min). That bounds who was active in an org during a window, as a superset.

**What sessions can do.** `SessionService.revokeAllForAccount` ends every session of an account at
once on every replica (a Redis marker plus `sessions.revoked_at`). That includes desktop and mobile
app sessions.

## 3. What ending sessions would and would not achieve

- **It ends:** any open page of those people (they are signed out), and app sessions minted through
  `app-auth`.
- **It does not end:**
  - personal access tokens;
  - share links;
  - embed tokens already issued (at most 5 min left);
  - anything the code already did with the session (data read, settings changed).
- **Cost:**
  - **Mass sign-out:** everyone in scope is signed out on every device, desktop and mobile apps
    included.
  - **Lost work:** composer drafts and unsaved forms are not persisted (checked for #1528), so
    typing in progress is lost.
  - **No targeting:** every plugin and page of those people is affected, not just the killed one.
  - **Scale:** with "the members of the affected orgs" as the scope, that can be thousands of
    people.
- **Kills are not always incidents.** A super admin revokes browser full access for many reasons: a
  review finding, a policy change, an unwanted plugin. Most kills do not mean the code was
  malicious.

So ending sessions on **every** kill costs a great deal and still leaves the durable credentials in
place. Ending sessions **without** revoking what was minted is containment theatre.

## 4. Options

**A. On every kill, automatically end the sessions of the affected orgs' members.**
- Rejected. It has the cost of §3 on routine kills, and it misses PATs and shares.

**B. On every kill, record an exposure report; containment is an explicit super admin action.**
- Recommended (§5). It is cheap by default, and when the kill is an incident the super admin gets a
  precise, reviewed set of actions.

**C. Shrink what any page can mint, independent of kills.**
- Recommended in part (§5.3). It helps against every compromised page, plugin or XSS alike.

**D. Restrict `connect-src` and `img-src` so minted credentials cannot leave the origin.**
- Not recommended now. It contradicts D2 (client code is full trust and may call external services),
  breaks plugins that do, and `form-action` or navigation can still exfiltrate.

## 5. Decided design

The maintainer chose option B plus parts of C:
1. On every kill, an automatic **exposure report** goes into the deployment audit and the affected
   orgs' audit. No one is signed out automatically.
2. A **containment action**: super admin only, interactive on the web, never a Platform operation.
   "Suspected compromise" preselects it, and it still needs confirmation.
3. **First loads** of each (account, build) are recorded, so the report lists the affected people
   exactly.
4. **Step-up** (a recent sign-in) for creating a personal access token and for authorizing an app.
5. An optional **embed token not-before** as a containment item.

Auditing token creation and revocation is already done (#1632). Ending sessions on every kill
(option A) and tightening `connect-src` (option D) are not pursued.
(2026-12-25: `connect-src` was tightened later for #2369, see `2026-12-22-document-connect-design.md`.
`img-src` and navigation stay open, so containment still relies on the steps above.)

### 5.1 Build loads

- **Table:** a deployment table `client_build_loads (account_id, build, first_loaded_at)` with
  primary key `(account_id, build)`. The build references `extension_client_builds.package_sha256`,
  which gives its plugin. The account's memberships give the org view.
- **Write:** the delivery route (`client/client-delivery.controller.ts`), when it serves a build's
  **entry** file to an authenticated account on a GET request, does
  `INSERT … ON CONFLICT (account_id, build) DO NOTHING`.
  - Files are `Cache-Control: private, immutable`, so a browser fetches an entry once per build and
    this is about one write per account per build.
  - The write runs under `asPlatform` with an `org-filter` marker.
  - A failed write is logged and never fails the delivery.
- **Limit:** two accounts sharing one browser profile share its cache, so the second is not recorded.
  The report therefore still lists the active-session superset for builds that were loaded before
  this table existed, or when a person's first load is missing.
- **Erasure:** the erasure worker deletes an account's loads in its account step. Foreign keys also
  cascade deletion when the account or client build is removed.

### 5.2 Exposure report on every kill

**Where it is computed.** Before revoking the grant, capture the exact build's load and session
evidence and the organizations where the extension is enabled within that grant. Store this
snapshot in a deployment PostgreSQL table in the revocation transaction. The outbox and queue
payloads carry its opaque ID. The same transaction owes a separate `client-kill-notify-v1`
job containing the killed revision and builds. Its organization audience lives in a scoped
database table and erases with each organization. The notification publishes to the platform
even when the report snapshot is absent. Both versioned jobs use a dedicated queue. Older
relays leave the obligations in PostgreSQL. The maintenance queue's `client-kill` job handles
notifications already queued by older replicas.

**What it holds.** One row per kill in a new deployment table `extension_kill_exposures`. It has no
`org_id` and is super admin only. Columns:
- `id`, plugin, version, sha512, grant generation, `builds`;
- `suspected_compromise` (§5.4);
- `window_start`, `window_end`, `computed_at`;
- `report`, as JSON:
  - **window:** from the earliest of the build's creation and its first load (§5.1) to the
    database timestamp of the activity snapshot taken before the grant is withdrawn;
  - **people:** accounts with a recorded first load of one of the killed builds. If that is
    empty, or the build predates §5.1, the fallback is accounts with a session whose
    `last_used_at` falls in the window and whose `current_org_id` is an affected org. For a
    `platform.page` build, active super admins in the window. Each entry is marked `loaded` or
    `active`;
  - **credentials minted in the window by those people:**
    - personal access tokens (`api_tokens.created_at`, the `account.token_created` audit);
    - app sessions (`sessions` created through `app-auth`, from its audit);
    - shares (`share.created`);
  - **other actions to review** in the window by those people: invites, plugin uploads, settings
    changes, from the audit, listed with their audit ids and not acted on.

The report stores identifiers and timestamps. Account erasure removes the subject's entries and
org erasure removes the org's share, action and scope references. Both erasure flows also redact
pending snapshots, including snapshots left by jobs that fail. A worker skips an erased snapshot
and removes its snapshot in the transaction that commits the report. The remaining report evidence stays available.

**Audit.**
- **Deployment:** an `extension.browser_kill_exposure` event in the deployment audit carries the
  report's id and counts. It is added to the 1.4c registry (`audit/full-access.ts`) as surfaced in
  the affected orgs.
- **Org copy, filtered to that org:**
  - the counts of that org's members among the people;
  - that org's shares;
  - the people's ids only where they are members of that org.

  The 1.4c allowlist grows by these fields. An org never sees another org's members, shares or
  counts, which keeps it cross-tenant safe.

**Read.** `GET /api/v1/admin/extension-permissions/:name/kills` (the list) and `…/kills/:killId`
(the report, resolving account and share ids to names for the super admin). A super admin may read these routes with a personal access token. The Platform operations
`extensions.kill-exposures` and `extensions.kill-exposure` expose only the current conversation
org's reports, its current members and share IDs. The deployment report stays in the admin console.

### 5.3 Step-up for durable credentials and destructive administration

- **What counts as recent:** a new column `sessions.authenticated_at`, set at browser sign-in
  and re-authentication. Refresh and org switching preserve it. A session counts as recent when
  `now - authenticated_at <= auth.stepUpMaxAgeSeconds`. The platform-only setting is hot and
  defaults to 300 seconds.
- **Which routes:** creating a personal token (`POST /api/v1/me/tokens`), creating an organization
  service token (`POST /api/v1/orgs/:orgId/service-tokens`) and issuing an app sign-in code
  (`POST /api/v1/app-auth/authorize`) require recent authentication. A stale session receives
  403 `auth.reauth_required` with its available sign-in methods. Denying app consent stays available.
- **Destructive administration:** a super admin's browser session also needs recent authentication
  before erasing or disabling an account, deleting extension data, revoking an extension grant or
  its keys, discarding a dead outbox row, or revealing an initial password. The check runs before
  the operation changes any state or consumes the password. Existing super admin personal tokens
  and Platform operations can still disable accounts, revoke extension permissions and discard
  dead outbox rows for incident response.
- **App exchange:** only a browser session can issue an app sign-in code. The app session inherits
  the browser's authentication time at consent and can expire earlier than the browser, never
  later. An app session can't reauthenticate or authorize another app.
- **How to re-authenticate:**
  - **Password:** `POST /api/v1/auth/reauth` (`@SessionOnly`; the password-change throttlers)
    checks the password and sets `authenticated_at` on the **current** session.
  - **SSO:** the existing SSO start takes `intent: "reauth"`. A new round trip with the same linked
    identity proves control of the identity provider session. Its return updates
    `authenticated_at` of the same browser session (bound in the state). The strength of that proof
    depends on the identity provider's session policy. The provider may reuse its own session.
    Requiring the provider to authenticate the person again would extend `identity-source@1`.
- **Not covered:** personal access tokens and app sessions are not sessions of the browser, so they
  cannot step up. Token callers cannot create tokens today anyway (`@SessionOnly`).
- **Migration:** `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS authenticated_at timestamptz`,
  backfilled from `created_at`, then `NOT NULL`. `sessions` has no `org_id`, so no RLS change.

### 5.4 Containment action

**Route.** `POST /api/v1/admin/extension-permissions/:name/kills/:killId/contain`, with the body
`{ reportId, accounts: string[], tokens: string[], shares: string[], embedNotBefore: boolean }`.
- Super admin, `@SessionOnly`, interactive.
- A human security consent exclusion in `platform/ops/exclusions.ts`, refused to tokens and
  unattended callers (AGENTS.md, Platform tool).
- Every id must be in the report. Anything else is 400 `extension.containment_outside_report`.

**Effect.** One transaction for the PG writes, then the session markers (the
`revokeAllForAccount` / `markRevoked` pattern):
- `sessions.revoked_at` for every session of the selected accounts;
- `api_tokens` revoked for the selected tokens (#1632 audits them);
- shares revoked through `SharesService.revoke`, each in its org's scope;
- with `embedNotBefore`, `accounts.credentials_not_before = now()` for the selected accounts.
  Embed token verification refuses tokens from earlier seconds. The signed issue second is
  `exp − EMBED_TOKEN_TTL_SECONDS` (every token lives exactly 300 s). Compare against the cutoff
  rounded down to that precision. Tokens from the cutoff second remain eligible. The claims and the
  SDK's `EmbedClaims` stay as they are.

**Audit.** An `extension.browser_kill_contained` event in the deployment audit lists what was done,
as ids and counts. Org copies are filtered to that org, as in §5.2.

**Suspected compromise.**
- The revoke route (`POST …/:name/revoke`, 1.4a) gains `suspectedCompromise?: boolean`. It is
  stored with the kill, shown in its audit, and makes the report open with every item preselected.
- Nothing is revoked without the super admin confirming the list.
- Without the flag, nothing is preselected.

**Migration.** `accounts` gets `credentials_not_before timestamptz NULL`. `accounts` has no
`org_id`.

### 5.5 Web

- **Where:** the extension's admin page gets a **Kills** section, a `DetailPage` section with a
  `DataTable` of kills, for a super admin.
- **The report:** a `Sheet`, read-only, with:
  - the window;
  - the people, as a table marking each one loaded or active;
  - the credentials minted in the window;
  - the other actions, each linking to its audit row.
- **Containment:** "Contain…" opens a confirm `Dialog`:
  - checkboxes per section, preselected only for a suspected compromise;
  - a count summary;
  - a typed confirmation for ending sessions;
  - it submits the selected ids.
- **Revoke:** the confirm gains a "Suspected compromise" switch.
- **Step-up:** the `/apps/authorize` consent page and the organization service tokens page catch
  `auth.reauth_required` and show a re-authentication dialog with a password field or
  "Continue with <SSO>". On success they retry the original request. Personal token creation is an API operation. After a step-up response the API
  caller can use `POST /api/v1/auth/reauth` when it has a password or sign in again.
- **Size classes:** pages use design templates only.

  | Size class | Kills table | Report sheet | Contain dialog |
  | --- | --- | --- | --- |
  | Expanded | full table | side sheet | dialog |
  | Medium | name, time and state columns; the rest under the row | side sheet | dialog |
  | Compact | stacked rows | full-screen sheet with sections stacked | full-screen |

  The re-auth dialog is a design `Dialog` at every size. A mockup is reviewed before the web PR.
- **i18n:** zh and en; the zh copy says 超级管理员 and 平台.

## 6. Implementation (pull requests under #1537)

Each implementation PR is reviewed separately: they touch sessions, tokens, audit and RLS.

1. **Build loads** (kernel): migration `client_build_loads`, the entry-delivery upsert, erasure
   deletion, the sweep, tests (a load is recorded once; a cached load writes nothing new; erasure).
2. **Exposure report** (kernel): migration `extension_kill_exposures`, the computation in the
   `client-kill` job, the audit events with org-filtered copies (1.4c registry and allowlist), the
   two read routes and the Platform read operation. Tests:
   - loaded and active people;
   - minted credentials;
   - an org copy holds only its own members and shares (cross-tenant);
   - no token values.
3. **Step-up** (kernel, then web):
   - **3a, kernel:** migration `sessions.authenticated_at`, the config field, the error code,
     `POST /auth/reauth`, SSO `intent: "reauth"`, the checks on `/me/tokens` and
     `/app-auth/authorize`;
   - **3b, web:** the re-auth dialog on the app consent and organization service token pages.
4. **Containment** (kernel):
   - the contain route and its exclusion, `suspectedCompromise` on revoke;
   - migration `accounts.credentials_not_before` and the not-before check in embed token
     verification (the issue time derived from `exp`; no SDK change);
   - audit with org copies.

   Tests:
   - only ids in the report;
   - sessions end on every replica (dual-replica);
   - PATs and shares are revoked;
   - embed tokens issued before the cut are refused;
   - unattended and token callers are refused.
5. **Web** (after a reviewed mockup): the Kills section, the report sheet, the contain dialog and the
   suspected-compromise switch, at three widths in zh and en; visual baselines through
   `visual-update`.

PRs 1, 3a and 4 are independent of each other. PR 2 needs 1. PR 5 needs 2 and 4. PR 3b needs 3a.

## AGENTS.md rules touched

- **Extensions / Extension UI:** a kill computes an exposure report (owed by the kill's outbox job)
  and offers an explicit, human-only containment action. Neither signs anyone out on its own.
- **Platform tool:** containment is a human security consent exclusion. Reading the report is an
  operation.
- **Migrations:** `client_build_loads` and `extension_kill_exposures` (deployment tables, no
  `org_id`), `sessions.authenticated_at`, `accounts.credentials_not_before`.
- **Config:** `auth.stepUpMaxAgeSeconds` (platform-only, hot).
- **Multi-replica:** session ends write PG first, then the Redis markers (the existing pattern). The
  report is computed in an outbox job. No process state.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
