# 3.3a prerequisites (a)–(c): web-fetch credential placements and unbrokered secrets

Implementation note for prerequisites (a), (b) and (c) of plan task 3.3a in
[the extension permission model plan](2026-12-04-extension-permission-model.md). These come from
the core#1862 review (L3) and the coordinator's ruling of 2026-12-12. Refs #1519. This is a trust
boundary task.

## 1. Where we are

- **web-fetch@1 in isolation (3.2e, test seam only):**
  - `web-fetch.fetch` reads the org's effective config through its invocation's config version,
    like a tool. So the child receives the provider's key, for example jina's `apiKey`.
  - `web-fetch.configured` already gets the public projection and credential presence.
- **directory and web-search already keep their keys in the kernel:**
  - A provider declares `permissions.credentialPlacements` for its operation
    (`directory.listMembers` or `web-search.search`).
  - The codec call passes `credentialOperation`. The scope's config is `{}`. The child gets the
    projected config and `credentialPresent`, and asks `ctx.secrets.configReference(id)` for a
    one-use handle.
  - `ConfigCredentialBroker` checks each claim against the reviewed declaration: operation,
    method, destination origin and path prefix, and the field levels. It then places the value
    (bearer, named header, body field, or an exchanged token) after the destination policy.
  - jina already does this for search (`JINA_SEARCH_PLACEMENT`, bearer, destination
    `config-url: searchUrl`).
- **What a reference allows:** a handle expires 30 s after it is issued
  (`CONFIG_REFERENCE_TTL_MS`). The same 30 s also bound the whole credentialed request, including
  reading the response body (`timeoutMs: remaining()`). The skill says "a long-running provider
  needs a contract with an explicit larger request budget".
- **Secrets in other isolated callbacks:**
  - Every isolated invocation that uses config gets the full effective config, secret fields
    included, through its config version. Only the revision's logs are redacted.
  - Admission (`assertIsolatedSection` and the execution decision) checks the points, the
    config schema subset and the declarations. It does not check where a secret field goes.
- **Isolated official plugins with secret fields today:**
  - google (identity policy);
  - push-apns, push-fcm and push-jpush (push delivery).

  Both are brokered mechanisms that name the fields they consume.

## 2. (a) `web-fetch.fetch` joins credential placements

**Choice: credential placements (`ctx.secrets.configReference`), not 3.2d's secret references.**

- 3.2d's `secretReferences` name an org secret in the secret store (`ctx.secrets`, by name, for
  one reviewed origin). jina's key is a deployment config field (`apiKey`, `secret()`), set by the
  super admin or overridden by an org. That is exactly what placements broker.
- Placements also carry what this case needs:
  - a destination taken from a non-secret config field (`readerUrl`, overridable, with
    `configUrlFetch` and the private endpoint alias);
  - the field-level rule that an org-overridable URL needs an org-owned key;
  - the reviewed method and path prefix.

  Secret references have none of these.
- It is the same mechanism jina's search already uses, so the plugin change is small and the
  review reads the same shape.

**Changes:**

- **SDK** (`credential-placement.ts`): `operation` gains `"web-fetch.fetch"`.
- **SDK** (`web.ts`), to match `WebSearchProvider`:
  - `WebFetchProvider.fetch` args gain an optional `credentialPresent`;
  - `configured` takes the optional `credentialPresent` too.

  This is an API report change plus a changeset (minor, pre-0.1.0).
- **Kernel** (`revision.ts`): the web-fetch binding passes `credentialOperation: "web-fetch.fetch"`.
  - The scope's config becomes `{}`.
  - The request carries the projected config and `credentialPresent`.
  - `web-fetch.fetch` joins the `invocationUsesConfig` exclusions.
  - The 3.2e behaviour of reading the effective config through the invocation goes away. There
    is no fallback: an isolated fetch provider without a placement cannot reach its key (see (b)).
- **Kernel** (`codecs/web-fetch.ts`): the request schema gains `config` and `credentialPresent`.
  These are public values only, the same projection as `web-search`.

## 3. (b) Admission: no unbrokered secret field in an isolated revision, for every point

**Rule:** a revision runs isolated only if every secret field of its deployment config schema is
consumed by a reviewed broker that names it:

| Broker | The fields it names |
|---|---|
| `credentialPlacements` | `field`, or an exchange's `configField`s |
| `pushDelivery` | `pushCredentialFields(endpoint.credential)` |
| `identityPolicy` | `clientSecretField` |

- **Uniform:** the rule is per revision, not per point. It applies the same way to tools,
  providers, setup checks and views. A secret field is either brokered or forces full access.
- **Where:** the execution decision (`execution-realm.ts`) emits a forcing key for each unbrokered
  field. I propose `execution.config.secret-unbrokered:<field path>`, which joins the catalog and
  `permissionCatalogMatches`.
  - The revision is then placed in full access when a grant covers that key, and is **pending
    review** otherwise, like every other forcing key.
  - `assertIsolatedSection` reads the same predicate, so admission never isolates what the
    decision would not.
  - `capybara-plugin check` shows the key in `perm-execution` (the toolchain uses the kernel's
    decision).
- **Defense in depth (proposed, decision 3):** the kernel also strips every secret field from
  every config version and projection it sends an isolated child, and records presence only.
  - A brokered field then never travels raw beside its broker, for example to a tool of the same
    revision.
  - An unbrokered one cannot reach a child even if a decision were wrong.
- **Who it affects today:**
  - google and the three push providers already broker every secret field. Implementation
    asserts this in a test over the bootstrap and marketplace pins (plugins CI runs `check`).
  - No other isolated official plugin has a secret field.
  - jina, the model providers, channels and object-store are in full access today and stay so
    until their point and their brokers exist. jina qualifies after (a).

## 4. (c) A reference lifetime that covers a 600 s leased fetch

**Choice: one reference per `net.fetch`, with a claim window apart from a per-operation request
budget.** Renewing a placement with the lease is not needed.

- **Claim window:** a handle must still be claimed (used by one `net.fetch`) within 30 s of
  issue, as today. Each request, so each redirect hop, takes its own reference.
- **Request budget, per operation:** once claimed, the credentialed request, including its body
  read, may run up to the operation's budget, and never past the invocation's deadline:
  - `directory.listMembers`: 30 s;
  - `web-search.search`: 30 s;
  - `web-fetch.fetch`: 600 s, `WEB_FETCH_MAX_MS`, bounded further by the leased codec deadline,
    that is, the WebFetch call's own deadline.
- **Revocation still ends the request at once:** the claim's sources (the request signal, the
  invocation signal, the revision's retirement and the authority lease of the placement key) are
  unchanged, and a grant generation change still refuses.
- **The table lives in the kernel** (`credential-broker.ts`), keyed by operation, so a new
  operation must state its budget to compile.
- **Skill:** the writing-extensions skill names the budgets, says a long-running provider takes
  one reference per request, and says that a new operation states its request budget in the
  kernel's table.

## 5. jina

- **Manifest:** a second placement:
  - `id: "reader"`, `operation: "web-fetch.fetch"`, `scheme: "bearer"`, `field: "apiKey"`;
  - destination `{ kind: "config-url", field: "readerUrl" }`, `pathPrefix: "/"`, `method: "POST"`;
  - placement `bearer`, with a bilingual purpose.
- **`reader.ts`:** a `readerAuth` like `searchAuth`. When the config has no `apiKey` and
  `ctx.secrets.configReference` exists, it asks for the `reader` reference and passes it with
  `configUrlFetch`; when `credentialPresent.apiKey` is not true, it gives the same "missing key"
  error. In process it keeps the key.
- **`configured`** takes `credentialPresent`, as search does.
- **Pins:** `sdk` range and devDependency move to the new SDK rc. Tests follow: the manifest test
  and a reader test with a reference.
- jina's `net.fetch` per fetch is one POST to the reader, well within the hop bound.

## 6. Release order

1. **Core PR:** SDK, kernel, the testing fixture and the skill.
   - It is reviewed alone by 8634d152, merged, then released by the version PR: plugin-sdk
     rc.N, kernel and testing.
   - The rule in (b) ships in this release. It changes nothing for running deployments: no
     isolated official plugin has an unbrokered secret.
2. **plugins PR:** jina's placement and reader, plus the pins (SDK, kernel, testing,
   plugin-tools). Then plugins CI and the isolated suite, merge, and a plugins release.
3. **Core pin PR:** the marketplace commit and jina's bootstrap pin (jina is a bootstrap
   plugin), the preseed, and `check:bootstrap --network`.
4. **3.3a itself**, marking `web-fetch@1` isolatable, comes later, after P3.2's evidence.

## 7. Tests

**Canary: jina's key never appears in a child frame or a log.**

- `isolated-web-fetch-credential.test.ts` (kernel, isolated lanes on the RPC fixtures, like
  `isolated-connector.test.ts`):
  - a fetch provider with a secret `apiKey` canary and a `reader` placement fetches through a
    fake server;
  - the fake server sees `Authorization: Bearer <canary>`;
  - every byte sent to the child (`toChild`) and every log line contains neither the canary nor
    its base64.
- Same file, the error paths:
  - the claim window has passed;
  - a reference is replayed;
  - the method, origin or path prefix is wrong;
  - a platform-level key with an org-overridden URL is refused;
  - a request running past 30 s but within its budget succeeds (fake clock);
  - revoking the placement key mid-request ends it.
- **Unit:**
  - the SDK enum and the `web.ts` types (API report);
  - the codec request now carries the projection, with no secret values;
  - `invocationUsesConfig` excludes `web-fetch.fetch`.
- **(b) rule:**
  - execution-realm unit tests: one secret field unbrokered gives the forcing key; brokered by
    a placement, push delivery or identity policy gives none; a field named by a placement of
    another operation still counts as brokered (field-level rule);
  - `assertIsolatedSection` refuses the same cases;
  - a test over google, push-apns, push-fcm and push-jpush manifests at the current pins keeps
    them isolated.
- **Defense in depth (if approved):** an isolated tool's config version and the projections
  carry no secret value, only presence.
- **Container** (isolation profile, seam `webFetchFixture`): the `isolation-web-fetch` fixture
  gains a secret `apiKey` and a `reader` placement. Its fake reader checks the bearer, and the
  canary is checked in the child's captured frames.
- **plugins (isolated suite):** a jina reader isolated test with the canary key.

## 8. AGENTS.md rules touched

- **Extensions:** "each revision runs under its own grant, isolated or full access per reviewed
  realm" gains a new forcing key. No line changes.
- **Plugins and the catalog:** "installs ask nothing" holds. The key appears in the review like
  the other forcing keys.
- **Public API reports:** this is an SDK change, so `pnpm gen:sdk-api` plus a changeset.

## Decisions to approve

1. Credential placements (config references), not secret references, for `web-fetch.fetch`, with
   `credentialPresent` added to the fetch args and `configured`, as for web-search.
2. The uniform rule: every secret field of an isolated revision must be named by a broker, else
   the forcing key `execution.config.secret-unbrokered:<field>` (full access under a grant,
   pending review otherwise).
3. Defense in depth: the kernel strips secret fields from every isolated config version and
   projection, and sends presence only. A behaviour change for any isolated tool reading a secret
   from config; none of the official plugins does.
4. One reference per request, a 30 s claim window, and a per-operation request budget in the
   kernel (30 s, 30 s and 600 s, always within the invocation deadline), instead of renewing
   placements with the lease.
5. One core PR (SDK, kernel, fixture, skill), reviewed alone by 8634d152. Then jina, then the pin.

## Approval (coordinator, 2026-12-12)

All five decisions approved, defense in depth included. The changeset states that an isolated tool
can no longer read a secret from its config and needs a placement. The tests must keep google and
the push providers isolated.

## As built

- **(a)** The SDK exports `CREDENTIAL_OPERATIONS` (now with `web-fetch.fetch`) and
  `CredentialOperationName`.
  - `WebFetchProvider.fetch` and `configured` take `credentialPresent`.
  - The web-fetch binding passes `credentialOperation: "web-fetch.fetch"`.
  - The codec request carries `config` (the public projection) and `credentialPresent`.
  - `web-fetch.fetch` joins the `invocationUsesConfig` exclusions.
- **(b)**
  - `unbrokeredSecretFields(manifest)` (`isolated/admission.ts`, exported by the kernel) is the
    one predicate. It feeds `unbrokeredSecrets` of the execution decision at every caller:
    bootstrap review, tier, approvals, revision review, the review display and
    `capybara-plugin check`. `assertIsolatedSection` refuses the same revisions.
  - The key `execution.config.secret-unbrokered:<field>` is a kernel catalog row with risk
    `fullAccess`. It is added only when nothing else forces the server, as
    `execution.identity.unsupported` is. A revision already in full access keeps its decision, so
    the bootstrap review hashes and preseeds do not change.
  - In core, `fake-push` (its secret `key`, no broker) now decides full access. No test expected
    it isolated.
- **Defense in depth:** `withoutSecrets(schema, config)` (`config/fields.ts`) strips every secret
  field from the scope's config in `revision.ts`, the one source of every invocation's config
  version. The projections already carried presence only.
- **(c)** `CREDENTIAL_REQUEST_BUDGET_MS` is a `Record<CredentialOperationName, number>`. The claim
  window stays 30 s through the handle's expiry; the request bound is `min(invocation deadline,
  claim + budget)`.
- **Tests:**
  - `isolated-broker.test.ts`: the budget per operation, the invocation cap, the claim window, and
    the authority lease kept. The 600 s case fails with a 30 s budget.
  - `execution-realm.test.ts`: the decision and admission parity with secrets, the forcing keys,
    the unchanged decision for an already forced revision, and no isolation configured.
  - `fields.test.ts`: `withoutSecrets`.
  - `isolated-revision.test.ts`: tools, routes and hooks get config without secrets; web fetch
    and web search get the projection.
  - `fixtures.test.ts`: `isolation-push` and `isolation-identity` broker every secret.
  - **The canary:** `isolated-secret-reference.dual.test.ts` runs the real child session in its
    own process. A web fetch provider makes two requests with two references and a refused
    replay. The vendor saw the bearer twice, and no byte sent to the child and no log line holds
    the key or its base64.
  - `isolation-points.container.test.ts`: the `isolation-web-fetch` fixture with a secret key.
    Every page request carried the kernel-placed bearer, and the kernel log holds no key.

## Review fixes (core#1880 review, coordinator ruling)

- **L1:** `unbrokeredSecretFields` takes the section. A field is secret when the compiled schema
  (the marks `withoutSecrets` acts on) or the manifest marks it.
  - `secretMarkMismatches(section)` lists fields marked secret in only one of them. Such a field
    counts as unbrokered even when a broker names it.
  - `assertIsolatedSection` refuses the revision with the field named.
  - `capybara-plugin check` reports it as `perm-secret-mark`.
  - Test: the manifest marks a field secret, the schema does not, and a placement names it. The
    revision is refused and the decision does not isolate it; the reverse case is refused too.
- **L2:** a `full-access-realms` test. A web-fetch provider with an unbrokered key runs in process
  under its provider key today. Once the point is isolatable, the secret key surfaces, the
  revision is `pending_review`, and it is never isolated. The test is red without the rule. The
  changeset states this behaviour.
- **N2:** the web-fetch request budget is `WEB_FETCH_MAX_MS` itself.
- **N3:** the changeset says that third-party isolated plugins with an unbrokered secret need a
  review after the upgrade.
